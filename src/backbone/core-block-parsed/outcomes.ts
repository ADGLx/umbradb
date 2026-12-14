/**
 * Each transaction's outcome as the chain recorded it (`success`, `partial` or `failure`), read from the chain event
 * that placed it in `block-parsed`: its `eventIndex` into `chain-events` (`./placement.ts`), matched to its extrinsic
 * by the event's phase. It is read the way the official indexer reads it (`midnight-indexer`
 * `chain-indexer/src/infra/subxt_node/runtimes/v2_1_0.rs`, `EventExt::outcome`, `SystemTransaction::transaction`):
 *
 * | Event | Outcome |
 * |---|---|
 * | `Midnight::TxApplied` | `success` |
 * | `Midnight::TxPartialSuccess` | `partial` |
 * | `System::ExtrinsicFailed` | `failure` |
 * | `MidnightSystem::SystemTransactionApplied` | `success` |
 *
 * Block 0 has no events: every transaction of its body is `success`, just as the official indexer treats the genesis
 * transactions as all applied (`genesis_transactions`).
 *
 * Which segments failed is not recorded here: the chain's event for a partial success carries only the transaction
 * hash, so segment results come from `core-ledger-state`.
 */

import type { ChainOutcome } from "../../ledger/types.js";
import type { ChainEvent } from "../core-chain-events/events.js";
import { MIDNIGHT, MIDNIGHT_SYSTEM, SYSTEM } from "./placement.js";

/** The outcome each event gives the transaction it placed, by `<pallet>::<event>` (see the module comment). */
export const OUTCOMES: Readonly<Record<string, ChainOutcome>> = Object.freeze({
  [`${MIDNIGHT.pallet}::${MIDNIGHT.applied}`]: "success",
  [`${MIDNIGHT.pallet}::${MIDNIGHT.partial}`]: "partial",
  [`${SYSTEM.pallet}::${SYSTEM.failed}`]: "failure",
  [`${MIDNIGHT_SYSTEM.pallet}::${MIDNIGHT_SYSTEM.applied}`]: "success",
});

/**
 * The outcome of `transaction` of block `height`, from the event of `events` that placed it (see the module comment);
 * throws when that event is missing or gives no outcome.
 */
export function outcomeOf(
  height: bigint,
  transaction: { readonly index: number; readonly eventIndex: number | null },
  events: readonly ChainEvent[],
): ChainOutcome {
  if (transaction.eventIndex === null) {
    if (height === 0n) return "success";
    throw new Error(`block ${height}: transaction ${transaction.index} names no chain event, as only block 0's may`);
  }
  // `chain-events[i]` is the block's event i (core-chain-events numbers them by their place).
  const event = events[transaction.eventIndex];
  const outcome = event === undefined ? undefined : OUTCOMES[`${event.pallet}::${event.name}`];
  if (outcome === undefined) {
    throw new Error(
      `block ${height}: transaction ${transaction.index} names the chain event ${transaction.eventIndex}, ` +
        `${event === undefined ? "which the block does not have" : `${event.pallet}::${event.name}, which gives no outcome`}`,
    );
  }
  return outcome;
}
