/**
 * The SQL of `core-block-parsed` (`./core-block-parsed.ts`): its table, its migration, and the statement it writes each
 * block's transactions with.
 *
 * **The table** `core_block_parsed.transactions (height, tx_index) → size, event_index, phase_index, tx_hash, kind,
 * outcome` has one row per transaction. It is append-only. `event_index` is the chain event that placed the
 * transaction (a row of `core_chain_events`' tables, or an event not stored), and `phase_index` that event's
 * `ApplyExtrinsic` index as the chain stamped it. Block 0 has no events, so both are null there; a system transaction
 * applied under initialization or finalization has an event but no phase index.
 */

import { checkedPosition, checkedPositions } from "../positions.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { BlockTransaction } from "./core-block-parsed.js";

/** Its table: one row per transaction. */
export const TRANSACTIONS_TABLE = "core_block_parsed.transactions";

/** `core-block-parsed`'s migrations: applied once and recorded under `core-block-parsed`; they never change. */
export const CORE_BLOCK_PARSED_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${TRANSACTIONS_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  size integer NOT NULL CHECK (size > 0),
  event_index integer CHECK (event_index >= 0),
  phase_index integer CHECK (phase_index >= 0),
  tx_hash bytea NOT NULL CHECK (octet_length(tx_hash) = 32),
  kind text NOT NULL CHECK (kind IN ('regular', 'system')),
  outcome text NOT NULL CHECK (outcome IN ('success', 'partial', 'failure')),
  CHECK (event_index IS NOT NULL OR height = 0),
  CHECK (phase_index IS NULL OR event_index IS NOT NULL),
  CHECK (phase_index IS NOT NULL OR kind = 'system' OR height = 0),
  PRIMARY KEY (height, tx_index)
);`,
  },
]);

const INSERT_SQL = `INSERT INTO ${TRANSACTIONS_TABLE} (height, tx_index, size, event_index, phase_index, tx_hash, kind, outcome)
  SELECT $1::bigint, t.tx_index, t.size, t.event_index, t.phase_index, t.tx_hash, t.kind, t.outcome
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::bytea[], $7::text[], $8::text[])
    AS t (tx_index, size, event_index, phase_index, tx_hash, kind, outcome)`;

/** A nullable position of `column`, through `checkedPosition` when it is not null. */
const nullablePosition = (column: string, value: number | null): number | null =>
  value === null ? null : checkedPosition(`${TRANSACTIONS_TABLE}.${column}`, value);

/**
 * Inserts `transactions`, block `height`'s, as rows of the transactions table, in one statement. Block 0's phase index
 * is not stored: there the item gives each transaction's place in the body, which no event stamped.
 */
export async function insertTransactionRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  transactions: readonly Pick<
    BlockTransaction,
    "index" | "size" | "eventIndex" | "phaseIndex" | "hash" | "kind" | "outcome"
  >[],
): Promise<void> {
  await w.execute(INSERT_SQL, [
    height,
    checkedPositions(
      `${TRANSACTIONS_TABLE}.tx_index`,
      transactions.map((transaction) => transaction.index),
    ),
    transactions.map((transaction) => transaction.size),
    transactions.map((transaction) => nullablePosition("event_index", transaction.eventIndex)),
    transactions.map((transaction) => (height === 0n ? null : nullablePosition("phase_index", transaction.phaseIndex))),
    transactions.map((transaction) => transaction.hash),
    transactions.map((transaction) => transaction.kind),
    transactions.map((transaction) => transaction.outcome),
  ]);
}
