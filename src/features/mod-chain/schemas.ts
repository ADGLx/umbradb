/**
 * The shapes of `mod-chain`'s four routes, as zod schemas. The core checks every input and writes every output with
 * them, and the TypeScript types come from the same schemas.
 *
 * - **Hashes** (a transaction's, a block's) are `0x` and 64 lowercase hex digits on both sides: a hash in another
 *   case or without the prefix is refused.
 * - **Heights** are a `bigint` to the handler and digits in a string to a client (`uintText`). A transaction's index,
 *   its size, a segment's number and a protocol version are JSON numbers.
 * - **A block's time** is RFC 3339 in UTC, with milliseconds when it has any.
 * - **The committed height and block hash an answer was read at** are in its `X-Umbra-Height` and `X-Umbra-Hash`
 *   headers, which the core adds. Only `getHead`, whose answer they are, gives them in the body.
 */

import { z } from "zod";
import { hashHex, hexBytes } from "../../config/core-settings.js";
import { uintText } from "../../helpers/bigint-text.js";
import { DEFAULT_LIST_LIMIT } from "../../modules/route.js";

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

/** A transaction identifier: its serialization as the ledger gives it, as `0x` hex. */
const identifier = () =>
  hexBytes()
    .min(4, { error: "expected at least one byte" })
    .describe("a transaction identifier, as the ledger's Transaction.identifiers() gives it: 0x and lowercase hex");

/** A transaction's identifiers; null where `core-tx-identifiers` did not run at its height. */
const identifiers = () =>
  z.array(identifier()).nullable().describe("its identifiers, in the ledger's order; null where core-tx-identifiers did not run at its height");

/** `getTransaction`'s input: exactly one of the transaction's hash and one of its identifiers (the handler refuses neither and both). */
export const TransactionRequest = z.strictObject({
  hash: bytes32().optional().describe("the transaction's hash, 0x and 64 lowercase hex digits; give this or identifier"),
  identifier: identifier().optional().describe("one of the transaction's identifiers; give this or hash. Needs core-tx-identifiers"),
});
export type TransactionRequest = z.output<typeof TransactionRequest>;

/** One stored transaction asked for: its hash, where it is, its protocol version, kind, size, outcome, segments and identifiers. */
export const TransactionRecord = z.strictObject({
  hash: bytes32(),
  height: height(),
  txIndex: count(),
  blockHash: bytes32(),
  blockTime: blockTime(),
  protocolVersion: protocolVersion(),
  kind: TransactionKind,
  size: count(),
  outcome: TransactionOutcome,
  segments: segments(),
  identifiers: identifiers(),
});
export type TransactionRecord = z.output<typeof TransactionRecord>;

/** `getTransaction`'s output: every stored transaction with the hash or the identifier, by height then index. */
export const TransactionResponse = z.strictObject({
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
  identifiers: identifiers(),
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

/** `getBlock`'s output: the block. */
export const BlockResponse = z.strictObject({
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
  to: height().optional().describe(`the last height of the range; without it, ${DEFAULT_LIST_LIMIT} heights at most`),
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

/** 32 bytes of a part (a nullifier, a commitment, a root, an intent hash, a token type, a contract address). */
const partBytes = () => hashHex();
/** A contract address, or null for a coin no contract owns. */
const owningContract = () => hashHex().nullable().describe("the contract that owns the coin, 32 bytes as 0x hex; null for a user's coin");
/** Where a zswap event is: its transaction, its index among the transaction's events, and both segments. */
const eventPlace = {
  txIndex: count(),
  eventIndex: count(),
  logicalSegment: count(),
  physicalSegment: count(),
} as const;

/** A zswap input: a nullifier. */
export const ZswapInput = z.strictObject({ ...eventPlace, nullifier: partBytes(), contract: owningContract() });
export type ZswapInput = z.output<typeof ZswapInput>;

/** A zswap output: a commitment and its index in the commitment tree. */
export const ZswapOutput = z.strictObject({ ...eventPlace, commitment: partBytes(), treeIndex: uintText(64), contract: owningContract() });
export type ZswapOutput = z.output<typeof ZswapOutput>;

/** The part `zswap`: a block's zswap inputs and outputs, each by transaction then event. */
export const ZswapPart = z.strictObject({ inputs: z.array(ZswapInput), outputs: z.array(ZswapOutput) });
export type ZswapPart = z.output<typeof ZswapPart>;

/** The part `zswap-root`: the zswap commitment tree's root and size (its first free index) after the block. */
export const ZswapRootPart = z.strictObject({
  root: partBytes().describe("the tree's root after the block, its 32 little-endian bytes as 0x hex"),
  firstFree: uintText(64).describe("the tree's first free index after the block: its size"),
});
export type ZswapRootPart = z.output<typeof ZswapRootPart>;

/** An unshielded output a block created. */
export const CreatedOutput = z.strictObject({
  txIndex: count().describe("the transaction that created it"),
  intentHash: partBytes(),
  outputNo: count(),
  owner: z.string().describe("the owner's unshielded address, Bech32m: mn_addr1… on Mainnet, mn_addr_<network>1… elsewhere"),
  tokenType: partBytes(),
  value: uintText(128),
});
export type CreatedOutput = z.output<typeof CreatedOutput>;

/** An unshielded output a block spent, with where it was created. */
export const SpentOutput = z.strictObject({
  ...CreatedOutput.shape,
  txIndex: count().describe("the transaction that spent it"),
  createdHeight: height(),
  createdTxIndex: count(),
});
export type SpentOutput = z.output<typeof SpentOutput>;

/**
 * The part `unshielded`: the outputs a block created, by transaction and position, and those it spent, by spending
 * transaction, intent hash and output number, every address.
 */
export const UnshieldedPart = z.strictObject({ created: z.array(CreatedOutput), spent: z.array(SpentOutput) });
export type UnshieldedPart = z.output<typeof UnshieldedPart>;

/** A contract action's kind, as the chain event names it. */
export const ContractActionKind = z.enum(["call", "maintain", "deploy"]);

/** A contract action: a chain event naming a transaction that called, maintained or deployed a contract. */
export const ContractAction = z.strictObject({
  txIndex: count().describe("the regular transaction the event names"),
  eventIndex: count().describe("the event's index in the block"),
  kind: ContractActionKind,
  address: partBytes().describe("the contract's address, 32 bytes as 0x hex"),
});
export type ContractAction = z.output<typeof ContractAction>;

/** Why a contract state entry has no bytes. */
export const StateRefusal = z.enum(["too-large", "ledger-v8", "answer-full"]);
export type StateRefusal = z.output<typeof StateRefusal>;

/**
 * A contract's state after a transaction of the block (`txIndex`), or after the whole block (`txIndex` null). Without
 * its bytes (`state` null) it says why (`refused`). `mod-contracts`' state route serves the state after a block only,
 * so a refused state after an earlier transaction than the contract's last of the block has no other route.
 */
export const ContractStateEntry = z.strictObject({
  address: partBytes().describe("the contract's address, 32 bytes as 0x hex"),
  txIndex: count().nullable().describe("the transaction the state is after; null for the state after the whole block"),
  ledger: z.string().describe("the ledger version the state's bytes decode with (v9)"),
  state: hexBytes().nullable().describe("the state's tagged serialization, as ContractState.serialize gives it; null when refused"),
  refused: StateRefusal.optional().describe(
    "why state is null: too-large (over the state reader's bound), ledger-v8 (ledger 8 states are not loaded), answer-full (the answer reached apiRangeBytes; first block only)",
  ),
});
export type ContractStateEntry = z.output<typeof ContractStateEntry>;

/**
 * The part `contracts`: the block's contract actions by transaction then event, and its contracts' states by address.
 * `perTransaction` says whether the states are after each touching transaction, or after the whole block.
 */
export const ContractsPart = z.strictObject({
  perTransaction: z
    .boolean()
    .describe(
      "true where the states after each transaction were recorded at the block, false where only the state after the block was. They are served only while core-contract-tx-states is in the instance's build: once it is removed, the blocks it recorded are answered with the states after the block.",
    ),
  actions: z.array(ContractAction),
  states: z.array(ContractStateEntry),
});
export type ContractsPart = z.output<typeof ContractsPart>;

/** A block of a range: `getBlock`'s block, with one field per requested part; a part not requested is left out. */
export const RangeBlock = z.strictObject({
  ...BlockRecord.shape,
  contracts: ContractsPart.optional(),
  zswap: ZswapPart.optional(),
  unshielded: UnshieldedPart.optional(),
  zswapRoot: ZswapRootPart.optional(),
});
export type RangeBlock = z.output<typeof RangeBlock>;

/**
 * `getBlocks`' output: the range asked from, the last height given (`to`), the height to ask from next (null when `to`
 * is the request's `to`, or the committed height without one), and the blocks in height order.
 */
export const BlocksResponse = z.strictObject({
  from: height(),
  to: height(),
  next: height().nullable().describe("the height after to; null when to is the request's to (the committed height without one)"),
  blocks: z.array(RangeBlock),
});
export type BlocksResponse = z.output<typeof BlocksResponse>;
