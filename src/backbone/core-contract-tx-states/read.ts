/**
 * The read of `core-contract-tx-states`: one contract's states after each transaction of one block that touched it,
 * as references that `ContractStateReader.load` takes (`../core-contract-states/read.ts`).
 *
 * Request time only. The caller must require `contract-tx-states` and `blocks`, whose tables this reads; it also reads
 * the configuration history, `core_chain.config`, which every read handle can read. Each statement goes through the
 * caller's `read` handle, so the answer is of the one committed state that handle sees.
 *
 * **Recorded.** A contract with no row at a height either was not touched there or the module did not record that
 * height, and the two must not be confused. So the answer says whether the module recorded the height: it did when
 * the handle has committed the height, the module's revision in force at it (the one with the latest start at or below
 * it) has no stop or a stop at or above it, and the module's table exists. A module never installed, inactive at the
 * height, or a database restored without its table all give `recorded: false` and no step.
 */

import type { ReadHandle } from "../../db/api.js";
import type { LedgerName } from "../../ledger/types.js";
import type { ContractStateRef } from "../core-contract-states/read.js";
import { CORE_CONTRACT_TX_STATES_ID } from "../core-ledger-state/core-ledger-state.js";
import { TX_STATES_TABLE } from "./sql.js";

/** One transaction that touched the contract, and where the contract's state after it is stored. */
export interface ContractTxStep {
  /** The transaction's index in its block. */
  readonly txIndex: number;
  /** The state after the transaction: its height is the block's, its ledger the block's ledger version. */
  readonly ref: ContractStateRef;
}

/** One contract's states at one height (see the module comment). */
export interface ContractTxStates {
  /** Whether the module recorded the height: false means nothing is known of the transactions, not that none touched it. */
  readonly recorded: boolean;
  /** The touching transactions, in transaction order; none when not recorded or when none touched the contract. */
  readonly steps: readonly ContractTxStep[];
}

/**
 * Whether the module recorded `$1`, and the ledger version in force at it (the runtimes row at or below it), in one
 * statement. The revision in force at `$1` is the entry's one with the latest start at or below it, since a later
 * revision replaces an earlier one from its start whatever the earlier's own stop; the primary key `(entry_id, start)`
 * serves the read. The table's presence is read from the catalog, so a database without it answers instead of failing.
 */
const RECORDED_SQL = `SELECT
    (SELECT c.stop IS NULL OR $1 <= c.stop FROM core_chain.config c
      WHERE c.entry_id = '${CORE_CONTRACT_TX_STATES_ID}' AND c.start <= $1 ORDER BY c.start DESC LIMIT 1) AS active,
    to_regclass('${TX_STATES_TABLE}') IS NOT NULL AS present,
    (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= $1 ORDER BY r.height DESC LIMIT 1)
      AS ledger_version`;

/** One contract's rows at one height, in transaction order: its primary key serves it. */
const STEPS_SQL = `SELECT tx_index, state_key FROM ${TX_STATES_TABLE}
  WHERE contract_address = $1 AND height = $2 ORDER BY tx_index`;

/** A copy that owns its buffer. */
const own = (bytes: unknown): Uint8Array => new Uint8Array(bytes as Uint8Array);

/**
 * The contract at `address` (32 bytes): its state after each transaction of block `height` that touched it, in
 * transaction order, and whether the module recorded that height (see the module comment). Throws a `RangeError` for
 * an address that is not 32 bytes or a negative height, and an `Error` when a recorded height has no ledger version.
 */
export async function contractTxStatesAt(
  read: Pick<ReadHandle, "query" | "height">,
  address: Uint8Array,
  height: bigint,
): Promise<ContractTxStates> {
  if (address.length !== 32) throw new RangeError(`a contract address is 32 bytes, not ${address.length}`);
  if (height < 0n) throw new RangeError(`a height is 0 or more, not ${height}`);
  const none: ContractTxStates = Object.freeze({ recorded: false, steps: Object.freeze([]) });
  if (read.height === null || height > read.height) return none;
  const [state] = await read.query(RECORDED_SQL, [height]);
  if (state?.active !== true || state.present !== true) return none;
  if (state.ledger_version === null || state.ledger_version === undefined) {
    throw new Error(`height ${height} has no ledger version: core_block_commit.runtimes holds no row at or below it`);
  }
  const ledger = state.ledger_version as LedgerName;
  const rows = await read.query(STEPS_SQL, [address, height]);
  return Object.freeze({
    recorded: true,
    steps: Object.freeze(
      rows.map((row) => Object.freeze({ txIndex: Number(row.tx_index), ref: Object.freeze({ height, ledger, key: own(row.state_key) }) })),
    ),
  });
}
