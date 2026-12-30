/**
 * The SQL of `core-contract-states` (`./core-contract-states.ts`): its table, its migration, and the statement it
 * writes each block's rows with.
 *
 * **The table** `core_contract_states.states (contract_address, height) → state_key, zswap_state_key` has one row per
 * contract and block: the key of the contract's state after the block, and the key of its zswap state. All three are
 * 32 bytes (`CHECK`s). The table is append-only.
 */

import type { BlockWriteHandle, ReadHandle } from "../../db/api.js";

/** Its table: one row per contract and block. */
export const STATES_TABLE = "core_contract_states.states";

/** `core-contract-states`' migrations: applied once, recorded under `core-contract-states`, never changed. */
export const CONTRACT_STATES_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${STATES_TABLE} (
  contract_address bytea NOT NULL CHECK (octet_length(contract_address) = 32),
  height bigint NOT NULL CHECK (height >= 0),
  state_key bytea NOT NULL CHECK (octet_length(state_key) = 32),
  zswap_state_key bytea NOT NULL CHECK (octet_length(zswap_state_key) = 32),
  PRIMARY KEY (contract_address, height)
);`,
  },
]);

/** A row of `core_contract_states.states`: a contract's keys after the block. */
export interface ContractStateRow {
  readonly address: Uint8Array;
  readonly stateKey: Uint8Array;
  readonly zswapStateKey: Uint8Array;
}

const INSERT_SQL = `INSERT INTO ${STATES_TABLE} (contract_address, height, state_key, zswap_state_key)
  SELECT r.contract_address, $1::bigint, r.state_key, r.zswap_state_key
  FROM unnest($2::bytea[], $3::bytea[], $4::bytea[]) AS r (contract_address, state_key, zswap_state_key)`;

/** Inserts `rows`, block `height`'s, in one statement. */
export async function insertStateRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  rows: readonly ContractStateRow[],
): Promise<void> {
  await w.execute(INSERT_SQL, [
    height,
    rows.map((row) => row.address),
    rows.map((row) => row.stateKey),
    rows.map((row) => row.zswapStateKey),
  ]);
}

/**
 * The contract's last state at or below `$2`, with the ledger version in force at its height (the runtimes row at or
 * below it).
 *
 * It is written as a range of the primary key `(contract_address, height)`, ordered by both of its columns, so that
 * only that key gives the order and one row of it is read. With `contract_address = $1 AND height <= $2 ORDER BY height`
 * PostgreSQL may instead walk an index that starts with the height (`mod-chain` declares one) back to the contract's
 * last row: thousands of pages for a contract with many rows that no recent block touched.
 */
const LAST_STATE_SQL = `SELECT s.height, s.state_key,
    (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= s.height ORDER BY r.height DESC LIMIT 1)
      AS ledger_version
  FROM ${STATES_TABLE} s
  WHERE (s.contract_address, s.height) <= ($1, $2) AND s.contract_address >= $1
  ORDER BY s.contract_address DESC, s.height DESC LIMIT 1`;

/**
 * The row of the contract at `address`'s last state at or below `height` (`height`, `state_key`, `ledger_version`), or
 * undefined when it has none. Takes any handle that reads.
 */
export async function lastStateRow(
  read: Pick<ReadHandle, "query">,
  address: Uint8Array,
  height: bigint,
): Promise<Record<string, unknown> | undefined> {
  const [row] = await read.query(LAST_STATE_SQL, [address, height]);
  return row;
}
