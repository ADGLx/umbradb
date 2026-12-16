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

import type { BlockWriteHandle } from "../../db/api.js";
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
