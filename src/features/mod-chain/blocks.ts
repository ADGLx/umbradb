/**
 * What `getBlocks` answers (`./routes.ts`): a range of blocks, each with its header and transactions as `getBlock`
 * gives them and the parts the request names, all read at the request's committed height.
 *
 * - **The span** runs from `from` to the smallest of `to` (the committed height without it), the committed height and
 *   `from + range.heights − 1`, `range` being the core's bounds in the route's context; then it is cut where a part's
 *   core module was not active (`./parts.ts`).
 * - **The reads**: one statement per table for the whole span, on each table's primary key (`./sql.ts`).
 * - **The byte bound**: the blocks are written in height order, and the answer stops after the block with which the
 *   UTF-8 length of the blocks written so far, as the output schema writes them, reaches `range.bytes`. It holds at
 *   least one block.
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
import { coveredEnd, type PartNeed, unservedPart } from "./parts.js";
import { BLOCK_PARTS, type BlockPart, type BlocksRequest, type BlocksResponse, MAX_CONTRACT_FILTER, RangeBlock, type SegmentResult } from "./schemas.js";
import { type BlockRow, blocksIn, segmentsIn, type TransactionRow, transactionsIn } from "./sql.js";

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

/** What each part this build reads needs, by part. */
const NEEDS: Partial<Record<BlockPart, Omit<PartNeed, "part">>> = {};

/** The UTF-8 length of `block` as the output schema writes it. */
const writtenLength = (block: RangeBlock): number => Buffer.byteLength(JSON.stringify(z.encode(RangeBlock, block)), "utf8");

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
    const need = NEEDS[part];
    return need === undefined ? [] : [{ part, ...need }];
  });
  if (needs.length > 0) end = await coveredEnd(read, needs, options.provided, from, end, committed);

  const blocks = await blocksIn(read, from, end);
  if (blocks.length !== Number(end - from + 1n)) throw new Error(`mod-chain: core_block_commit.blocks holds ${blocks.length} rows from ${from} to ${end}, not one a height`);
  const parentOfFirst = await parentHashAt(read, from);
  if (parentOfFirst === null) throw new Error(`mod-chain: block ${from} has no parent hash stored`);
  const transactions = byHeight(await transactionsIn(read, from, end));
  const segments = options.segments ? byHeight(await segmentsIn(read, from, end)) : undefined;

  const given: RangeBlock[] = [];
  let bytes = 0;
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
    };
    parentHash = block.hash;
    const empty = rows.length === 0;
    if (input.skip === "empty" && empty && block.height !== end) continue;
    given.push(written);
    bytes += writtenLength(written);
    if (bytes >= range.bytes) break;
  }

  const to = (given.at(-1) as RangeBlock).height;
  return { height: committed, hash: context.hash, from, to, next: to === asked ? null : to + 1n, blocks: given };
}
