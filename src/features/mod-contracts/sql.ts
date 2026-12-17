/**
 * The statements of `mod-contracts`' routes. Each reads core tables of items the module requires, at or below the
 * height it is given, which is never above the read's committed height:
 * - `core_block_commit.blocks` and `core_block_commit.runtimes` (`blocks`): a block's hash and time, and the spec
 *   version in force at a height (the runtimes row at or below it);
 * - `core_ledger_state.contract_deploys` (`ledger-events`), by its unique `contract_address`, with its transaction's
 *   hash and outcome from `core_block_parsed.transactions` (`block-parsed`).
 *
 * A contract's state is read by `core-contract-states`' reader (`ContractStateReader`), not here.
 */

import type { ReadHandle } from "../../db/api.js";

type Read = Pick<ReadHandle, "query">;

/** The spec version in force at `$1`: the runtimes row at or below it. */
const SPEC_VERSION_AT = `(SELECT r.spec_version FROM core_block_commit.runtimes r WHERE r.height <= $1::bigint
    ORDER BY r.height DESC LIMIT 1)`;

const BLOCK_SQL = `SELECT b.hash, ${SPEC_VERSION_AT} AS spec_version FROM core_block_commit.blocks b WHERE b.height = $1::bigint`;

/** A stored block: its hash and the spec version in force at its height (its protocol version). */
export interface BlockRow {
  readonly hash: Uint8Array;
  readonly specVersion: number;
}

/**
 * The block stored at `height`, with the spec version in force there; undefined when no block is stored there. Throws
 * when the block has no runtimes row at or below it, which `core-block-commit` writes at every stored height.
 */
export async function blockAt(read: Read, height: bigint): Promise<BlockRow | undefined> {
  const [row] = await read.query(BLOCK_SQL, [height]);
  if (row === undefined) return undefined;
  if (row.spec_version === null || row.spec_version === undefined) {
    throw new Error(`the block at height ${height} has no spec version: core_block_commit.runtimes holds no row at or below it`);
  }
  return { hash: row.hash as Uint8Array, specVersion: Number(row.spec_version) };
}

// $1: the contract's address; $2: the highest height read.
const DEPLOY_SQL = `SELECT d.height::text AS height, d.tx_index, d.logical_segment, b.hash AS block_hash,
    (extract(epoch FROM b.block_time) * 1000)::bigint::text AS block_time_ms, t.tx_hash, t.outcome
  FROM core_ledger_state.contract_deploys d
  JOIN core_block_commit.blocks b ON b.height = d.height
  JOIN core_block_parsed.transactions t ON t.height = d.height AND t.tx_index = d.tx_index
  WHERE d.contract_address = $1 AND d.height <= $2::bigint`;

/** A transaction's outcome, as `core-block-parsed` stores it. */
export type Outcome = "success" | "partial" | "failure";

/** The deploy of a contract: where its `contract-deploy` event is, with its block and transaction. */
export interface DeployRow {
  readonly height: bigint;
  readonly txIndex: number;
  /** The deploy event's logical segment. */
  readonly segment: number;
  readonly blockHash: Uint8Array;
  readonly blockTimeMs: bigint;
  readonly txHash: Uint8Array;
  readonly outcome: Outcome;
}

/**
 * The deploy that created the contract at `address` (32 bytes), at or below `at`; undefined when no applied deploy
 * at or below `at` created it. The unique index on `contract_deploys.contract_address` finds it.
 */
export async function deployOf(read: Read, address: Uint8Array, at: bigint): Promise<DeployRow | undefined> {
  const [row] = await read.query(DEPLOY_SQL, [address, at]);
  if (row === undefined) return undefined;
  return {
    height: BigInt(row.height as string),
    txIndex: Number(row.tx_index),
    segment: Number(row.logical_segment),
    blockHash: row.block_hash as Uint8Array,
    blockTimeMs: BigInt(row.block_time_ms as string),
    txHash: row.tx_hash as Uint8Array,
    outcome: row.outcome as Outcome,
  };
}
