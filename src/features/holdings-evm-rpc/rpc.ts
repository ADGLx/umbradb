/**
 * The Ethereum JSON-RPC subset MetaMask needs to show ERC-20 balances on a custom network. Midnight heights are the
 * block numbers; each asset a session holds is a pseudo-contract at its token address, and every other address is an
 * empty account, except Multicall3's (`./multicall.ts`), through which MetaMask reads balances. The network is
 * read-only: methods that would send a transaction are refused. ox encodes and decodes the ABI.
 */

import { AbiFunction, Errors, type Hex } from "ox";
import { answerMulticall, MULTICALL3_ADDRESS, MulticallRevert } from "./multicall.js";
import type { TokenMetadata } from "./tokens.js";

/** A block as `eth_getBlockByNumber` describes it. */
export interface BlockSummary {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly parentHash: Uint8Array;
  /** Seconds since 1970. */
  readonly time: bigint;
}

/** One token, as a request reads it. */
export interface RpcToken {
  /** The session's balance at a committed height. */
  balance(height: bigint): Promise<bigint>;
  readonly metadata: TokenMetadata;
}

/** What one request may read, bound to the request's committed height and its session. */
export interface RpcContext {
  readonly chainId: number;
  readonly clientVersion: string;
  /** The session's EVM address: `balanceOf` answers for it alone, and for nobody while it is null. */
  readonly holder: Uint8Array | null;
  /** The committed height, or null before the first block commits. */
  readonly height: bigint | null;
  /** The token at a 20-byte address, or undefined when no token is there. */
  token(address: Uint8Array): Promise<RpcToken | undefined>;
  block(height: bigint): Promise<BlockSummary | null>;
  earliestHeight(): Promise<bigint | null>;
}

export const RPC_ERRORS = Object.freeze({
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  server: -32000,
  /** geth's code for a reverted call, which MetaMask reads as "the contract has no such function". */
  reverted: 3,
});

type Id = string | number | bigint | null;

export interface RpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: string;
}

export type RpcResponse =
  | { readonly jsonrpc: "2.0"; readonly id: Id; readonly result: unknown }
  | { readonly jsonrpc: "2.0"; readonly id: Id; readonly error: RpcError };

/** A request's error answer, as opposed to a failure, which is thrown on. */
export class RpcRefusal extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: string,
  ) {
    super(message);
  }
}

/** What a token answers: ERC-20's reads. */
const ERC20 = Object.freeze({
  balanceOf: AbiFunction.from("function balanceOf(address owner) view returns (uint256)"),
  decimals: AbiFunction.from("function decimals() view returns (uint8)"),
  symbol: AbiFunction.from("function symbol() view returns (string)"),
  name: AbiFunction.from("function name() view returns (string)"),
});
const SELECTORS = Object.freeze({
  balanceOf: AbiFunction.getSelector(ERC20.balanceOf),
  decimals: AbiFunction.getSelector(ERC20.decimals),
  symbol: AbiFunction.getSelector(ERC20.symbol),
  name: AbiFunction.getSelector(ERC20.name),
});

/** Where to ask for a method this RPC lacks. */
const ISSUES_URL = "https://github.com/midnightntwrk/umbradb/issues";

/** The most requests one batch may hold: each may read the database. */
export const MAX_BATCH = 100;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;

const hex = (bytes: Uint8Array): Hex.Hex => `0x${Buffer.from(bytes).toString("hex")}`;
const quantity = (n: bigint | number): Hex.Hex => `0x${n.toString(16)}`;

const invalidParams = (message: string) => new RpcRefusal(RPC_ERRORS.invalidParams, message);
const reverted = (message: string) => new RpcRefusal(RPC_ERRORS.reverted, `execution reverted: ${message}`, "0x");

function paramsOf(request: Record<string, unknown>): readonly unknown[] {
  const { params } = request;
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw invalidParams("params must be an array");
  return params;
}

function addressParam(value: unknown, what: string): Uint8Array {
  if (typeof value !== "string" || !ADDRESS.test(value)) throw invalidParams(`${what} must be a 20-byte hex address`);
  return Buffer.from(value.slice(2), "hex");
}

/** The height a block tag or number names, or null for one above the committed height. */
async function heightOf(tag: unknown, context: RpcContext): Promise<bigint | null> {
  if (context.height === null) throw new RpcRefusal(RPC_ERRORS.server, "no block has been committed yet");
  if (tag === undefined || tag === "latest" || tag === "safe" || tag === "finalized" || tag === "pending") {
    return context.height;
  }
  if (tag === "earliest") return context.earliestHeight();
  if (typeof tag !== "string" || !QUANTITY.test(tag)) throw invalidParams("the block must be a tag or a hex number");
  const height = BigInt(tag);
  return height > context.height ? null : height;
}

async function getBlock(params: readonly unknown[], context: RpcContext): Promise<unknown> {
  const height = await heightOf(params[0], context);
  const block = height === null ? null : await context.block(height);
  if (block === null) return null;
  return {
    number: quantity(block.height),
    hash: hex(block.hash),
    parentHash: hex(block.parentHash),
    timestamp: quantity(block.time),
    gasLimit: "0x0",
    gasUsed: "0x0",
    transactions: [],
    uncles: [],
  };
}

async function call(params: readonly unknown[], context: RpcContext): Promise<Hex.Hex> {
  const [transaction] = params;
  if (typeof transaction !== "object" || transaction === null) throw invalidParams("the call must be an object");
  const { to, data, input } = transaction as Record<string, unknown>;
  const target = addressParam(to, "to");
  const calldata = data ?? input ?? "0x";
  if (typeof calldata !== "string" || !DATA.test(calldata)) throw invalidParams("data must be hex bytes");
  const height = await heightOf(params[1], context);
  if (height === null) throw new RpcRefusal(RPC_ERRORS.server, "the block is not committed yet");
  return callAt(hex(target), calldata.toLowerCase() as Hex.Hex, height, context, false);
}

/**
 * The return data of a call to `target` (lower-case) at `height`; throws `reverted` for a call that reverts. Multicall3
 * answers at its address, its inner calls answered here too (`nested`).
 */
async function callAt(target: Hex.Hex, calldata: Hex.Hex, height: bigint, context: RpcContext, nested: boolean): Promise<Hex.Hex> {
  if (target === MULTICALL3_ADDRESS) {
    const inner = async (innerTarget: Hex.Hex, innerData: Hex.Hex) => {
      try {
        return { success: true, returnData: await callAt(innerTarget, innerData.toLowerCase() as Hex.Hex, height, context, true) };
      } catch (error) {
        // A reverted inner call is Multicall3's to report; any other refusal (a session's) answers the whole call.
        if (error instanceof RpcRefusal && error.code === RPC_ERRORS.reverted) return { success: false, returnData: "0x" as const };
        throw error;
      }
    };
    try {
      return await answerMulticall(calldata, height, inner, nested);
    } catch (error) {
      if (error instanceof MulticallRevert) throw reverted(error.message);
      throw error;
    }
  }
  // Any other address is an empty account: a call to it returns nothing, as on Ethereum.
  const token = await context.token(Buffer.from(target.slice(2), "hex"));
  if (token === undefined) return "0x";

  const selector = calldata.slice(0, 10);
  if (selector === SELECTORS.balanceOf) {
    let owner: Hex.Hex;
    try {
      [owner] = AbiFunction.decodeData(ERC20.balanceOf, calldata);
    } catch (error) {
      if (error instanceof Errors.BaseError) throw reverted("balanceOf takes one address");
      throw error;
    }
    const held = context.holder !== null && owner.toLowerCase() === hex(context.holder);
    return AbiFunction.encodeResult(ERC20.balanceOf, held ? await token.balance(height) : 0n);
  }
  const { metadata } = token;
  if (selector === SELECTORS.decimals) return AbiFunction.encodeResult(ERC20.decimals, metadata.decimals);
  if (selector === SELECTORS.symbol) return AbiFunction.encodeResult(ERC20.symbol, metadata.symbol);
  if (selector === SELECTORS.name) return AbiFunction.encodeResult(ERC20.name, metadata.name);
  throw reverted("the token has no such function");
}

async function resultOf(method: string, params: readonly unknown[], context: RpcContext): Promise<unknown> {
  switch (method) {
    case "web3_clientVersion":
      return context.clientVersion;
    case "eth_chainId":
      return quantity(context.chainId);
    case "net_version":
      return String(context.chainId);
    case "net_listening":
      return true;
    case "eth_syncing":
      return false;
    case "eth_blockNumber":
      return quantity((await heightOf("latest", context)) as bigint);
    case "eth_getBlockByNumber":
      return getBlock(params, context);
    case "eth_getBalance":
    case "eth_getTransactionCount":
      addressParam(params[0], "the address");
      await heightOf(params[1], context);
      return "0x0";
    case "eth_getCode": {
      const address = addressParam(params[0], "the address");
      await heightOf(params[1], context);
      // A placeholder byte (INVALID) so wallets see a token's address, and Multicall3's, as a contract.
      if (hex(address) === MULTICALL3_ADDRESS) return "0xfe";
      return (await context.token(address)) === undefined ? "0x" : "0xfe";
    }
    case "eth_gasPrice":
    case "eth_maxPriorityFeePerGas":
      return "0x0";
    case "eth_call":
      return call(params, context);
    case "eth_estimateGas":
    case "eth_sendRawTransaction":
    case "eth_sendTransaction":
      throw new RpcRefusal(RPC_ERRORS.server, "this network is read-only");
    default:
      throw new RpcRefusal(RPC_ERRORS.methodNotFound, `${method} is not supported; to ask for it, open an issue at ${ISSUES_URL}`);
  }
}

const isId = (id: unknown): id is Id =>
  id === null || typeof id === "string" || typeof id === "number" || typeof id === "bigint";

/** The response to one request object, or null for a notification (no `id`), which gets none. */
async function answerOne(request: unknown, context: RpcContext): Promise<RpcResponse | null> {
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    return { jsonrpc: "2.0", id: null, error: { code: RPC_ERRORS.invalidRequest, message: "a request is an object" } };
  }
  const fields = request as Record<string, unknown>;
  const id = isId(fields.id) ? fields.id : null;
  if (fields.jsonrpc !== "2.0" || typeof fields.method !== "string" || (fields.id !== undefined && !isId(fields.id))) {
    return { jsonrpc: "2.0", id, error: { code: RPC_ERRORS.invalidRequest, message: "not a JSON-RPC 2.0 request" } };
  }
  try {
    const result = await resultOf(fields.method, paramsOf(fields), context);
    return fields.id === undefined ? null : { jsonrpc: "2.0", id, result };
  } catch (error) {
    if (!(error instanceof RpcRefusal)) throw error;
    if (fields.id === undefined) return null;
    const rpcError = error.data === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, data: error.data };
    return { jsonrpc: "2.0", id, error: rpcError };
  }
}

/** The answer to a JSON-RPC body: one response, a batch's responses, or null when nothing is owed. */
export async function answerRpc(body: unknown, context: RpcContext): Promise<RpcResponse | RpcResponse[] | null> {
  if (!Array.isArray(body)) return answerOne(body, context);
  if (body.length === 0 || body.length > MAX_BATCH) {
    const message = `a batch holds 1 to ${MAX_BATCH} requests`;
    return { jsonrpc: "2.0", id: null, error: { code: RPC_ERRORS.invalidRequest, message } };
  }
  const responses: RpcResponse[] = [];
  for (const request of body) {
    const response = await answerOne(request, context);
    if (response !== null) responses.push(response);
  }
  return responses.length === 0 ? null : responses;
}
