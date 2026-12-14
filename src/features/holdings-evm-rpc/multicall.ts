/**
 * Multicall3, at the address it has on every chain that deploys it. MetaMask reads token balances through it, in one
 * `eth_call`, even on a custom network; a network that answers `0x` there shows every balance as 0. This answers
 * `aggregate3`, `tryAggregate`, `aggregate` and `getEthBalance` (always 0, as `eth_getBalance` is); each inner call is
 * answered by the caller, as a direct `eth_call` would be, at the outer call's block.
 */

import { AbiFunction, Errors, type Hex } from "ox";

/** Multicall3's address, lower-case. */
export const MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11";

/** The most inner calls one Multicall3 call may make: each may read the database. */
export const MAX_MULTICALL_CALLS = 1000;

const AGGREGATE3 = AbiFunction.from(
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
);
const TRY_AGGREGATE = AbiFunction.from(
  "function tryAggregate(bool requireSuccess, (address target, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
);
const AGGREGATE = AbiFunction.from("function aggregate((address target, bytes callData)[] calls) payable returns (uint256 blockNumber, bytes[] returnData)");
const GET_ETH_BALANCE = AbiFunction.from("function getEthBalance(address addr) view returns (uint256 balance)");

const AGGREGATING = new Set([AGGREGATE3, TRY_AGGREGATE, AGGREGATE].map((f) => AbiFunction.getSelector(f)));

/** A revert of the Multicall3 call, with its reason. */
export class MulticallRevert extends Error {}

/** What an inner call answered: its return data, or a revert. */
export interface InnerResult {
  readonly success: boolean;
  readonly returnData: Hex.Hex;
}

/** Answers one inner call to `target` (lower-case), at the outer call's block. */
export type InnerCall = (target: Hex.Hex, calldata: Hex.Hex) => Promise<InnerResult>;

interface Call {
  readonly target: Hex.Hex;
  readonly allowFailure: boolean;
  readonly callData: Hex.Hex;
}

/** The arguments `read` decodes; calldata ox cannot decode reverts the call. */
function decoded<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof Errors.BaseError) throw new MulticallRevert("Multicall3: malformed calldata");
    throw error;
  }
}

function bounded(calls: readonly { target: string; callData: Hex.Hex; allowFailure?: boolean }[]): Call[] {
  if (calls.length > MAX_MULTICALL_CALLS) throw new MulticallRevert(`Multicall3: at most ${MAX_MULTICALL_CALLS} calls`);
  return calls.map(({ target, callData, allowFailure }) => ({ target: target.toLowerCase() as Hex.Hex, callData, allowFailure: allowFailure ?? false }));
}

/**
 * The return data of a call to Multicall3 at `height`. Throws a {@link MulticallRevert} for a call Multicall3 reverts:
 * an unknown function, malformed arguments, or a failed inner call it does not allow to fail. `nested` is a call from
 * inside another Multicall3 call, which may read (`getEthBalance`) but not aggregate again.
 */
export async function answerMulticall(calldata: Hex.Hex, height: bigint, inner: InnerCall, nested: boolean): Promise<Hex.Hex> {
  const data = calldata.toLowerCase() as Hex.Hex;
  const selector = data.slice(0, 10);

  if (selector === AbiFunction.getSelector(GET_ETH_BALANCE)) {
    decoded(() => AbiFunction.decodeData(GET_ETH_BALANCE, data));
    return AbiFunction.encodeResult(GET_ETH_BALANCE, 0n);
  }
  if (nested && AGGREGATING.has(selector as Hex.Hex)) throw new MulticallRevert("Multicall3: a nested call may not aggregate");

  const run = async (calls: readonly Call[], requireSuccess: (call: Call) => boolean): Promise<InnerResult[]> => {
    const results: InnerResult[] = [];
    for (const call of calls) {
      const result = await inner(call.target, call.callData);
      if (!result.success && requireSuccess(call)) throw new MulticallRevert("Multicall3: call failed");
      results.push(result);
    }
    return results;
  };

  if (selector === AbiFunction.getSelector(AGGREGATE3)) {
    const [calls] = decoded(() => AbiFunction.decodeData(AGGREGATE3, data));
    return AbiFunction.encodeResult(AGGREGATE3, await run(bounded(calls), (call) => !call.allowFailure));
  }
  if (selector === AbiFunction.getSelector(TRY_AGGREGATE)) {
    const [requireSuccess, calls] = decoded(() => AbiFunction.decodeData(TRY_AGGREGATE, data));
    return AbiFunction.encodeResult(TRY_AGGREGATE, await run(bounded(calls), () => requireSuccess));
  }
  if (selector === AbiFunction.getSelector(AGGREGATE)) {
    const [calls] = decoded(() => AbiFunction.decodeData(AGGREGATE, data));
    const results = await run(bounded(calls), () => true);
    return AbiFunction.encodeResult(AGGREGATE, [height, results.map((r) => r.returnData)]);
  }
  throw new MulticallRevert("Multicall3: the function is not supported");
}
