/**
 * What the two Dust core modules share (`./core-dust-spends/`, `./core-dust-generations/`): a block's Dust events of
 * the kinds a module stores, read from `core-ledger-state`'s `ledger-events` item, each with its values
 * (`LedgerEvent.dust`, which the ledger adapter reads with a package of ledger 9 or later) and where it is.
 *
 * - **Where an event is**: its transaction's index in the block, its number among that transaction's events, every
 *   kind but contract logs counted, from 0 in emission order, and its logical and physical segment. The number is the
 *   one `core-ledger-state` gives every ledger event (`ledgerEventIndexes`), so the key `(height, tx_index,
 *   event_index)` of a Dust row never meets another ledger event's. Contract logs are not counted (the adapter gives
 *   them apart, as `vm-logs`), so an event after a contract log has a lower number than its place in the ledger's own
 *   list of the transaction's events.
 * - **Ledger 9 and later only.** The fork from ledger 8 to 9 wipes the Dust state, so no Dust event of ledger 8 is
 *   needed by any reader: a block whose `ledger-version` is `v8` has no row, and its Dust events carry no values. A
 *   ledger 8 event that carries values, or a ledger 9 Dust event without them or with another kind's, fails the
 *   block.
 * - **Values the adapter did not read.** A ledger 9 Dust event whose field the package gave in another form carries
 *   the adapter's reason instead of values (`UnreadDustFields`), so that the apply does not fail on a server without
 *   these modules; here it fails the block, with that reason, whichever Dust kinds the module stores.
 * - **Checked against what `core-ledger-state` extracted** from the same event: a spend's nullifier, new commitment
 *   and its position equal the event's `nullifier`, `commitment` and `treeIndex`; a first coin's generation index equals
 *   its `treeIndex`. A difference fails the block, naming the event and the field.
 * - What the ledger makes agree within one event (a first coin's owner and its record's, say) is checked by the module
 *   that stores that kind (`./core-dust-generations/`), not here, so it stops only a server that runs that module.
 */

import type { DustEventFields, LedgerEvent, LedgerEventKind } from "../ledger/types.js";
import type { BlockContext } from "../modules/declaration.js";
import { ledgerVersionOf } from "./core-block-commit/core-block-commit.js";
import { LEDGER_EVENTS_ITEM } from "./core-ledger-state/core-ledger-state.js";
import { ledgerEventIndexes } from "./core-ledger-state/events.js";

/** Where a Dust event is in its block (see the module comment). */
export interface DustEventPlace {
  /** Its transaction's index in the block. */
  readonly transaction: number;
  /** Its number among its transaction's events, every kind but contract logs counted, from 0. */
  readonly eventIndex: number;
  /** The logical segment of its transaction that emitted it. */
  readonly logicalSegment: number;
  /** The physical segment of its transaction that emitted it. */
  readonly physicalSegment: number;
}

/**
 * A Dust event's values (or the part of them a module stores) with where it is: one row of a Dust module's table,
 * without the height.
 */
export type DustRow<F extends { readonly kind: DustEventFields["kind"] }> = F & DustEventPlace;

/** The ledger event kind of each Dust value kind. */
export const DUST_EVENT_KINDS: Readonly<Record<DustEventFields["kind"], LedgerEventKind>> = Object.freeze({
  spend: "dust-spend-processed",
  "first-coin": "dust-initial-utxo",
  "generation-update": "dust-generation-dtime-update",
});

const VALUE_KIND_OF: ReadonlyMap<LedgerEventKind, DustEventFields["kind"]> = new Map(
  Object.entries(DUST_EVENT_KINDS).map(([valueKind, eventKind]) => [eventKind, valueKind as DustEventFields["kind"]]),
);

const hex = (bytes: Uint8Array | null): string => (bytes === null ? "none" : `0x${Buffer.from(bytes).toString("hex")}`);

/** Where an event is, as a module names it in what it throws: `block <height>, transaction <t>, event <e> (<kind>)`. */
export function dustEventAt(height: bigint, place: Pick<DustEventPlace, "transaction" | "eventIndex">, kind: LedgerEventKind): string {
  return `block ${height}, transaction ${place.transaction}, event ${place.eventIndex} (${kind})`;
}
const sameBytes = (a: Uint8Array | null, b: Uint8Array): boolean => a !== null && Buffer.compare(a, b) === 0;

/** The fields `core-ledger-state` extracted from `event` that differ from its Dust values, by name. */
function extractedDifferences(event: LedgerEvent, dust: DustEventFields): string[] {
  const differences: string[] = [];
  if (dust.kind === "spend") {
    if (!sameBytes(event.nullifier, dust.nullifier)) differences.push(`nullifier ${hex(event.nullifier)}, its value ${hex(dust.nullifier)}`);
    if (!sameBytes(event.commitment, dust.commitment)) differences.push(`commitment ${hex(event.commitment)}, its value ${hex(dust.commitment)}`);
    if (event.treeIndex !== dust.commitmentIndex) differences.push(`treeIndex ${String(event.treeIndex)}, its commitment index ${dust.commitmentIndex}`);
  } else if (dust.kind === "first-coin") {
    if (event.treeIndex !== dust.generationIndex) differences.push(`treeIndex ${String(event.treeIndex)}, its generation index ${dust.generationIndex}`);
  }
  return differences;
}

/**
 * Block `b`'s Dust events of the value kinds `kinds`, in emission order, each with its values and where it is (see the
 * module comment); none for a block of ledger 8. `moduleId` names the module in what it throws: a `TypeError` when
 * `b` has no `ledger-events` item, an `Error` for an event the module comment says fails the block.
 */
export function dustRowsOf<K extends DustEventFields["kind"]>(
  b: BlockContext,
  moduleId: string,
  kinds: readonly K[],
): DustRow<Extract<DustEventFields, { kind: K }>>[] {
  const events = b.items.get(LEDGER_EVENTS_ITEM);
  if (!Array.isArray(events)) {
    throw new TypeError(
      `the block at height ${b.height} has no ledger-events item ${moduleId} can read: core-ledger-state puts it at on-compute`,
    );
  }
  const ledger = ledgerVersionOf(b);
  const indexes = ledgerEventIndexes(events as readonly LedgerEvent[]);
  const rows: DustRow<Extract<DustEventFields, { kind: K }>>[] = [];
  for (const [i, event] of (events as readonly LedgerEvent[]).entries()) {
    const eventIndex = indexes[i] as number;
    const at = dustEventAt(b.height, { transaction: event.transaction, eventIndex }, event.kind);
    const valueKind = VALUE_KIND_OF.get(event.kind);
    const dust = event.dust ?? null;
    if (ledger === "v8" || valueKind === undefined) {
      if (dust !== null) throw new Error(`${moduleId}: ${at} carries Dust values, which ${ledger === "v8" ? "no ledger 8 event" : "only a Dust event"} has`);
      continue;
    }
    if (dust !== null && "unread" in dust) {
      throw new Error(`${moduleId}: ${at} of ledger ${ledger}: the ledger adapter did not read its Dust values: ${dust.unread}`);
    }
    if (dust === null || dust.kind !== valueKind) {
      throw new Error(`${moduleId}: ${at} of ledger ${ledger} has ${dust === null ? "no Dust values" : `the values of a ${dust.kind}`}`);
    }
    if (!(kinds as readonly string[]).includes(dust.kind)) continue;
    const differences = extractedDifferences(event, dust);
    if (differences.length > 0) {
      throw new Error(`${moduleId}: ${at}: what core-ledger-state extracted is not its value: ${differences.join("; ")}`);
    }
    const row: DustRow<DustEventFields> = Object.freeze({
      ...dust,
      transaction: event.transaction,
      eventIndex,
      logicalSegment: event.logicalSegment,
      physicalSegment: event.physicalSegment,
    });
    rows.push(row as DustRow<Extract<DustEventFields, { kind: K }>>);
  }
  return rows;
}

