/**
 * What `getBlocks` answers (`./routes.ts`): a range of blocks, each with its header and transactions as `getBlock`
 * gives them and the parts the request names, all read at the request's committed height.
 *
 * - **The span** runs from `from` to the smallest of `to` (the committed height without it), the committed height and
 *   `from + range.heights − 1`, `range` being the core's bounds in the route's context; then it is cut where a part's
 *   core module was not active (`./parts.ts`).
 * - **The reads**: one statement per table for the whole span, by height on each table's primary key or on an index
 *   the module declares (`./sql.ts`).
 * - **The parts**: `zswap` (each block's zswap inputs and outputs), `zswap-root` (the commitment tree's root and size
 *   after the block, from its last row at or below it) and `unshielded` (the outputs created and spent, owners as
 *   Bech32m addresses of the instance's network). For `skip=empty`, `zswap-root` has nothing at a block where the tree
 *   has no row of its own.
 * - **The byte bound**: the blocks are written in height order, and the answer stops after the block with which its
 *   UTF-8 length reaches `range.bytes`: the whole answer as the output schema writes it, ending at that block (its
 *   `height`, `hash`, `from`, `to`, `next`, the blocks and the commas between them). So an answer passes `range.bytes`
 *   by at most its last block, and it holds at least one block.
 * - **`skip=empty`** leaves out each block with no transaction and nothing in the requested parts, except the span's
 *   last block; the byte bound counts only the blocks given.
 * - **`to`** is the last height given, and **`next`** the height after it, or null when `to` is the request's `to`
 *   (the committed height without one).
 * - **Refusals**: `invalid-request` for a malformed `include` or `contract`, a repeated part, `contract` without
 *   `contracts` and `from` above `to`; `height-ahead` for `from` above the committed height; `before-start` for `from`
 *   below the module's own first height, where a block may not have been parsed; and each part's own (`./parts.ts`).
 */

import { z } from "zod";
import { parentHashAt } from "../../backbone/core-block-commit/sql.js";
import { invalidRequest, type RouteContext, RouteError } from "../../modules/route.js";
import { blockTimeText, type ChainRouteOptions, hex0x } from "./handlers.js";
import { encodeUnshieldedAddress } from "../../helpers/bech32m.js";
import { coveredEnd, PART_NEEDS, type PartNeed, unservedPart } from "./parts.js";
import {
  BLOCK_PARTS,
  type BlockPart,
  type BlocksRequest,
  BlocksResponse,
  MAX_CONTRACT_FILTER,
  RangeBlock,
  type SegmentResult,
  type UnshieldedPart,
  type ZswapPart,
  type ZswapRootPart,
} from "./schemas.js";
import {
  type BlockRow,
  blocksIn,
  segmentsIn,
  type TransactionRow,
  transactionsIn,
  type UnshieldedRow,
  unshieldedIn,
  zswapInputsIn,
  zswapOutputsIn,
  zswapTreeIn,
} from "./sql.js";

const ADDRESS = /^0x[0-9a-f]{64}$/;

/** The parts `include` names, in the order given; refuses an unknown, repeated or empty one. */
export function partsOf(include: string | undefined): BlockPart[] {
  if (include === undefined) return [];
  const parts: BlockPart[] = [];
  for (const name of include.split(",")) {
    if (!(BLOCK_PARTS as readonly string[]).includes(name)) {
      throw invalidRequest(`include: a comma-separated list of ${BLOCK_PARTS.join(", ")}`);
    }
    if (parts.includes(name as BlockPart)) throw invalidRequest("include: names a part twice");
    parts.push(name as BlockPart);
  }
  return parts;
}

/** The addresses `contract` names; refuses a malformed one, none and more than the limit. */
export function contractsOf(contract: string | undefined): string[] | undefined {
  if (contract === undefined) return undefined;
  const addresses = contract.split(",");
  if (addresses.length > MAX_CONTRACT_FILTER) throw invalidRequest(`contract: at most ${MAX_CONTRACT_FILTER} addresses`);
  if (!addresses.every((address) => ADDRESS.test(address))) {
    throw invalidRequest("contract: comma-separated addresses, each 0x and 64 lowercase hex digits");
  }
  return addresses;
}

/** A part read for a span: its value at each height of the span, and whether a height has nothing in it. */
interface PartSpan<T> {
  at(height: bigint): T;
  empty(height: bigint): boolean;
}

const contractOf = (address: Uint8Array | null): string | null => (address === null ? null : hex0x(address));

/** The part `zswap` for the span: each block's inputs and outputs, by transaction then event. */
async function zswapSpan(read: RouteContext["read"], from: bigint, end: bigint): Promise<PartSpan<ZswapPart>> {
  const inputs = byHeight(await zswapInputsIn(read, from, end));
  const outputs = byHeight(await zswapOutputsIn(read, from, end));
  return {
    at: (height) => ({
      inputs: (inputs.get(height) ?? []).map((row) => ({
        txIndex: row.txIndex,
        eventIndex: row.eventIndex,
        logicalSegment: row.logicalSegment,
        physicalSegment: row.physicalSegment,
        nullifier: hex0x(row.nullifier),
        contract: contractOf(row.contract),
      })),
      outputs: (outputs.get(height) ?? []).map((row) => ({
        txIndex: row.txIndex,
        eventIndex: row.eventIndex,
        logicalSegment: row.logicalSegment,
        physicalSegment: row.physicalSegment,
        commitment: hex0x(row.commitment),
        treeIndex: row.treeIndex,
        contract: contractOf(row.contract),
      })),
    }),
    empty: (height) => !inputs.has(height) && !outputs.has(height),
  };
}

/**
 * The part `zswap-root` for the span: each block's tree, from the last row at or below it. A height has nothing in it
 * where the tree has no row of its own, the tree being the same as after the block before.
 */
async function zswapRootSpan(read: RouteContext["read"], from: bigint, end: bigint): Promise<PartSpan<ZswapRootPart>> {
  const rows = await zswapTreeIn(read, from, end);
  const own = new Set(rows.map((row) => row.height));
  return {
    at: (height) => {
      // The last row at or below the height: rows are by height, so a binary search.
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if ((rows[middle] as (typeof rows)[number]).height <= height) low = middle + 1;
        else high = middle;
      }
      const row = rows[low - 1];
      if (row === undefined) throw new Error(`mod-chain: core_ledger_state.zswap_tree holds no row at or below ${height}`);
      return { root: hex0x(row.root), firstFree: row.firstFree };
    },
    empty: (height) => !own.has(height),
  };
}

/** The part `unshielded` for the span: each block's outputs created and spent, owners written with `prefix`. */
async function unshieldedSpan(read: RouteContext["read"], from: bigint, end: bigint, prefix: string): Promise<PartSpan<UnshieldedPart>> {
  const rows = byHeight(await unshieldedIn(read, from, end));
  const output = (row: UnshieldedRow) => ({
    txIndex: row.txIndex,
    intentHash: hex0x(row.intentHash),
    outputNo: row.outputNo,
    owner: encodeUnshieldedAddress(prefix, row.owner),
    tokenType: hex0x(row.tokenType),
    value: row.value,
  });
  return {
    at: (height) => {
      const block = rows.get(height) ?? [];
      return {
        created: block.filter((row) => row.side === "created").map(output),
        spent: block.filter((row) => row.side === "spent").map((row) => ({ ...output(row), createdHeight: row.createdHeight, createdTxIndex: row.createdTxIndex })),
      };
    },
    empty: (height) => !rows.has(height),
  };
}

/** The UTF-8 length of `value` as `schema` writes it, in JSON with no whitespace. */
const writtenLength = (schema: z.ZodType, value: unknown): number => Buffer.byteLength(JSON.stringify(z.encode(schema, value as never)), "utf8");

/** `rows` grouped by height. */
function byHeight<T extends { readonly height: bigint }>(rows: readonly T[]): Map<bigint, T[]> {
  const out = new Map<bigint, T[]>();
  for (const row of rows) {
    let list = out.get(row.height);
    if (list === undefined) out.set(row.height, (list = []));
    list.push(row);
  }
  return out;
}

/** A stored block's protocol version; a block with no runtime row at or below it is one this build never wrote. */
function protocolVersionOf(block: BlockRow): number {
  if (block.specVersion === null) throw new Error(`mod-chain: block ${block.height} has no runtimes row at or below it in core_block_commit.runtimes`);
  return block.specVersion;
}

/** The handler of `getBlocks` (see the module comment). */
export async function selectBlocks(options: ChainRouteOptions, input: BlocksRequest, context: RouteContext): Promise<BlocksResponse> {
  const parts = partsOf(input.include);
  const contracts = contractsOf(input.contract);
  if (contracts !== undefined && !parts.includes("contracts")) throw invalidRequest("contract: given without include=contracts");
  const { from } = input;
  if (input.to !== undefined && from > input.to) throw invalidRequest("from: above to");
  const { read, height: committed, range } = context;
  if (from > committed) throw new RouteError("out-of-range", "height-ahead", "from: above the committed height");
  if (from < options.firstHeight) {
    throw new RouteError("out-of-range", "before-start", `from: below ${options.firstHeight}, the first height of mod-chain's entry`);
  }
  for (const part of parts) {
    const refusal = unservedPart(part);
    if (refusal !== null) throw refusal;
  }

  const asked = input.to ?? committed;
  let end = from + BigInt(range.heights) - 1n;
  if (asked < end) end = asked;
  if (committed < end) end = committed;
  const needs = parts.flatMap((part): PartNeed[] => {
    const need = PART_NEEDS[part];
    return need === undefined ? [] : [{ part, ...need }];
  });
  if (needs.length > 0) end = await coveredEnd(read, needs, options.provided, from, end, committed);

  const blocks = await blocksIn(read, from, end);
  if (blocks.length !== Number(end - from + 1n)) throw new Error(`mod-chain: core_block_commit.blocks holds ${blocks.length} rows from ${from} to ${end}, not one a height`);
  const parentOfFirst = await parentHashAt(read, from);
  if (parentOfFirst === null) throw new Error(`mod-chain: block ${from} has no parent hash stored`);
  const transactions = byHeight(await transactionsIn(read, from, end));
  const segments = options.segments ? byHeight(await segmentsIn(read, from, end)) : undefined;
  const zswap = parts.includes("zswap") ? await zswapSpan(read, from, end) : undefined;
  const zswapRoot = parts.includes("zswap-root") ? await zswapRootSpan(read, from, end) : undefined;
  let unshielded: PartSpan<UnshieldedPart> | undefined;
  if (parts.includes("unshielded")) {
    if (options.addressPrefix === null) throw new Error("mod-chain: unshielded-outputs is provided, and the network names no address prefix");
    unshielded = await unshieldedSpan(read, from, end, options.addressPrefix);
  }

  /** The answer that ends at block `to`, its blocks left out: `[]` holds them, with a comma between two. */
  const answerEndingAt = (to: bigint, blocks: RangeBlock[]): BlocksResponse => ({
    height: committed,
    hash: context.hash,
    from,
    to,
    next: to === asked ? null : to + 1n,
    blocks,
  });
  const given: RangeBlock[] = [];
  let blockBytes = 0;
  let parentHash = parentOfFirst;
  for (const block of blocks) {
    const rows: readonly TransactionRow[] = transactions.get(block.height) ?? [];
    const results = new Map<number, SegmentResult[]>();
    for (const row of segments?.get(block.height) ?? []) {
      let list = results.get(row.txIndex);
      if (list === undefined) results.set(row.txIndex, (list = []));
      list.push({ segment: row.segment, success: row.success });
    }
    const written: RangeBlock = {
      height: block.height,
      hash: hex0x(block.hash),
      parentHash: hex0x(parentHash),
      blockTime: blockTimeText(block.blockTimeMs),
      protocolVersion: protocolVersionOf(block),
      transactions: rows.map((row) => ({
        hash: hex0x(row.txHash),
        txIndex: row.txIndex,
        kind: row.kind,
        size: row.size,
        outcome: row.outcome,
        segments: segments === undefined ? null : (results.get(row.txIndex) ?? []),
      })),
      ...(zswap === undefined ? {} : { zswap: zswap.at(block.height) }),
      ...(unshielded === undefined ? {} : { unshielded: unshielded.at(block.height) }),
      ...(zswapRoot === undefined ? {} : { zswapRoot: zswapRoot.at(block.height) }),
    };
    parentHash = block.hash;
    const empty = rows.length === 0 && [zswap, unshielded, zswapRoot].every((part) => part === undefined || part.empty(block.height));
    if (input.skip === "empty" && empty && block.height !== end) continue;
    given.push(written);
    blockBytes += writtenLength(RangeBlock, written);
    const answerBytes = writtenLength(BlocksResponse, answerEndingAt(block.height, [])) + blockBytes + (given.length - 1);
    if (answerBytes >= range.bytes) break;
  }

  return answerEndingAt((given.at(-1) as RangeBlock).height, given);
}
