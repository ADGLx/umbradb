/**
 * What `mod-chain`'s `getTransaction`, `getBlock` and `getHead` answer (`./routes.ts`; `getBlocks`' is `./blocks.ts`),
 * each read at the request's committed height and showing nothing above it. The core gives that height and its block
 * hash in the answer's `X-Umbra-Height` and `X-Umbra-Hash` headers; only `getHead`, whose answer they are, gives them
 * in the body.
 *
 * - **A transaction by hash** is every stored transaction with that hash, by height then index: a hash may name two
 *   (Preprod holds one 86-byte transaction at heights 232,486 and 232,495), and none is an empty list.
 * - **A transaction by identifier** is every stored transaction with that identifier, by height then index, through
 *   `core-tx-identifiers`' table: a transaction merged with another keeps its identifiers but not its hash. Where no
 *   part provides `tx-identifiers` the lookup is refused, and below that module's start nothing is found. Each
 *   transaction answered gives its identifiers, null at a height the module did not run at.
 * - **A block** by height or by hash: its header (the parent hash is the hash at the height below, block S's the one
 *   `core_chain.identity` holds) and its transactions by index, each with its identifiers as `getTransaction` gives them.
 * - **The head** is the read's committed block: its height, hash, time and protocol version.
 *
 * **Segments** are listed where a part provides `segment-results` (`core-ledger-state`), and null otherwise
 * ({@link ChainRouteOptions.segments}).
 *
 * **Below the module's first height** a block may not have been parsed, if `core-block-parsed` started above it, and
 * the module cannot tell an unparsed block from an empty one there: a block below it with no transaction row is
 * answered with `transactions: null` ({@link ChainRouteOptions.firstHeight}).
 */

import { parentHashAt } from "../../backbone/core-block-commit/sql.js";
import type { ContractStateRef } from "../../backbone/core-contract-states/read.js";
import { CORE_TX_IDENTIFIERS_ID, TX_IDENTIFIERS_ITEM } from "../../backbone/core-tx-identifiers/core-tx-identifiers.js";
import { invalidRequest, type RouteContext, RouteError } from "../../modules/route.js";
import type { BlockRecord, BlockRequest, BlockResponse, BlockTransaction, HeadResponse, SegmentResult, TransactionRequest, TransactionResponse } from "./schemas.js";
import { activeHeights } from "./parts.js";
import {
  type BlockRow,
  blockAt,
  blockByHash,
  type IdentifierRow,
  identifiersIn,
  identifiersOf,
  type SegmentRow,
  segmentsAt,
  segmentsOf,
  transactionsAt,
  transactionsByHash,
  transactionsByIdentifier,
} from "./sql.js";

/** What the routes are made for, from the module's process context. */
export interface ChainRouteOptions {
  /** Whether a part provides `segment-results`: segments are listed, else null. */
  readonly segments: boolean;
  /**
   * The first height of the module's own entry: below it a block with no transaction row has `transactions: null`, and
   * `getBlocks` refuses a range that starts below it.
   */
  readonly firstHeight: bigint;
  /** Whether some part of this process provides an item: `getBlocks` serves a part only where its item is provided. */
  readonly provided: (item: string) => boolean;
  /**
   * The prefix of the unshielded addresses `getBlocks` writes (`mn_addr`, `mn_addr_preprod`); null where no part
   * provides `unshielded-outputs` and the network names none.
   */
  readonly addressPrefix: string | null;
  /**
   * The bytes of a contract state of `getBlocks`' part `contracts`, asked for once the request's read ended; `signal`
   * aborts when nobody waits for them any more. A state over the reader's bound is refused with a `RangeError`.
   */
  readonly rebuildState: (ref: ContractStateRef, signal?: AbortSignal) => Promise<Uint8Array>;
}

/** Bytes as a route writes them: `0x` and lowercase hex. */
export const hex0x = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** A route's `0x` hex, which its schema checked, as bytes. */
const bytesOf = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text.slice(2), "hex"));

/** A block's time as an answer writes it: RFC 3339 in UTC, with milliseconds when it has any. */
export function blockTimeText(ms: bigint): string {
  const text = new Date(Number(ms)).toISOString();
  return text.endsWith(".000Z") ? `${text.slice(0, -5)}Z` : text;
}

/** A stored block's protocol version; a block with no runtime row at or below it is one this build never wrote. */
function protocolVersionOf(block: Pick<BlockRow, "height" | "specVersion">): number {
  if (block.specVersion === null) throw new Error(`mod-chain: block ${block.height} has no runtimes row at or below it in core_block_commit.runtimes`);
  return block.specVersion;
}

/** `rows` grouped by transaction, `<height>:<index>` → its segments in order. */
function segmentsByTransaction(rows: readonly SegmentRow[]): Map<string, SegmentResult[]> {
  const out = new Map<string, SegmentResult[]>();
  for (const row of rows) {
    const key = `${row.height}:${row.txIndex}`;
    let list = out.get(key);
    if (list === undefined) out.set(key, (list = []));
    list.push({ segment: row.segment, success: row.success });
  }
  return out;
}

/** The refusal of an identifier lookup on an instance that stores no identifiers. */
const noIdentifiers = (): RouteError =>
  new RouteError("failed-precondition", "identifiers-unavailable", `identifier: needs the core module ${CORE_TX_IDENTIFIERS_ID}, which this instance does not run`);

/**
 * The handler of `getTransaction`: every stored transaction with the hash or the identifier, exactly one of them, at
 * or below the read's height. An identifier is refused `identifiers-unavailable` where no part provides
 * `tx-identifiers`.
 */
export async function selectTransaction(options: ChainRouteOptions, input: TransactionRequest, { read, height }: RouteContext): Promise<TransactionResponse> {
  if ((input.hash === undefined) === (input.identifier === undefined)) throw invalidRequest("give exactly one of hash and identifier");
  const withIdentifiers = options.provided(TX_IDENTIFIERS_ITEM);
  if (input.identifier !== undefined && !withIdentifiers) throw noIdentifiers();
  const rows =
    input.hash !== undefined
      ? await transactionsByHash(read, bytesOf(input.hash), height)
      : await transactionsByIdentifier(read, bytesOf(input.identifier as string), height);
  const segments = options.segments && rows.length > 0 ? segmentsByTransaction(await segmentsOf(read, rows)) : undefined;
  const identifiers = await identifierLookup(options, read, rows.length > 0 ? () => identifiersOf(read, rows) : undefined);
  return {
    transactions: rows.map((row) => {
      const key = `${row.height}:${row.txIndex}`;
      return {
        hash: hex0x(row.txHash),
        height: row.height,
        txIndex: row.txIndex,
        blockHash: hex0x(row.blockHash),
        blockTime: blockTimeText(row.blockTimeMs),
        protocolVersion: protocolVersionOf({ height: row.height, specVersion: row.specVersion }),
        kind: row.kind,
        size: row.size,
        outcome: row.outcome,
        segments: segments === undefined ? null : (segments.get(key) ?? []),
        identifiers: identifiers(row.height, row.txIndex),
      };
    }),
  };
}

/** A transaction's `identifiers` by its height and index. */
export type IdentifierLookup = (height: bigint, txIndex: number) => string[] | null;

/**
 * The `identifiers` of the transactions `load` reads the rows of: null at a height `core-tx-identifiers` did not run at
 * (none stored there is not none at all), and everywhere when no part provides `tx-identifiers` or there is no `load`.
 */
export async function identifierLookup(
  options: Pick<ChainRouteOptions, "provided">,
  read: RouteContext["read"],
  load: (() => Promise<readonly IdentifierRow[]>) | undefined,
): Promise<IdentifierLookup> {
  if (load === undefined || !options.provided(TX_IDENTIFIERS_ITEM)) return () => null;
  const active = await activeHeights(read, TX_IDENTIFIERS_ITEM);
  const byKey = new Map<string, string[]>();
  for (const row of await load()) {
    const key = `${row.height}:${row.txIndex}`;
    let list = byKey.get(key);
    if (list === undefined) byKey.set(key, (list = []));
    list.push(hex0x(row.identifier));
  }
  return (height, txIndex) => (active(height) ? (byKey.get(`${height}:${txIndex}`) ?? []) : null);
}

/** The whole answer for a stored block: its parent hash, its transactions and their segments. */
async function blockRecord(options: ChainRouteOptions, block: BlockRow, { read }: RouteContext): Promise<BlockRecord> {
  const parentHash = await parentHashAt(read, block.height);
  if (parentHash === null) throw new Error(`mod-chain: block ${block.height} has no parent hash stored`);
  const rows = await transactionsAt(read, block.height);
  let transactions: BlockTransaction[] | null;
  if (rows.length === 0 && block.height < options.firstHeight) {
    transactions = null;
  } else {
    const segments = options.segments && rows.length > 0 ? segmentsByTransaction(await segmentsAt(read, block.height)) : undefined;
    const identifiers = await identifierLookup(options, read, rows.length > 0 ? () => identifiersIn(read, block.height, block.height) : undefined);
    transactions = rows.map((row) => ({
      hash: hex0x(row.txHash),
      txIndex: row.txIndex,
      kind: row.kind,
      size: row.size,
      outcome: row.outcome,
      segments: segments === undefined ? null : (segments.get(`${row.height}:${row.txIndex}`) ?? []),
      identifiers: identifiers(row.height, row.txIndex),
    }));
  }
  return {
    height: block.height,
    hash: hex0x(block.hash),
    parentHash: hex0x(parentHash),
    blockTime: blockTimeText(block.blockTimeMs),
    protocolVersion: protocolVersionOf(block),
    transactions,
  };
}

/** The refusal of a block no stored block is, at the read's height. */
const noBlock = (message: string): RouteError => new RouteError("not-found", "no-block", message);

/**
 * The handler of `getBlock`: the block at `height` or with `hash`, exactly one of them. A height above the read's is
 * refused `height-ahead`; a height below the first stored one, or a hash no stored block has, `no-block`.
 */
export async function selectBlock(options: ChainRouteOptions, input: BlockRequest, context: RouteContext): Promise<BlockResponse> {
  if ((input.height === undefined) === (input.hash === undefined)) throw invalidRequest("give exactly one of height and hash");
  let block: BlockRow | undefined;
  if (input.height !== undefined) {
    if (input.height > context.height) throw new RouteError("out-of-range", "height-ahead", "height: above the committed height");
    block = await blockAt(context.read, input.height, context.height);
    if (block === undefined) throw noBlock("height: below the first stored block");
  } else {
    block = await blockByHash(context.read, bytesOf(input.hash as string), context.height);
    if (block === undefined) throw noBlock("hash: no stored block has it");
  }
  return { block: await blockRecord(options, block, context) };
}

/** The handler of `getHead`: the read's committed block, its hash, time and protocol version. */
export async function selectHead(context: RouteContext): Promise<HeadResponse> {
  const block = await blockAt(context.read, context.height, context.height);
  if (block === undefined) throw new Error(`mod-chain: the committed height ${context.height} has no block row`);
  return { height: context.height, hash: context.hash, blockTime: blockTimeText(block.blockTimeMs), protocolVersion: protocolVersionOf(block) };
}
