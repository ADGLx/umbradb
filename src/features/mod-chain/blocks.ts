/**
 * What `getBlocks` answers (`./routes.ts`): a range of blocks, each with its header and transactions as `getBlock`
 * gives them and the parts the request names, all read at the request's committed height. That height and its block
 * hash are in the answer's `X-Umbra-Height` and `X-Umbra-Hash` headers, not in the body.
 *
 * - **The span** runs from `from` to the smallest of `to`, the committed height and `from + range.heights − 1`, `range`
 *   being the core's bounds in the route's context. Without `to` it covers `DEFAULT_LIST_LIMIT` heights at most. Then it
 *   is cut where a part's core module was not active (`./parts.ts`).
 * - **The reads**: one statement per table for the whole span, by height on each table's primary key or on an index
 *   the module declares (`./sql.ts`). They are all made before the first state's bytes are asked for: with `contracts`
 *   the answer is put together once the request's read ended (`afterRead`), so that a request that waits for its states
 *   holds no database session.
 * - **The parts**: `contracts` (each block's contract actions and its contracts' states, see below), `zswap` (each
 *   block's zswap inputs and outputs), `zswap-root` (the commitment tree's root and size after the block, from its last
 *   row at or below it) and `unshielded` (the outputs created and spent, owners as Bech32m addresses of the instance's
 *   network). For `skip=empty`, `zswap-root` has nothing at a block where the tree has no row of its own.
 * - **`contracts`**: `actions` are the chain's contract events of the block, each with the regular transaction at its
 *   height and phase, whose stored hash must be the event's; `states` are, by contract address, the state after the
 *   block of each contract `core_contract_states` has a row for at the block (`txIndex` null), or, where
 *   `core-contract-tx-states` provided its item at the block by the configuration history, the state after each
 *   transaction that touched it, in transaction order (`perTransaction` true). A contract with an end-of-block row and
 *   no row of its own there (only actions that did not apply named it) gets its end-of-block state. Where that module
 *   was not active the block gets the end-of-block states: it does not cut the span. With `contract`, both lists hold
 *   only those contracts. A state's bytes are asked for only for a block given, one after the other; a ledger 8 state's
 *   are not (`refused` `ledger-v8`), and one past the state reader's bound is given without them (`too-large`).
 * - **The byte bound**: the blocks are written in height order, and the answer stops after the block with which its
 *   UTF-8 length reaches `range.bytes`: the whole answer as the output schema writes it, ending at that block (its
 *   `from`, `to`, `next`, the blocks and the commas between them). So an answer passes `range.bytes`
 *   by at most its last block, and it holds at least one block. A block is given with every state the bound allows or
 *   not at all: where the answer up to a state about to be written has reached `range.bytes`, a block after the
 *   answer's first is left out and the answer ends at the block given before it, so `next` leads to it. Only the
 *   answer's first block, which must be given, has that state and its later ones without bytes (`refused`
 *   `answer-full`): a block whose states pass `range.bytes` by themselves.
 * - **`skip=empty`** leaves out each block with no transaction and nothing in the requested parts, except the span's
 *   last block; the byte bound counts only the blocks given.
 * - **`to`** is the last height given, and **`next`** the height after it, or null when `to` is the request's `to`
 *   (the committed height without one).
 * - **Refusals**: `invalid-request` for a malformed `include` or `contract`, a repeated part, `contract` without
 *   `contracts` and `from` above `to`; `height-ahead` for `from` above the committed height; `before-start` for `from`
 *   below the module's own first height, where a block may not have been parsed; and each part's own (`./parts.ts`).
 */

import { parentHashAt } from "../../backbone/core-block-commit/sql.js";
import type { ContractStateRef } from "../../backbone/core-contract-states/read.js";
import { CONTRACT_TX_STATES_ITEM } from "../../backbone/core-contract-tx-states/core-contract-tx-states.js";
import type { LedgerName } from "../../ledger/types.js";
import { type AfterRead, afterRead, DEFAULT_LIST_LIMIT, invalidRequest, type RouteContext, RouteError } from "../../modules/route.js";
import { blockTimeText, type ChainRouteOptions, hex0x, identifierLookup } from "./handlers.js";
import { encodeUnshieldedAddress } from "../../helpers/bech32m.js";
import { activeHeights, coveredEnd, PART_NEEDS, type PartNeed, unservedPart } from "./parts.js";
import {
  BLOCK_PARTS,
  type BlockPart,
  type BlocksRequest,
  type BlocksResponse,
  type ContractAction,
  type ContractStateEntry,
  type ContractsPart,
  MAX_CONTRACT_FILTER,
  type RangeBlock,
  type SegmentResult,
  type UnshieldedPart,
  type ZswapPart,
  type ZswapRootPart,
} from "./schemas.js";
import {
  type BlockRow,
  blocksIn,
  contractActionsIn,
  contractStatesIn,
  type ContractTxStateRow,
  contractTxStatesIn,
  identifiersIn,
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

/** A state a block's `contracts` part gives: the contract, the transaction it is after (null: the block), where it is. */
interface StateToGive {
  readonly address: string;
  readonly txIndex: number | null;
  readonly ref: ContractStateRef;
}

/** A block's `contracts` part before its states' bytes are loaded. */
interface ContractsPlan {
  readonly perTransaction: boolean;
  readonly actions: ContractAction[];
  readonly states: StateToGive[];
}

/** The part `contracts` for the span (see the module comment): what each block holds, before any state is loaded. */
interface ContractsSpan {
  empty(height: bigint): boolean;
  plan(height: bigint): ContractsPlan;
}

/**
 * The part `contracts` for the span from `from` to `end`, of `addresses` only when given: one statement for each of its
 * tables, whatever the number of contracts. The states after each transaction are read only where a part of the
 * process provides their item, and given at the heights the configuration history says it was provided.
 */
async function contractsSpan(
  options: ChainRouteOptions,
  read: RouteContext["read"],
  from: bigint,
  end: bigint,
  addresses: readonly Uint8Array[] | undefined,
): Promise<ContractsSpan> {
  const actions = byHeight(await contractActionsIn(read, from, end, addresses));
  const states = byHeight(await contractStatesIn(read, from, end, addresses));
  const recorded = options.provided(CONTRACT_TX_STATES_ITEM) ? await activeHeights(read, CONTRACT_TX_STATES_ITEM) : () => false;
  let anyRecorded = false;
  for (let height = from; height <= end && !anyRecorded; height++) anyRecorded = recorded(height);
  const steps = anyRecorded ? byHeight(await contractTxStatesIn(read, from, end, addresses)) : new Map<bigint, ContractTxStateRow[]>();
  return {
    empty: (height) => !actions.has(height) && !states.has(height),
    plan(height) {
      const given = (actions.get(height) ?? []).map((row): ContractAction => {
        if (row.txIndex === null || row.storedHash === null || !Buffer.from(row.storedHash).equals(Buffer.from(row.txHash))) {
          throw new Error(`mod-chain: the contract action at height ${height}, event ${row.eventIndex}, names no stored regular transaction with its hash`);
        }
        return { txIndex: row.txIndex, eventIndex: row.eventIndex, kind: row.kind, address: hex0x(row.address) };
      });
      const ends: StateToGive[] = (states.get(height) ?? []).map((row) => {
        if (row.ledger === null) throw new Error(`mod-chain: block ${height} has no runtimes row at or below it in core_block_commit.runtimes`);
        return { address: hex0x(row.address), txIndex: null, ref: { height, ledger: row.ledger as LedgerName, key: row.stateKey } };
      });
      if (!recorded(height)) return { perTransaction: false, actions: given, states: ends };
      // Each contract's rows after its transactions, in transaction order, replace its end-of-block entry, which stays
      // where it has none; they are at the same height, so of the same ledger.
      const byContract = new Map<string, ContractTxStateRow[]>();
      for (const row of steps.get(height) ?? []) {
        const address = hex0x(row.address);
        byContract.set(address, [...(byContract.get(address) ?? []), row]);
      }
      const out: StateToGive[] = [];
      for (const entry of ends) {
        const rows = byContract.get(entry.address);
        byContract.delete(entry.address);
        if (rows === undefined) out.push(entry);
        else for (const row of rows) out.push({ address: entry.address, txIndex: row.txIndex, ref: { ...entry.ref, key: row.stateKey } });
      }
      const orphan = byContract.keys().next();
      if (!orphan.done) throw new Error(`mod-chain: contract ${orphan.value} has a state after a transaction at height ${height} and no state after the block`);
      return { perTransaction: true, actions: given, states: out };
    },
  };
}

/**
 * The entry of `state`: its bytes from `bytesOf`, or none with the reason: a ledger 8 state, which is not loaded;
 * `full`, the answer having reached its byte bound; a state refused as over the reader's bound (a `RangeError`).
 */
async function stateEntry(bytesOf: (ref: ContractStateRef) => Promise<Uint8Array>, state: StateToGive, full: boolean): Promise<ContractStateEntry> {
  const entry = { address: state.address, txIndex: state.txIndex, ledger: state.ref.ledger };
  if (state.ref.ledger === "v8") return { ...entry, state: null, refused: "ledger-v8" };
  if (full) return { ...entry, state: null, refused: "answer-full" };
  try {
    return { ...entry, state: hex0x(await bytesOf(state.ref)) };
  } catch (error) {
    if (error instanceof RangeError) return { ...entry, state: null, refused: "too-large" };
    throw error;
  }
}

/** The number of digits of a whole number from 0 up. */
function digitsOf(value: number | bigint): number {
  if (typeof value === "bigint" && value > Number.MAX_SAFE_INTEGER) return value.toString().length;
  const number = Number(value);
  let digits = 1;
  for (let limit = 10; number >= limit; limit *= 10) digits++;
  return digits;
}

/**
 * The UTF-8 length of `value`, an answer or a piece of one, as the output schema writes it in JSON with no whitespace,
 * counted from the value without writing it. It holds for what `./schemas.ts` takes here and for nothing wider:
 * - every number is a whole one from 0 up, and every `bigint` is written as its digits in a string (`uintText`);
 * - every string is ASCII with no character JSON escapes: hex, a name of an enum, a ledger version, a time, a Bech32m
 *   address;
 * - an object has the schema's fields and no other (`strictObject`), one that is undefined being left out.
 */
export function writtenLength(value: unknown): number {
  switch (typeof value) {
    case "string":
      return value.length + 2;
    case "bigint":
      return digitsOf(value) + 2;
    case "number":
      return digitsOf(value);
    case "boolean":
      return value ? 4 : 5;
  }
  if (value === null) return 4;
  // Each entry with the comma or the closing bracket after it, and the opening one; an empty list or object is two.
  let length = 1;
  if (Array.isArray(value)) {
    for (const entry of value) length += writtenLength(entry) + 1;
  } else {
    const fields = value as Record<string, unknown>;
    // `"name":` and the field.
    for (const name in fields) if (fields[name] !== undefined) length += name.length + 3 + writtenLength(fields[name]) + 1;
  }
  return Math.max(length, 2);
}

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
export async function selectBlocks(options: ChainRouteOptions, input: BlocksRequest, context: RouteContext): Promise<BlocksResponse | AfterRead<BlocksResponse>> {
  const parts = partsOf(input.include);
  const filter = contractsOf(input.contract);
  if (filter !== undefined && !parts.includes("contracts")) throw invalidRequest("contract: given without include=contracts");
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
  const heights = input.to === undefined ? Math.min(DEFAULT_LIST_LIMIT, range.heights) : range.heights;
  let end = from + BigInt(heights) - 1n;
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
  const identifiers = await identifierLookup(options, read, () => identifiersIn(read, from, end));
  const contracts = parts.includes("contracts")
    ? await contractsSpan(options, read, from, end, filter?.map((address) => Uint8Array.from(Buffer.from(address.slice(2), "hex"))))
    : undefined;
  const zswap = parts.includes("zswap") ? await zswapSpan(read, from, end) : undefined;
  const zswapRoot = parts.includes("zswap-root") ? await zswapRootSpan(read, from, end) : undefined;
  let unshielded: PartSpan<UnshieldedPart> | undefined;
  if (parts.includes("unshielded")) {
    if (options.addressPrefix === null) throw new Error("mod-chain: unshielded-outputs is provided, and the network names no address prefix");
    unshielded = await unshieldedSpan(read, from, end, options.addressPrefix);
  }

  /** The answer that ends at block `to`, its blocks left out: `[]` holds them, with a comma between two. */
  const answerEndingAt = (to: bigint, blocks: RangeBlock[]): BlocksResponse => ({
    from,
    to,
    next: to === asked ? null : to + 1n,
    blocks,
  });
  /** The answer put together from the rows above: it reads nothing but the contract states' bytes, one after the other. */
  const answer = async (signal?: AbortSignal): Promise<BlocksResponse> => {
    const given: RangeBlock[] = [];
    let blockBytes = 0;
    let parentHash = parentOfFirst;
    for (const block of blocks) {
      const parent = parentHash;
      parentHash = block.hash;
      const rows: readonly TransactionRow[] = transactions.get(block.height) ?? [];
      const empty = rows.length === 0 && [contracts, zswap, unshielded, zswapRoot].every((part) => part === undefined || part.empty(block.height));
      if (input.skip === "empty" && empty && block.height !== end) continue;
      const results = new Map<number, SegmentResult[]>();
      for (const row of segments?.get(block.height) ?? []) {
        let list = results.get(row.txIndex);
        if (list === undefined) results.set(row.txIndex, (list = []));
        list.push({ segment: row.segment, success: row.success });
      }
      const plan = contracts?.plan(block.height);
      const part: ContractsPart | undefined = plan === undefined ? undefined : { perTransaction: plan.perTransaction, actions: plan.actions, states: [] };
      const written: RangeBlock = {
        height: block.height,
        hash: hex0x(block.hash),
        parentHash: hex0x(parent),
        blockTime: blockTimeText(block.blockTimeMs),
        protocolVersion: protocolVersionOf(block),
        transactions: rows.map((row) => ({
          hash: hex0x(row.txHash),
          txIndex: row.txIndex,
          kind: row.kind,
          size: row.size,
          outcome: row.outcome,
          segments: segments === undefined ? null : (results.get(row.txIndex) ?? []),
          identifiers: identifiers(row.height, row.txIndex),
        })),
        ...(part === undefined ? {} : { contracts: part }),
        ...(zswap === undefined ? {} : { zswap: zswap.at(block.height) }),
        ...(unshielded === undefined ? {} : { unshielded: unshielded.at(block.height) }),
        ...(zswapRoot === undefined ? {} : { zswapRoot: zswapRoot.at(block.height) }),
      };
      // The answer that would end at this block, up to here: its envelope, the blocks before it with their commas, and
      // this block with no state yet.
      const before = writtenLength(answerEndingAt(block.height, [])) + blockBytes + given.length;
      let length = writtenLength(written);
      let whole = true;
      if (plan !== undefined && part !== undefined) {
        for (const state of plan.states) {
          const entry = await stateEntry((ref) => options.rebuildState(ref, signal), state, before + length >= range.bytes);
          // A block after the answer's first is not given with a state the byte bound left out: the answer ends before it.
          if (entry.refused === "answer-full" && given.length > 0) {
            whole = false;
            break;
          }
          length += writtenLength(entry) + (part.states.length > 0 ? 1 : 0);
          part.states.push(entry);
        }
      }
      if (!whole) break;
      given.push(written);
      blockBytes += length;
      if (before + length >= range.bytes) break;
    }

    return answerEndingAt((given.at(-1) as RangeBlock).height, given);
  };
  // The states may have to wait for others to be rebuilt: after the read, so that the request holds no session then.
  return contracts === undefined ? answer() : afterRead(answer);
}
