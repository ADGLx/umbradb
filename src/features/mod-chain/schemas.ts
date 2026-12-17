/**
 * The shapes of `mod-chain`'s four routes, as zod schemas. The core checks every input and writes every output with
 * them, and the TypeScript types come from the same schemas.
 *
 * - **Hashes** (a transaction's, a block's) are `0x` and 64 lowercase hex digits on both sides: a hash in another
 *   case or without the prefix is refused.
 * - **Heights** are a `bigint` to the handler and digits in a string to a client (`uintText`). A transaction's index,
 *   its size, a segment's number and a protocol version are JSON numbers.
 * - **A block's time** is RFC 3339 in UTC, with milliseconds when it has any.
 * - **Every answer** states the committed height and block hash it was read at (`height`, `hash`).
 */

import { z } from "zod";
import { hashHex } from "../../config/core-settings.js";
import { uintText } from "../../helpers/bigint-text.js";

/** 32 bytes: `0x` and 64 lowercase hex digits. */
const bytes32 = () => hashHex().describe("32 bytes as 0x-prefixed lowercase hex");
/** A block height. */
const height = () => uintText(64);
const count = () => z.int().min(0);
/** A block's time, RFC 3339 in UTC, with milliseconds when it has any. */
const blockTime = () => z.string().describe("RFC 3339 in UTC, with milliseconds when it has any");
/** The spec version of the runtime in force at the block's height (the official indexer's `protocolVersion`). */
const protocolVersion = () => z.int().min(0).describe("the spec version of the runtime in force at the block's height");

/** A transaction's kind. */
export const TransactionKind = z.enum(["regular", "system"]);
/** A transaction's outcome on chain: every segment applied, some, or none. */
export const TransactionOutcome = z.enum(["success", "partial", "failure"]);

/** One segment's result: segment 0 is the guaranteed one, each later one a fallible one. */
export const SegmentResult = z.strictObject({ segment: count(), success: z.boolean() });
export type SegmentResult = z.output<typeof SegmentResult>;

/** A transaction's segment results, by segment; null where no part provides `segment-results`. */
const segments = () =>
  z.array(SegmentResult).nullable().describe("the segment results, segment 0 first; null on an instance that does not run core-ledger-state");

/** `getTransaction`'s input: the transaction's hash. */
export const TransactionRequest = z.strictObject({
  hash: bytes32().describe("the transaction's hash, 0x and 64 lowercase hex digits"),
});
export type TransactionRequest = z.output<typeof TransactionRequest>;

/** One stored transaction with the hash asked: where it is, its protocol version, kind, size, outcome and segments. */
export const TransactionRecord = z.strictObject({
  height: height(),
  txIndex: count(),
  blockHash: bytes32(),
  blockTime: blockTime(),
  protocolVersion: protocolVersion(),
  kind: TransactionKind,
  size: count(),
  outcome: TransactionOutcome,
  segments: segments(),
});
export type TransactionRecord = z.output<typeof TransactionRecord>;

/** `getTransaction`'s output: the height and hash read at, and every stored transaction with the hash, by height. */
export const TransactionResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  transactions: z.array(TransactionRecord),
});
export type TransactionResponse = z.output<typeof TransactionResponse>;

/** `getBlock`'s input: exactly one of `height` and `hash` (the handler refuses neither and both). */
export const BlockRequest = z.strictObject({
  height: height().optional().describe("the block's height; give this or hash"),
  hash: bytes32().optional().describe("the block's hash, 0x and 64 lowercase hex digits; give this or height"),
});
export type BlockRequest = z.output<typeof BlockRequest>;

/** A transaction of a block. */
export const BlockTransaction = z.strictObject({
  hash: bytes32(),
  txIndex: count(),
  kind: TransactionKind,
  size: count(),
  outcome: TransactionOutcome,
  segments: segments(),
});
export type BlockTransaction = z.output<typeof BlockTransaction>;

/**
 * A block: its header and its transactions by index. `transactions` is null for a block below `mod-chain`'s first
 * height that has no transaction row: it may not have been parsed.
 */
export const BlockRecord = z.strictObject({
  height: height(),
  hash: bytes32(),
  parentHash: bytes32(),
  blockTime: blockTime(),
  protocolVersion: protocolVersion(),
  transactions: z.array(BlockTransaction).nullable(),
});
export type BlockRecord = z.output<typeof BlockRecord>;

/** `getBlock`'s output: the height and hash read at, and the block. */
export const BlockResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  block: BlockRecord,
});
export type BlockResponse = z.output<typeof BlockResponse>;

/** `getHead`'s input: none. */
export const HeadRequest = z.strictObject({});

/** `getHead`'s output: the committed height read at, its block hash, time and protocol version. */
export const HeadResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  blockTime: blockTime(),
  protocolVersion: protocolVersion(),
});
export type HeadResponse = z.output<typeof HeadResponse>;

/** The parts a `getBlocks` request names in `include`, each one field of every block of the answer. */
export const BLOCK_PARTS = Object.freeze(["contracts", "zswap", "unshielded", "zswap-root", "mints"] as const);
export type BlockPart = (typeof BLOCK_PARTS)[number];

/** The most contract addresses one `getBlocks` request's `contract` names: about 6.7 KB of query text. */
export const MAX_CONTRACT_FILTER = 100;

/**
 * `getBlocks`' input. `include` and `contract` are comma-separated lists, read by the handler, which refuses an
 * unknown or repeated part, a malformed address and more than {@link MAX_CONTRACT_FILTER} of them.
 */
export const BlocksRequest = z.strictObject({
  from: height().describe("the first height of the range"),
  to: height().optional().describe("the last height of the range; the committed height without it"),
  include: z
    .string()
    .optional()
    .describe("the parts each block carries, comma-separated: contracts, zswap, unshielded, zswap-root, mints; none without it"),
  contract: z
    .string()
    .optional()
    .describe(`only with include=contracts: 1 to ${MAX_CONTRACT_FILTER} contract addresses, comma-separated, each 0x and 64 lowercase hex digits`),
  skip: z
    .enum(["empty"])
    .optional()
    .describe("empty: leave out each block with no transaction and nothing in the requested parts, except the answer's last block"),
});
export type BlocksRequest = z.output<typeof BlocksRequest>;

/** A block of a range: `getBlock`'s block, with one field per requested part. */
export const RangeBlock = z.strictObject({
  ...BlockRecord.shape,
});
export type RangeBlock = z.output<typeof RangeBlock>;

/**
 * `getBlocks`' output: the height and hash read at, the range asked from, the last height given (`to`), the height to
 * ask from next (null when `to` is the request's `to`, or the committed height without one), and the blocks in height
 * order.
 */
export const BlocksResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  from: height(),
  to: height(),
  next: height().nullable().describe("the height after to; null when to is the request's to (the committed height without one)"),
  blocks: z.array(RangeBlock),
});
export type BlocksResponse = z.output<typeof BlocksResponse>;
