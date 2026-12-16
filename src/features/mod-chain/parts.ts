/**
 * The parts of `getBlocks` (`./blocks.ts`): what each needs, and the heights at which a request for it can be answered.
 *
 * - **What a part needs**: the `table` item it reads ({@link PartNeed}) and the core module that provides it, named in a
 *   refusal. A part whose item no part of this process provides is refused `failed-precondition`, code
 *   `part-unavailable`, naming the part and the module.
 * - **The heights it covers** come from the configuration history (`core_chain.config`), read in the request's read:
 *   the revisions whose `provides` holds the item, each up to its last height as the history sets it (its own stop, or
 *   the start of the next revision of its entry − 1 when that is lower). A part whose item no revision provides at the read's committed height
 *   (its module stopped below it) is `part-unavailable` too. A `from` no revision covers is refused `out-of-range`, code
 *   `not-recorded`, naming the heights covered; a span that leaves the covered heights is cut before the first height
 *   it leaves them at ({@link coveredEnd}), as the byte bound cuts it, and the client asks again from `next`.
 * - **A part with no reader** in this build is refused before anything is read ({@link unservedPart}).
 * - **An item that does not cut the span**: the states after each transaction of `contracts` are given where their
 *   module was active at a block and the end-of-block states elsewhere, so their heights only say which a block gets
 *   ({@link activeHeights}), by the same rule.
 */

import { CONTRACT_STATES_ITEM, CORE_CONTRACT_STATES_ID } from "../../backbone/core-contract-states/core-contract-states.js";
import { CORE_LEDGER_STATE_ID, LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { CORE_UNSHIELDED_ID, UNSHIELDED_OUTPUTS_ITEM } from "../../backbone/core-unshielded/core-unshielded.js";
import { lastHeights } from "../../config/history.js";
import { RouteError } from "../../modules/route.js";
import type { BlockPart } from "./schemas.js";
import { type ProviderRevision, providerRevisions } from "./sql.js";

type Read = Parameters<typeof providerRevisions>[0];

/** What a part reads: the `table` item whose providers' history says which heights it covers, and their module. */
export interface PartNeed {
  readonly part: BlockPart;
  readonly item: string;
  /** The core module that provides the item, as a refusal names it. */
  readonly module: string;
}

/** What each part this build reads needs: its table item and the core module that provides it. */
export const PART_NEEDS: Readonly<Partial<Record<BlockPart, Omit<PartNeed, "part">>>> = Object.freeze({
  // `core_contract_states.states`, whose provider requires `core-ledger-state`'s nodes, which the states load from.
  contracts: { item: CONTRACT_STATES_ITEM, module: CORE_CONTRACT_STATES_ID },
  // `core_ledger_state.zswap_inputs` and `zswap_outputs`.
  zswap: { item: LEDGER_EVENTS_ITEM, module: CORE_LEDGER_STATE_ID },
  // `core_ledger_state.zswap_tree`.
  "zswap-root": { item: LEDGER_STATE_ITEM, module: CORE_LEDGER_STATE_ID },
  // `core_unshielded.outputs`.
  unshielded: { item: UNSHIELDED_OUTPUTS_ITEM, module: CORE_UNSHIELDED_ID },
});

/** The refusal of a part this instance cannot serve at all. */
export const partUnavailable = (message: string): RouteError => new RouteError("failed-precondition", "part-unavailable", message);

/**
 * The refusal of a part this build has no reader for, or null for one it reads. `mints` reads a table no core module of
 * this build stores (the token mints), so every request for it is refused here, before anything is read.
 */
export function unservedPart(part: BlockPart): RouteError | null {
  switch (part) {
    case "mints":
      return partUnavailable("the part mints needs the core module core-token-mints, which this instance does not run");
    default:
      return null;
  }
}

/** A closed interval of heights; `to` null for no end. */
interface Interval {
  readonly from: bigint;
  readonly to: bigint | null;
}

/** `revisions`' intervals merged where they overlap or touch, by start. */
function merged(revisions: readonly { readonly start: bigint; readonly stop: bigint | null }[]): Interval[] {
  const out: { from: bigint; to: bigint | null }[] = [];
  for (const { start, stop } of [...revisions].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))) {
    const last = out.at(-1);
    if (last !== undefined && (last.to === null || start <= last.to + 1n)) {
      if (last.to !== null && (stop === null || stop > last.to)) last.to = stop;
      continue;
    }
    out.push({ from: start, to: stop });
  }
  return out;
}

/** The heights at which `item` was provided, by `revisions`: each revision up to its last height, merged. */
function intervalsOf(revisions: readonly ProviderRevision[], item: string): Interval[] {
  // Each revision ends at its own stop or before the next revision of its entry starts, whichever is lower.
  const lasts = lastHeights(revisions, (revision) => revision);
  return merged(revisions.filter((revision) => revision.provides.includes(item)).map((revision) => ({ start: revision.start, stop: lasts.get(revision) ?? null })));
}

const covers = (interval: Interval, height: bigint): boolean => interval.from <= height && (interval.to === null || height <= interval.to);

/** `intervals` up to `committed`, as a refusal names them: `a–b`, comma-separated. */
function heightsText(intervals: readonly Interval[], committed: bigint): string {
  return intervals
    .filter((interval) => interval.from <= committed)
    .map(({ from, to }) => `${from}–${to === null || to > committed ? committed : to}`)
    .join(", ");
}

/**
 * The last height of the span `from` to `end` that every part of `needs` covers, by the configuration history read
 * through `read` at committed height `committed` (see the module comment). `provided` tells whether a part of this
 * process provides an item. Throws the `RouteError` of the first part that cannot be served: `part-unavailable` or
 * `not-recorded`.
 */
export async function coveredEnd(
  read: Read,
  needs: readonly PartNeed[],
  provided: (item: string) => boolean,
  from: bigint,
  end: bigint,
  committed: bigint,
): Promise<bigint> {
  for (const need of needs) {
    if (!provided(need.item)) throw partUnavailable(`the part ${need.part} needs the core module ${need.module}, which this instance does not run`);
  }
  const revisions = await providerRevisions(read, [...new Set(needs.map((need) => need.item))]);
  let last = end;
  for (const need of needs) {
    const intervals = intervalsOf(revisions, need.item);
    if (!intervals.some((interval) => covers(interval, committed))) {
      throw partUnavailable(`the part ${need.part} needs the core module ${need.module}, which is not active at the committed height`);
    }
    const at = intervals.find((interval) => covers(interval, from));
    if (at === undefined) {
      throw new RouteError("out-of-range", "not-recorded", `from: the part ${need.part} needs ${need.module}, active at heights ${heightsText(intervals, committed)}`);
    }
    if (at.to !== null && at.to < last) last = at.to;
  }
  return last;
}

/**
 * Whether `item` was provided at a height, by the configuration history read through `read` (see the module comment):
 * the rule of {@link coveredEnd}, as a test of single heights, for an item whose absence at a height changes what a
 * block gets rather than where the span ends.
 */
export async function activeHeights(read: Read, item: string): Promise<(height: bigint) => boolean> {
  const intervals = intervalsOf(await providerRevisions(read, [item]), item);
  return (height) => intervals.some((interval) => covers(interval, height));
}
