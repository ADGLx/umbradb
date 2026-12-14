/**
 * The SQL of `core-dust-spends` (`./core-dust-spends.ts`): its table, its migration, and the statement it writes each
 * block's rows with.
 *
 * **The table** `core_dust_spends.spends (height, tx_index, event_index)` has one row per Dust spend
 * (`dust-spend-processed`) of ledger 9 or later, keyed by its place among its transaction's ledger events as
 * `core-ledger-state` numbers them (`../dust-events.ts`), so its key order is chain order:
 * - `logical_segment`, `physical_segment`: the segments of its transaction that emitted it;
 * - `nullifier`: the spent coin's nullifier, 32 bytes (the field element little-endian);
 * - `declared_time`: the time the spend declared, whole seconds since the Unix epoch;
 * - `fee`: the fee paid, in specks (a `u128`);
 * - `commitment`: the new coin's commitment, 32 bytes as `nullifier`;
 * - `commitment_index`: the new coin's position in the Dust commitment tree.
 *
 * It is append-only.
 */

import { checkedPositions } from "../positions.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { DustRow } from "../dust-events.js";
import type { DustSpend } from "../../ledger/types.js";

/** Its table: one row per Dust spend. */
export const SPENDS_TABLE = "core_dust_spends.spends";

/** 2^128: a fee is below it. */
const U128_LIMIT = "340282366920938463463374607431768211456";

/** `core-dust-spends`' migrations: applied once, recorded under `core-dust-spends`, never changed. */
export const DUST_SPENDS_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${SPENDS_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  logical_segment integer NOT NULL CHECK (logical_segment >= 0),
  physical_segment integer NOT NULL CHECK (physical_segment >= 0),
  nullifier bytea NOT NULL CHECK (octet_length(nullifier) = 32),
  declared_time bigint NOT NULL CHECK (declared_time >= 0),
  fee numeric NOT NULL CHECK (fee >= 0 AND fee < ${U128_LIMIT}),
  commitment bytea NOT NULL CHECK (octet_length(commitment) = 32),
  commitment_index bigint NOT NULL CHECK (commitment_index >= 0),
  PRIMARY KEY (height, tx_index, event_index)
);`,
  },
]);

const INSERT_SQL = `INSERT INTO ${SPENDS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment, nullifier,
    declared_time, fee, commitment, commitment_index)
  SELECT $1::bigint, r.tx_index, r.event_index, r.logical_segment, r.physical_segment, r.nullifier, r.declared_time, r.fee,
    r.commitment, r.commitment_index
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::bytea[], $7::bigint[], $8::numeric[],
    $9::bytea[], $10::bigint[])
    AS r (tx_index, event_index, logical_segment, physical_segment, nullifier, declared_time, fee, commitment,
      commitment_index)`;

/** Inserts `rows`, block `height`'s, in one statement. */
export async function insertSpendRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  rows: readonly DustRow<DustSpend>[],
): Promise<void> {
  await w.execute(INSERT_SQL, [
    height,
    checkedPositions(`${SPENDS_TABLE}.tx_index`, rows.map((row) => row.transaction)),
    checkedPositions(`${SPENDS_TABLE}.event_index`, rows.map((row) => row.eventIndex)),
    rows.map((row) => row.logicalSegment),
    rows.map((row) => row.physicalSegment),
    rows.map((row) => row.nullifier),
    rows.map((row) => row.declaredTime),
    rows.map((row) => row.fee),
    rows.map((row) => row.commitment),
    rows.map((row) => row.commitmentIndex),
  ]);
}
