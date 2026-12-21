/**
 * The SQL of `core-contract-tx-states` (`./core-contract-tx-states.ts`): its table, its migration, and the statement it
 * writes each block's rows with.
 *
 * **The table** `core_contract_tx_states.states (contract_address, height, tx_index) → state_key` has one row per
 * contract and transaction that touched it: the key of the contract's state after that transaction. The address and
 * the key are 32 bytes (`CHECK`s); `tx_index` is the transaction's index in its block, an `integer` from 0. The block's
 * last row for a contract has the key `core_contract_states.states` holds for that contract and block. The table is
 * append-only and unpartitioned; its primary key serves the read of one contract's rows at one height in transaction
 * order.
 */

import type { BlockWriteHandle, ReadHandle } from "../../db/api.js";
import { checkedPositions } from "../positions.js";

/** Its table: one row per contract and touching transaction. */
export const TX_STATES_TABLE = "core_contract_tx_states.states";

/** `core-contract-tx-states`' migrations: applied once, recorded under `core-contract-tx-states`, never changed. */
export const CONTRACT_TX_STATES_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${TX_STATES_TABLE} (
  contract_address bytea NOT NULL CHECK (octet_length(contract_address) = 32),
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  state_key bytea NOT NULL CHECK (octet_length(state_key) = 32),
  PRIMARY KEY (contract_address, height, tx_index)
);`,
  },
]);

/** A row of `core_contract_tx_states.states`: a contract's state key after one transaction that touched it. */
export interface ContractTxStateRow {
  readonly address: Uint8Array;
  readonly txIndex: number;
  readonly stateKey: Uint8Array;
}

const INSERT_SQL = `INSERT INTO ${TX_STATES_TABLE} (contract_address, height, tx_index, state_key)
  SELECT r.contract_address, $1::bigint, r.tx_index, r.state_key
  FROM unnest($2::bytea[], $3::integer[], $4::bytea[]) AS r (contract_address, tx_index, state_key)`;

/**
 * Inserts `rows`, block `height`'s, in one statement. Each transaction index passes `checkedPosition` first, so one
 * outside the column's range stops the block with `position-out-of-range` before anything is sent.
 */
export async function insertTxStateRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  rows: readonly ContractTxStateRow[],
): Promise<void> {
  const txIndexes = checkedPositions(`${TX_STATES_TABLE}.tx_index`, rows.map((row) => row.txIndex));
  await w.execute(INSERT_SQL, [height, rows.map((row) => row.address), txIndexes, rows.map((row) => row.stateKey)]);
}

/**
 * Whether the module `$2` recorded `$1`, and the ledger version in force at it (the runtimes row at or below it), in
 * one statement. The revision in force at `$1` is the entry's one with the latest start at or below it, since a later
 * revision replaces an earlier one from its start whatever the earlier's own stop; the primary key `(entry_id, start)`
 * serves the read. The table's presence is read from the catalog, so a database without it answers instead of failing.
 */
const RECORDED_SQL = `SELECT
    (SELECT c.stop IS NULL OR $1 <= c.stop FROM core_chain.config c
      WHERE c.entry_id = $2 AND c.start <= $1 ORDER BY c.start DESC LIMIT 1) AS active,
    to_regclass('${TX_STATES_TABLE}') IS NOT NULL AS present,
    (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= $1 ORDER BY r.height DESC LIMIT 1)
      AS ledger_version`;

/** One contract's rows at one height, in transaction order: its primary key serves it. */
const STEPS_SQL = `SELECT tx_index, state_key FROM ${TX_STATES_TABLE}
  WHERE contract_address = $1 AND height = $2 ORDER BY tx_index`;

/** What {@link recordedAt} reads of a height. */
export interface RecordedAt {
  /** Whether the module's revision in force at the height has no stop or a stop at or above it. */
  readonly active: boolean;
  /** Whether the module's table exists. */
  readonly present: boolean;
  /** The ledger version in force at the height, or null when no runtimes row is at or below it. */
  readonly ledgerVersion: string | null;
}

/** Whether the module `entryId` recorded `height`, and the ledger version in force there (see {@link RECORDED_SQL}). */
export async function recordedAt(read: Pick<ReadHandle, "query">, entryId: string, height: bigint): Promise<RecordedAt> {
  const [row] = await read.query(RECORDED_SQL, [height, entryId]);
  return {
    active: row?.active === true,
    present: row?.present === true,
    ledgerVersion: row?.ledger_version === null || row?.ledger_version === undefined ? null : (row.ledger_version as string),
  };
}

/** The contract at `address`'s rows at `height`, in transaction order, as `tx_index` and `state_key`. */
export function txStateRows(read: Pick<ReadHandle, "query">, address: Uint8Array, height: bigint): Promise<Record<string, unknown>[]> {
  return read.query(STEPS_SQL, [address, height]);
}
