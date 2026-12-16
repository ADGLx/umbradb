/**
 * The core module `core-ledger-parameters`: the ledger parameters in force after the block at each height, as values
 * and as the ledger's serialization:
 * - `globalTtl`: the ledger parameter `global_ttl`, in seconds, as the parameters hold it at every height, ledger 8's
 *   included. Every ledger keeps the Dust roots a Dust spend is checked against this long, and bounds an intent's time
 *   to live by it (`ledger/src/dust.rs`, `semantics.rs`); from ledger 9 on it also bounds the shielded roots;
 * - `shieldedRootTtl`: how long a shielded (zswap) path's root stays accepted after its block, in seconds: `global_ttl`
 *   from ledger 9 on; under ledger 8 the zswap roots were kept {@link LEDGER_8_ROOT_WINDOW_SECONDS} seconds, fixed in
 *   the ledger's code (`zswap/src/ledger.rs` in ledger 8.1.0), whatever the parameter held, so that is its value at a
 *   ledger 8 height;
 * - the Dust parameters (`nightDustRatio`, `generationDecayRate`, `dustGracePeriodSeconds`);
 * - the fee prices, which the ledger adjusts at the end of every block with transactions;
 * - the whole parameters, which a wallet prices a transaction with (`Transaction.feesWithMargin` takes them all: the
 *   cost model, the block limits, the fee prices, the price adjustment).
 *
 * No reader decodes ledger bytes: the ledger adapter reads the values with the block's own package
 * (`LedgerParameterValues`, `src/ledger/adapter.ts` `parameterValuesOf`) and `core-ledger-state` carries them beside
 * the bytes in its `ledger-state` item (`LedgerStateItem.parameterValues`). Parameters the adapter could not read
 * fail the block here, naming why; a server without this module applies the block all the same.
 *
 * **How values are kept. Marked for review**: this design (in-memory maps with a backup table, fee prices stored where
 * they change, the latest parameters cached) is to be reviewed again. Why each part is as it is:
 * - Values changed only by governance or with the ledger's version (`global_ttl`, the shielded root window, the Dust
 *   parameters, and the rest of the parameters but the fee prices) are answered from in-memory maps from the height each
 *   value takes effect at to the value (Mainnet's shielded root window `{ 0: 3600, 3346139: 1209600 }`,
 *   `./history.ts`). They change rarely and have few rows, so they are also stored in a table as a backup
 *   (`core_ledger_parameters.changes`, one row a change), from which the maps are rebuilt at each start; answers come
 *   from the maps.
 * - Fee prices are stored in a table (`core_ledger_parameters.fee_prices`, 80 bytes a row) at the first height stored
 *   and wherever they differ from the height before's: the ledger adjusts them at the end of a block, and most heights
 *   repeat the prices of the height below (898 rows for Preprod's first 10,001 heights). A height's fee prices are the
 *   last row at or below it. Whether they differ from h − 1's is decided from the prices kept of the block committed
 *   last when the block continues it, else from the row in force at h − 1, read once.
 * - Most requests are for the latest heights, so the latest parameters are served from a cache: the answer at the last
 *   height this process committed, read from no table.
 *
 * A change is found by comparing the parameters after each block with those in force before it: `globalTtl`,
 * `shieldedRootTtl`, the Dust parameters, and the serialization but its fee prices. That also covers a change of the ledger's version, where the
 * layout changes. A `param-change` event at the height, when there is one, says the same; it is not the source.
 *
 * **At `on-start-db`** it builds the maps from the backup table and publishes its `process` item, a
 * {@link LedgerParameterReader} other modules read the values at a height with ({@link ledgerParameterReaderOf}).
 * **At `on-compute`** it puts the `block` item `ledger-parameters`, the parameters after the block
 * ({@link LedgerParametersAt}, read with {@link ledgerParametersItemOf}); the maps are read again from the table first
 * when the block does not continue the one before. **At `on-db-write`** it writes the block's fee prices where they
 * differ from the height before's, and its change where there is one. **At `on-after-db-write`**, once the block
 * committed, it adds the change to the maps and caches the block's parameters as the latest. **At `on-start-api`** it registers the route `getParameters`
 * (`GET /core-ledger-parameters/v1/parameters`, `./routes.ts`).
 *
 * It requires `ledger-state`, so it is off by default, and it cannot start mid-chain: every height from genesis is
 * stored.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { ReadHandle } from "../../db/api.js";
import { type DustParameterValues, FEE_PRICES_BYTES, type FeePriceValues } from "../../ledger/types.js";
import {
  type BlockContext,
  type DefinedModule,
  defineModule,
  type ModuleDeclaration,
  type ProcessContext,
} from "../../modules/declaration.js";
import { LEDGER_STATE_ITEM, type LedgerStateItem } from "../core-ledger-state/core-ledger-state.js";
import { answerOf, feePricesOf, type GovernanceValues, type LedgerParametersAt, ParameterHistory, rowOfChange } from "./history.js";
import { parametersRoute } from "./routes.js";
import { insertChange, insertFeePrices, LEDGER_PARAMETERS_MIGRATIONS, selectChanges, selectFeePrices } from "./sql.js";

export type { LedgerParametersAt } from "./history.js";

/** The module's id. */
export const CORE_LEDGER_PARAMETERS_ID = "core-ledger-parameters";

/** The `process`, `block` and `table` item it provides. */
export const LEDGER_PARAMETERS_ITEM = "ledger-parameters";

/** How long ledger 8 kept a zswap root, in seconds: fixed in its code, whatever its `global_ttl` parameter held. */
export const LEDGER_8_ROOT_WINDOW_SECONDS = 3600n;

/** What another module reads of the parameters, as the `process` item `ledger-parameters` (see the module comment). */
export interface LedgerParameterReader {
  /**
   * `globalTtl`, `shieldedRootTtl` and the Dust parameters in force at `height`, from the maps, with no read. Null below
   * the first height
   * stored, and above the last height the maps cover: the block being computed (from its `on-compute` to its
   * `on-after-db-write`, whose values are its `block` item `ledger-parameters`), a block committed whose
   * `on-after-db-write` has not run yet, and any height above. Read the height being computed from the block item.
   */
  governanceAt(
    height: bigint,
  ): { readonly globalTtl: bigint; readonly shieldedRootTtl: bigint; readonly dust: DustParameterValues } | null;
  /**
   * The parameters at `height` (the cached latest ones, or read through `read`); null where none are stored or above
   * `read`'s committed height.
   */
  at(height: bigint, read: Pick<ReadHandle, "query" | "height">): Promise<LedgerParametersAt | null>;
}

/**
 * What the module computed for a block: its parameters, their fee prices' bytes and whether they are stored (they
 * differ from the height before's, or the height before holds none of the module's), and its change, where it has one.
 */
interface Computed {
  readonly height: bigint;
  readonly answer: LedgerParametersAt;
  readonly feePrices: Uint8Array;
  readonly storeFeePrices: boolean;
  readonly change: GovernanceValues | null;
}

/** What the module keeps for a process context. */
interface Kept {
  history: ParameterHistory;
  /** The latest parameters: those after the last height this process committed (see the module comment). */
  latest: LedgerParametersAt | null;
  /** The fee prices' bytes after the last height this process committed, with that height. */
  feePrices: { readonly height: bigint; readonly bytes: Uint8Array } | null;
  pending: Computed | null;
}

const KEPT = new WeakMap<ProcessContext, Kept>();

function keptOf(p: ProcessContext): Kept {
  const kept = KEPT.get(p);
  if (kept === undefined) throw new Error("core-ledger-parameters: used with a process context its on-start-db did not see");
  return kept;
}

/** The maps as the backup table holds them, read through `read`, covering its committed height. */
async function historyOf(read: Pick<ReadHandle, "query" | "height">): Promise<ParameterHistory> {
  return ParameterHistory.of(await selectChanges(read), read.height);
}

/** Whether one of `revisions` covers `height`: a height the module stored its values for. */
function covers(revisions: ProcessContext["revisions"], height: bigint): boolean {
  return revisions.some((revision) => revision.start <= height && (revision.stop === null || height <= revision.stop));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * The parameters at `height`, at or below `read`'s committed height, for the module of process context `p`: the
 * cached latest ones, or the change in force with the fee prices of the last row at or below `height`, read through
 * `read`. Null for a height none of the module's revisions covers (below its start, after its stop), and where nothing
 * is stored. Maps that do not yet cover `height` (its block committed, its `on-after-db-write` still to come) are read
 * again from the table for this answer.
 */
async function answerAt(p: ProcessContext, read: Pick<ReadHandle, "query" | "height">, height: bigint): Promise<LedgerParametersAt | null> {
  if (!covers(p.revisions, height)) return null;
  const kept = keptOf(p);
  const latest = kept.latest;
  if (latest !== null && latest.height === height) return latest;
  let history = kept.history;
  if (history.through === null || height > history.through) history = await historyOf(read);
  const governance = history.at(height);
  if (governance === null) return null;
  const feePrices = await selectFeePrices(read, height);
  return feePrices === null ? null : answerOf(height, governance, feePrices);
}

/** The process item of `p` (see {@link LedgerParameterReader}). */
function readerOf(p: ProcessContext): LedgerParameterReader {
  return Object.freeze({
    governanceAt(height: bigint) {
      const history = keptOf(p).history;
      if (history.through === null || height > history.through) return null;
      const governance = history.at(height);
      return governance === null
        ? null
        : Object.freeze({ globalTtl: governance.globalTtl, shieldedRootTtl: governance.shieldedRootTtl, dust: governance.dust });
    },
    async at(height: bigint, read: Pick<ReadHandle, "query" | "height">) {
      return read.height === null || height > read.height ? null : answerAt(p, read, height);
    },
  });
}

/**
 * The parameters after block `b` and their governance values, from its `ledger-state` item. Throws when the adapter did
 * not read them (naming why), or when what it read does not hold together.
 */
export function parametersOf(b: BlockContext): { readonly answer: LedgerParametersAt; readonly governance: GovernanceValues; readonly feePrices: Uint8Array } {
  const item = b.items.get(LEDGER_STATE_ITEM) as LedgerStateItem | undefined;
  if (item === undefined || item.height !== b.height) {
    throw new TypeError(`core-ledger-parameters: block ${b.height} has no ledger-state item of its height`);
  }
  const values = item.parameterValues;
  if (values === undefined || "unread" in values) {
    throw new Error(`core-ledger-parameters: block ${b.height}: the ledger parameters after it were not read: ${values?.unread ?? "no values"}`);
  }
  const parameters = Uint8Array.from(item.parameters);
  const offset = values.feePricesOffset;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + FEE_PRICES_BYTES > parameters.length) {
    throw new Error(`core-ledger-parameters: block ${b.height}: the fee prices' offset ${offset} is outside the parameters`);
  }
  const feePrices = parameters.slice(offset, offset + FEE_PRICES_BYTES);
  const read: FeePriceValues = feePricesOf(feePrices);
  for (const [name, value] of Object.entries(read) as [keyof FeePriceValues, bigint][]) {
    if (values.feePrices[name] !== value) {
      throw new Error(`core-ledger-parameters: block ${b.height}: the fee price ${name} is ${values.feePrices[name]}, its bytes hold ${value}`);
    }
  }
  const dust: DustParameterValues = Object.freeze({ ...values.dust });
  const globalTtl = values.globalTtl;
  const shieldedRootTtl = item.ledger === "v8" ? LEDGER_8_ROOT_WINDOW_SECONDS : globalTtl;
  return {
    answer: Object.freeze({ height: b.height, globalTtl, shieldedRootTtl, dust, feePrices: Object.freeze(read), parameters }),
    governance: { globalTtl, shieldedRootTtl, dust, parameters, feePricesOffset: offset },
    feePrices,
  };
}

/**
 * The fee prices' bytes in force at h − 1 for block `b`: those kept of the block this process committed last when that
 * block is h − 1 (they are set only once its commit is known), else the last row at or below h − 1, read through
 * `read`. Null at height 0 and where no revision of the module covers h − 1 (`b` is the first height it stores after a
 * gap), so `b`'s are stored.
 */
async function feePricesBefore(
  p: ProcessContext,
  kept: Kept,
  b: BlockContext,
  read: Pick<ReadHandle, "query">,
): Promise<Uint8Array | null> {
  if (b.height === 0n || !covers(p.revisions, b.height - 1n)) return null;
  const last = kept.feePrices;
  if (last !== null && last.height === b.height - 1n) return last.bytes;
  return selectFeePrices(read, b.height - 1n);
}

/** The `ledger-parameters` item of `b`; throws a `TypeError` when it has none. */
export function ledgerParametersItemOf(b: BlockContext): LedgerParametersAt {
  const item = b.items.get(LEDGER_PARAMETERS_ITEM) as LedgerParametersAt | undefined;
  if (item === undefined) {
    throw new TypeError(`the block at height ${b.height} has no ledger-parameters item: ${CORE_LEDGER_PARAMETERS_ID} puts it at on-compute`);
  }
  return item;
}

/** The `ledger-parameters` process item of `p`; throws when the module does not require it. */
export function ledgerParameterReaderOf(p: ProcessContext): LedgerParameterReader {
  const item = p.items.get(LEDGER_PARAMETERS_ITEM) as LedgerParameterReader | undefined;
  if (item === undefined) throw new Error("ledgerParameterReaderOf: the module does not require ledger-parameters, whose process item it is");
  return item;
}

/**
 * `core-ledger-parameters` (see the module comment): a core module that requires `ledger-state`, provides
 * `ledger-parameters` and cannot start mid-chain.
 */
export function coreLedgerParameters(): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_LEDGER_PARAMETERS_ID,
    version: UMBRADB_VERSION,
    requires: [LEDGER_STATE_ITEM],
    provides: [
      {
        name: LEDGER_PARAMETERS_ITEM,
        lifetimes: ["process", "block", "table"],
        table: { schema: "core_ledger_parameters", tables: ["changes", "fee_prices"], kind: "append-only" },
      },
    ],
    startsMidChain: false,
    configSchema: z.object({}),
    migrations: LEDGER_PARAMETERS_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-start-db"(p, w) {
        KEPT.set(p, { history: await historyOf(w), latest: null, feePrices: null, pending: null });
        p.publish(LEDGER_PARAMETERS_ITEM, readerOf(p));
      },
      async "on-start-api"(p, api) {
        api.route(parametersRoute((height, read) => answerAt(p, read, height)));
      },
      async "on-compute"(p, b, read, out) {
        const kept = keptOf(p);
        if (!b.continues || (kept.history.through ?? -1n) !== b.height - 1n) kept.history = await historyOf(read);
        const { answer, governance, feePrices } = parametersOf(b);
        const change = kept.history.differs(b.height, governance) ? governance : null;
        const before = await feePricesBefore(p, kept, b, read);
        const storeFeePrices = before === null || !sameBytes(before, feePrices);
        kept.pending = { height: b.height, answer, feePrices, storeFeePrices, change };
        out.put(LEDGER_PARAMETERS_ITEM, answer);
      },
      async "on-db-write"(p, b, w) {
        const pending = keptOf(p).pending;
        if (pending === null || pending.height !== b.height) {
          throw new Error(`core-ledger-parameters: block ${b.height} reached on-db-write without its on-compute`);
        }
        if (pending.storeFeePrices) await insertFeePrices(w, b.height, pending.feePrices);
        if (pending.change !== null) await insertChange(w, rowOfChange(b.height, pending.change));
      },
      async "on-after-db-write"(p, b, read) {
        const kept = keptOf(p);
        const pending = kept.pending;
        kept.pending = null;
        if (pending !== null && pending.height === b.height && b.continues && (kept.history.through ?? -1n) === b.height - 1n) {
          if (pending.change !== null) kept.history.add({ height: b.height, ...pending.change });
          else kept.history.cover(b.height);
          kept.latest = pending.answer;
          kept.feePrices = { height: b.height, bytes: pending.feePrices };
          return;
        }
        // A block this process did not compute just before (a restart's re-delivery, a replaced session): from the tables.
        kept.latest = null;
        kept.feePrices = null;
        kept.history = await historyOf(read);
        kept.latest = await answerAt(p, read, b.height);
      },
    },
  });
}

/** `core-ledger-parameters` (see the module comment). */
export const CORE_LEDGER_PARAMETERS = coreLedgerParameters();
