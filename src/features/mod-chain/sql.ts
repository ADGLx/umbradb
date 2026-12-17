/**
 * The statements of `mod-chain`'s routes: reads of `core_block_parsed.transactions` (`core-block-parsed`'s table item
 * `block-parsed`), `core_block_commit.blocks` and `runtimes` (`core-block-commit`'s `blocks`), and, where a part
 * provides it, `core_ledger_state.segment_results` (`core-ledger-state`'s `segment-results`).
 *
 * `getBlocks` reads a span of heights with one statement per table, on each table's primary key, and the configuration
 * history (`core_chain.config`) for the heights at which the core modules of the parts it serves were active.
 *
 * Every read takes the height it answers at and gives no row above it. A transaction's hash is looked up through the
 * index the module declares on `transactions (tx_hash)`, which is not unique: one hash may be stored at two heights.
 * A block's protocol version is the spec version of the last `runtimes` row at or below its height.
 */

import type { ReadHandle } from "../../db/api.js";

type Read = Pick<ReadHandle, "query">;

/** A stored transaction, as a route reads it. */
export interface TransactionRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly txHash: Uint8Array;
  readonly kind: "regular" | "system";
  readonly size: number;
  readonly outcome: "success" | "partial" | "failure";
}

/** A transaction found by its hash, with its block's hash, time and protocol version. */
export interface LocatedTransactionRow extends TransactionRow {
  readonly blockHash: Uint8Array;
  readonly blockTimeMs: bigint;
  readonly specVersion: number | null;
}

/** A stored block, as a route reads it. */
export interface BlockRow {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly blockTimeMs: bigint;
  readonly specVersion: number | null;
}

/** One segment result of a transaction. */
export interface SegmentRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly segment: number;
  readonly success: boolean;
}

/** The spec version in force at `<alias>.height`: the last `runtimes` row at or below it. */
const specVersionAt = (alias: string): string =>
  `(SELECT r.spec_version FROM core_block_commit.runtimes r WHERE r.height <= ${alias}.height ORDER BY r.height DESC LIMIT 1) AS spec_version`;
const BLOCK_TIME_MS = "(extract(epoch FROM b.block_time) * 1000)::bigint::text AS block_time_ms";

const transactionOf = (row: Record<string, unknown>): TransactionRow => ({
  height: BigInt(row.height as string),
  txIndex: Number(row.tx_index),
  txHash: row.tx_hash as Uint8Array,
  kind: row.kind as TransactionRow["kind"],
  size: Number(row.size),
  outcome: row.outcome as TransactionRow["outcome"],
});
const specVersionOf = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** The lookup by hash, through the module's index on `tx_hash`. $1: the hash; $2: the read's height. */
export const TRANSACTIONS_BY_HASH_SQL = `SELECT t.height::text AS height, t.tx_index, t.tx_hash, t.kind, t.size, t.outcome, b.hash AS block_hash,
       ${BLOCK_TIME_MS}, ${specVersionAt("t")}
  FROM core_block_parsed.transactions t JOIN core_block_commit.blocks b ON b.height = t.height
 WHERE t.tx_hash = $1 AND t.height <= $2::bigint
 ORDER BY t.height, t.tx_index`;

/** Every stored transaction whose hash is `hash`, at or below `at`, by height then index. */
export async function transactionsByHash(read: Read, hash: Uint8Array, at: bigint): Promise<LocatedTransactionRow[]> {
  return (await read.query(TRANSACTIONS_BY_HASH_SQL, [hash, at])).map((row) => ({
    ...transactionOf(row),
    blockHash: row.block_hash as Uint8Array,
    blockTimeMs: BigInt(row.block_time_ms as string),
    specVersion: specVersionOf(row.spec_version),
  }));
}

const segmentOf = (row: Record<string, unknown>): SegmentRow => ({
  height: BigInt(row.height as string),
  txIndex: Number(row.tx_index),
  segment: Number(row.segment),
  success: row.success === true,
});

// $1: the hash; $2: the read's height.
const SEGMENTS_BY_HASH_SQL = `SELECT s.height::text AS height, s.tx_index, s.segment, s.success
  FROM core_block_parsed.transactions t
  JOIN core_ledger_state.segment_results s ON s.height = t.height AND s.tx_index = t.tx_index
 WHERE t.tx_hash = $1 AND t.height <= $2::bigint
 ORDER BY s.height, s.tx_index, s.segment`;

/** The segment results of every transaction whose hash is `hash`, at or below `at`. Needs `segment-results`. */
export async function segmentsByHash(read: Read, hash: Uint8Array, at: bigint): Promise<SegmentRow[]> {
  return (await read.query(SEGMENTS_BY_HASH_SQL, [hash, at])).map(segmentOf);
}

const blockOf = (row: Record<string, unknown>): BlockRow => ({
  height: BigInt(row.height as string),
  hash: row.hash as Uint8Array,
  blockTimeMs: BigInt(row.block_time_ms as string),
  specVersion: specVersionOf(row.spec_version),
});

const BLOCK_COLUMNS = `b.height::text AS height, b.hash, ${BLOCK_TIME_MS}, ${specVersionAt("b")}`;
// $1: the height; $2: the read's height.
const BLOCK_AT_SQL = `SELECT ${BLOCK_COLUMNS} FROM core_block_commit.blocks b WHERE b.height = $1::bigint AND b.height <= $2::bigint`;
// $1: the hash; $2: the read's height.
const BLOCK_BY_HASH_SQL = `SELECT ${BLOCK_COLUMNS} FROM core_block_commit.blocks b WHERE b.hash = $1 AND b.height <= $2::bigint`;

/** The block stored at `height`, if it is at or below `at`. */
export async function blockAt(read: Read, height: bigint, at: bigint): Promise<BlockRow | undefined> {
  const [row] = await read.query(BLOCK_AT_SQL, [height, at]);
  return row === undefined ? undefined : blockOf(row);
}

/** The stored block whose hash is `hash`, if it is at or below `at`. */
export async function blockByHash(read: Read, hash: Uint8Array, at: bigint): Promise<BlockRow | undefined> {
  const [row] = await read.query(BLOCK_BY_HASH_SQL, [hash, at]);
  return row === undefined ? undefined : blockOf(row);
}

// $1: the height.
const BLOCK_TRANSACTIONS_SQL = `SELECT t.height::text AS height, t.tx_index, t.tx_hash, t.kind, t.size, t.outcome
  FROM core_block_parsed.transactions t WHERE t.height = $1::bigint ORDER BY t.tx_index`;

/** The transactions stored at `height`, by index. */
export async function transactionsAt(read: Read, height: bigint): Promise<TransactionRow[]> {
  return (await read.query(BLOCK_TRANSACTIONS_SQL, [height])).map(transactionOf);
}

// $1: the height.
const BLOCK_SEGMENTS_SQL = `SELECT s.height::text AS height, s.tx_index, s.segment, s.success
  FROM core_ledger_state.segment_results s WHERE s.height = $1::bigint ORDER BY s.tx_index, s.segment`;

/** The segment results of the transactions stored at `height`. Needs `segment-results`. */
export async function segmentsAt(read: Read, height: bigint): Promise<SegmentRow[]> {
  return (await read.query(BLOCK_SEGMENTS_SQL, [height])).map(segmentOf);
}

// $1: the first height; $2: the last height.
const BLOCKS_IN_SQL = `SELECT ${BLOCK_COLUMNS} FROM core_block_commit.blocks b
 WHERE b.height >= $1::bigint AND b.height <= $2::bigint ORDER BY b.height`;

/** The blocks stored from `from` to `to`, both included, by height: one statement, on the blocks' primary key. */
export async function blocksIn(read: Read, from: bigint, to: bigint): Promise<BlockRow[]> {
  return (await read.query(BLOCKS_IN_SQL, [from, to])).map(blockOf);
}

// $1: the first height; $2: the last height.
const TRANSACTIONS_IN_SQL = `SELECT t.height::text AS height, t.tx_index, t.tx_hash, t.kind, t.size, t.outcome
  FROM core_block_parsed.transactions t WHERE t.height >= $1::bigint AND t.height <= $2::bigint ORDER BY t.height, t.tx_index`;

/** The transactions stored from `from` to `to`, by height then index: one statement, on the primary key. */
export async function transactionsIn(read: Read, from: bigint, to: bigint): Promise<TransactionRow[]> {
  return (await read.query(TRANSACTIONS_IN_SQL, [from, to])).map(transactionOf);
}

// $1: the first height; $2: the last height.
const SEGMENTS_IN_SQL = `SELECT s.height::text AS height, s.tx_index, s.segment, s.success
  FROM core_ledger_state.segment_results s WHERE s.height >= $1::bigint AND s.height <= $2::bigint
 ORDER BY s.height, s.tx_index, s.segment`;

/** The segment results stored from `from` to `to`: one statement, on the primary key. Needs `segment-results`. */
export async function segmentsIn(read: Read, from: bigint, to: bigint): Promise<SegmentRow[]> {
  return (await read.query(SEGMENTS_IN_SQL, [from, to])).map(segmentOf);
}

/** A revision of a configuration entry that provides some of the items asked: its heights and the items. */
export interface ProviderRevision {
  readonly start: bigint;
  /** The last height it covers; null for no end. */
  readonly stop: bigint | null;
  readonly provides: readonly string[];
}

// $1: the items.
const PROVIDER_REVISIONS_SQL = `SELECT k.start::text AS start, k.stop::text AS stop, k.provides
  FROM core_chain.config k WHERE k.provides && $1::text[] ORDER BY k.start`;

/** The revisions of the configuration history (`core_chain.config`) that provide any of `items`, by start. */
export async function providerRevisions(read: Read, items: readonly string[]): Promise<ProviderRevision[]> {
  if (items.length === 0) return [];
  return (await read.query(PROVIDER_REVISIONS_SQL, [[...items]])).map((row) => ({
    start: BigInt(row.start as string),
    stop: row.stop === null || row.stop === undefined ? null : BigInt(row.stop as string),
    provides: row.provides as string[],
  }));
}
