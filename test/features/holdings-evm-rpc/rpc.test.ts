import { AbiFunction, type Hex } from "ox";
import { describe, expect, it } from "vitest";
import { MAX_MULTICALL_CALLS, MULTICALL3_ADDRESS } from "../../../src/features/holdings-evm-rpc/multicall.js";
import { answerRpc, MAX_BATCH, RPC_ERRORS, type RpcContext, RpcRefusal, type RpcToken } from "../../../src/features/holdings-evm-rpc/rpc.js";

const TOKEN: Hex.Hex = `0x${"ab".repeat(20)}`;
const SECOND: Hex.Hex = `0x${"12".repeat(20)}`;
const HOLDER: Hex.Hex = `0x${"cd".repeat(20)}`;
const OTHER: Hex.Hex = `0x${"ef".repeat(20)}`;

const bytes = (hex: string): Uint8Array => Buffer.from(hex.slice(2), "hex");
const balanceOf = (address: string): Hex.Hex => `0x70a08231${"0".repeat(24)}${address.slice(2).toLowerCase()}`;

/** A token whose balance at a height is 1000 plus the height. */
const UNIPLAY: RpcToken = { balance: async (height) => 1_000n + height, metadata: { name: "UniPlay", symbol: "UP", decimals: 6 } };

/** A context serving `tokens` by address (by default UNIPLAY at TOKEN). */
function context(overrides: Partial<RpcContext> = {}, tokens: Record<string, RpcToken> = { [TOKEN]: UNIPLAY }): RpcContext {
  return {
    chainId: 4242,
    token: async (address) => tokens[`0x${Buffer.from(address).toString("hex")}`],
    clientVersion: "UmbraDB/test",
    holder: bytes(HOLDER),
    height: 7n,
    block: async (height) =>
      height > 7n ? null : { height, hash: new Uint8Array(32).fill(Number(height)), parentHash: new Uint8Array(32), time: 1_000n + height },
    earliestHeight: async () => 2n,
    ...overrides,
  };
}

const ask = (method: string, params?: unknown[], ctx = context()) =>
  answerRpc({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }, ctx);

const resultOf = async (method: string, params?: unknown[], ctx = context()): Promise<unknown> => {
  const answer = (await ask(method, params, ctx)) as { result?: unknown; error?: unknown };
  expect(answer.error).toBeUndefined();
  return answer.result;
};

const errorOf = async (method: string, params?: unknown[], ctx = context()) =>
  ((await ask(method, params, ctx)) as { error: { code: number; message: string; data?: string } }).error;

describe("the network's identity and chain", () => {
  it("answers the chain id as hex and as net_version's decimal", async () => {
    expect(await resultOf("eth_chainId")).toBe("0x1092");
    expect(await resultOf("net_version")).toBe("4242");
    expect(await resultOf("web3_clientVersion")).toBe("UmbraDB/test");
    expect(await resultOf("net_listening")).toBe(true);
    expect(await resultOf("eth_syncing")).toBe(false);
  });

  it("answers the committed height as the block number, and refuses before any block commits", async () => {
    expect(await resultOf("eth_blockNumber")).toBe("0x7");
    expect((await errorOf("eth_blockNumber", undefined, context({ height: null }))).code).toBe(RPC_ERRORS.server);
  });

  it("describes a block by tag or number, and none above the committed height", async () => {
    const latest = (await resultOf("eth_getBlockByNumber", ["latest", false])) as Record<string, unknown>;
    expect(latest).toMatchObject({ number: "0x7", hash: `0x${"07".repeat(32)}`, timestamp: "0x3ef", transactions: [] });
    expect(await resultOf("eth_getBlockByNumber", ["earliest", false])).toMatchObject({ number: "0x2" });
    expect(await resultOf("eth_getBlockByNumber", ["0x3", false])).toMatchObject({ number: "0x3" });
    expect(await resultOf("eth_getBlockByNumber", ["0x8", false])).toBeNull();
    expect(await resultOf("eth_getBlockByNumber", ["earliest"], context({ earliestHeight: async () => null }))).toBeNull();
    expect((await errorOf("eth_getBlockByNumber", ["0x08"])).code).toBe(RPC_ERRORS.invalidParams);
    expect((await errorOf("eth_getBlockByNumber", [7])).code).toBe(RPC_ERRORS.invalidParams);
  });

  it("gives every account no native balance, no nonce and no gas price, and code only at the token", async () => {
    expect(await resultOf("eth_getBalance", [HOLDER, "latest"])).toBe("0x0");
    expect(await resultOf("eth_getTransactionCount", [HOLDER, "latest"])).toBe("0x0");
    expect(await resultOf("eth_gasPrice")).toBe("0x0");
    expect(await resultOf("eth_getCode", [TOKEN, "latest"])).toBe("0xfe");
    expect(await resultOf("eth_getCode", [OTHER, "latest"])).toBe("0x");
    expect((await errorOf("eth_getBalance", ["0x1234", "latest"])).code).toBe(RPC_ERRORS.invalidParams);
  });

  it("refuses transactions, and methods it does not know", async () => {
    for (const method of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_estimateGas"]) {
      expect((await errorOf(method, [])).code).toBe(RPC_ERRORS.server);
    }
    expect((await errorOf("eth_getLogs", [])).code).toBe(RPC_ERRORS.methodNotFound);
  });
});

describe("eth_call to the token", () => {
  it("answers the holder's balance at the call's block, 0 for any other owner, and 0 for all while unbound", async () => {
    expect(BigInt((await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }, "latest"])) as string)).toBe(1_007n);
    expect(BigInt((await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }, "0x3"])) as string)).toBe(1_003n);
    expect(await resultOf("eth_call", [{ to: TOKEN, input: balanceOf(OTHER) }, "latest"])).toBe(`0x${"0".repeat(64)}`);
    expect(await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], context({ holder: null }))).toBe(`0x${"0".repeat(64)}`);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }, "0x8"])).code).toBe(RPC_ERRORS.server);
  });

  it("ABI-encodes the token's metadata", async () => {
    const ctx = context();
    expect(await resultOf("eth_call", [{ to: TOKEN, data: "0x313ce567" }], ctx)).toBe(`0x${"6".padStart(64, "0")}`);
    const symbol = (await resultOf("eth_call", [{ to: TOKEN, data: "0x95d89b41" }], ctx)) as string;
    expect(symbol).toBe(`0x${"20".padStart(64, "0")}${"2".padStart(64, "0")}${Buffer.from("UP").toString("hex").padEnd(64, "0")}`);
    const name = (await resultOf("eth_call", [{ to: TOKEN, data: "0x06fdde03" }], ctx)) as string;
    expect(Buffer.from(name.slice(2 + 128, 2 + 128 + 14), "hex").toString()).toBe("UniPlay");
  });

  it("asks the token at the call's address", async () => {
    const ctx = context({}, { [TOKEN]: UNIPLAY, [SECOND]: { ...UNIPLAY, balance: async () => 9n } });
    expect(BigInt((await resultOf("eth_call", [{ to: SECOND, data: balanceOf(HOLDER) }], ctx)) as string)).toBe(9n);
    expect(BigInt((await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], ctx)) as string)).toBe(1_007n);
    expect(await resultOf("eth_getCode", [SECOND, "latest"], ctx)).toBe("0xfe");
  });

  it("reverts an unknown function or a malformed balanceOf, and answers nothing from another address", async () => {
    expect((await errorOf("eth_call", [{ to: TOKEN, data: "0xdeadbeef" }])).code).toBe(RPC_ERRORS.reverted);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: "0x70a08231" }])).code).toBe(RPC_ERRORS.reverted);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: `0x70a08231${"f".repeat(64)}` }])).code).toBe(RPC_ERRORS.reverted);
    expect(await resultOf("eth_call", [{ to: OTHER, data: balanceOf(HOLDER) }])).toBe("0x");
    expect((await errorOf("eth_call", ["0x00"])).code).toBe(RPC_ERRORS.invalidParams);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: "0x1" }])).code).toBe(RPC_ERRORS.invalidParams);
  });
});

describe("eth_call to Multicall3", () => {
  const AGGREGATE3 = AbiFunction.from(
    "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) returns ((bool success, bytes returnData)[] returnData)",
  );
  const TRY_AGGREGATE = AbiFunction.from(
    "function tryAggregate(bool requireSuccess, (address target, bytes callData)[] calls) returns ((bool success, bytes returnData)[] returnData)",
  );
  const AGGREGATE = AbiFunction.from("function aggregate((address target, bytes callData)[] calls) returns (uint256 blockNumber, bytes[] returnData)");
  const GET_ETH_BALANCE = AbiFunction.from("function getEthBalance(address addr) returns (uint256 balance)");
  const word = (n: bigint): Hex.Hex => `0x${n.toString(16).padStart(64, "0")}`;
  const two = context({}, { [TOKEN]: UNIPLAY, [SECOND]: { ...UNIPLAY, balance: async () => 9n } });

  const multicall = async (data: Hex.Hex, block = "latest", ctx = two) =>
    (await resultOf("eth_call", [{ to: MULTICALL3_ADDRESS, data }, block], ctx)) as Hex.Hex;
  const aggregate3 = async (calls: { target: Hex.Hex; allowFailure: boolean; callData: Hex.Hex }[], block?: string, ctx?: RpcContext) =>
    AbiFunction.decodeResult(AGGREGATE3, await multicall(AbiFunction.encodeData(AGGREGATE3, [calls]), block, ctx));

  it("reads every token's balance in one aggregate3, as MetaMask does, at the call's block", async () => {
    const calls = [TOKEN, SECOND].map((target) => ({ target, allowFailure: true, callData: balanceOf(HOLDER) }));
    expect(await aggregate3(calls)).toEqual([
      { success: true, returnData: word(1_007n) },
      { success: true, returnData: word(9n) },
    ]);
    expect((await aggregate3(calls, "0x3"))[0]).toEqual({ success: true, returnData: word(1_003n) });
    expect((await aggregate3([{ target: TOKEN, allowFailure: true, callData: balanceOf(OTHER) }]))[0]?.returnData).toBe(word(0n));
  });

  it("answers each inner call as a direct eth_call would, and reports a reverted one as failed where allowed", async () => {
    expect(
      await aggregate3([
        { target: TOKEN, allowFailure: true, callData: "0x313ce567" },
        { target: OTHER, allowFailure: true, callData: balanceOf(HOLDER) },
        { target: TOKEN, allowFailure: true, callData: "0xdeadbeef" },
      ]),
    ).toEqual([
      { success: true, returnData: word(6n) },
      { success: true, returnData: "0x" },
      { success: false, returnData: "0x" },
    ]);
    const data = AbiFunction.encodeData(AGGREGATE3, [[{ target: TOKEN, allowFailure: false, callData: "0xdeadbeef" }]]);
    expect((await errorOf("eth_call", [{ to: MULTICALL3_ADDRESS, data }], two)).code).toBe(RPC_ERRORS.reverted);
  });

  it("answers tryAggregate and aggregate, reverting where they require success", async () => {
    const calls = [
      { target: SECOND, callData: balanceOf(HOLDER) },
      { target: TOKEN, callData: "0xdeadbeef" as const },
    ];
    const tried = AbiFunction.decodeResult(TRY_AGGREGATE, await multicall(AbiFunction.encodeData(TRY_AGGREGATE, [false, calls])));
    expect(tried).toEqual([
      { success: true, returnData: word(9n) },
      { success: false, returnData: "0x" },
    ]);
    const required = AbiFunction.encodeData(TRY_AGGREGATE, [true, calls]);
    expect((await errorOf("eth_call", [{ to: MULTICALL3_ADDRESS, data: required }], two)).code).toBe(RPC_ERRORS.reverted);

    const aggregated = AbiFunction.decodeResult(AGGREGATE, await multicall(AbiFunction.encodeData(AGGREGATE, [calls.slice(0, 1)]), "0x5"));
    expect(aggregated).toEqual([5n, [word(9n)]]);
    const failing = AbiFunction.encodeData(AGGREGATE, [calls]);
    expect((await errorOf("eth_call", [{ to: MULTICALL3_ADDRESS, data: failing }], two)).code).toBe(RPC_ERRORS.reverted);
  });

  it("gives every address no native balance, also from inside an aggregate, which may not nest", async () => {
    expect(await multicall(AbiFunction.encodeData(GET_ETH_BALANCE, [HOLDER]))).toBe(word(0n));
    const nested = AbiFunction.encodeData(AGGREGATE3, [[{ target: TOKEN, allowFailure: true, callData: balanceOf(HOLDER) }]]);
    expect(
      await aggregate3([
        { target: MULTICALL3_ADDRESS, allowFailure: true, callData: AbiFunction.encodeData(GET_ETH_BALANCE, [HOLDER]) },
        { target: MULTICALL3_ADDRESS, allowFailure: true, callData: nested },
      ]),
    ).toEqual([
      { success: true, returnData: word(0n) },
      { success: false, returnData: "0x" },
    ]);
  });

  it("reverts an unknown function, malformed calldata and too many calls; shows code at its address", async () => {
    for (const data of ["0xdeadbeef", "0x82ad56cb", `0x82ad56cb${"f".repeat(64)}`, "0x"]) {
      expect((await errorOf("eth_call", [{ to: MULTICALL3_ADDRESS, data }], two)).code).toBe(RPC_ERRORS.reverted);
    }
    const tooMany = Array.from({ length: MAX_MULTICALL_CALLS + 1 }, () => ({ target: TOKEN, allowFailure: true, callData: "0x313ce567" as const }));
    const data = AbiFunction.encodeData(AGGREGATE3, [tooMany]);
    expect((await errorOf("eth_call", [{ to: MULTICALL3_ADDRESS, data }], two)).code).toBe(RPC_ERRORS.reverted);
    expect(await aggregate3(tooMany.slice(0, MAX_MULTICALL_CALLS))).toHaveLength(MAX_MULTICALL_CALLS);
    expect(await resultOf("eth_getCode", [MULTICALL3_ADDRESS, "latest"])).toBe("0xfe");
    expect(await resultOf("eth_getCode", [MULTICALL3_ADDRESS.toUpperCase().replace("0X", "0x"), "latest"])).toBe("0xfe");
  });

  it("answers a session's refusal inside an aggregate as the whole call's error, not as a failed call", async () => {
    const refusing = context({}, { [TOKEN]: { ...UNIPLAY, balance: async () => Promise.reject(new RpcRefusal(RPC_ERRORS.server, "key-rotated")) } });
    const data = AbiFunction.encodeData(AGGREGATE3, [[{ target: TOKEN, allowFailure: true, callData: balanceOf(HOLDER) }]]);
    expect(await errorOf("eth_call", [{ to: MULTICALL3_ADDRESS, data }], refusing)).toEqual({ code: RPC_ERRORS.server, message: "key-rotated" });
  });
});

describe("JSON-RPC framing", () => {
  it("answers a batch in order, leaving out notifications", async () => {
    const answer = await answerRpc(
      [
        { jsonrpc: "2.0", id: "a", method: "eth_chainId" },
        { jsonrpc: "2.0", method: "eth_chainId" },
        { jsonrpc: "2.0", id: 2, method: "nope" },
      ],
      context(),
    );
    expect(answer).toEqual([
      { jsonrpc: "2.0", id: "a", result: "0x1092" },
      { jsonrpc: "2.0", id: 2, error: { code: RPC_ERRORS.methodNotFound, message: "nope is not supported; to ask for it, open an issue at https://github.com/midnightntwrk/umbradb/issues" } },
    ]);
  });

  it("owes nothing for notifications alone, even failing ones", async () => {
    expect(await answerRpc({ jsonrpc: "2.0", method: "eth_chainId" }, context())).toBeNull();
    expect(await answerRpc([{ jsonrpc: "2.0", method: "nope" }], context())).toBeNull();
  });

  it("refuses what is not a request, an empty batch and an oversized one", async () => {
    expect(await answerRpc(5, context())).toMatchObject({ id: null, error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc({ jsonrpc: "1.0", id: 3, method: "eth_chainId" }, context())).toMatchObject({ id: 3, error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc({ jsonrpc: "2.0", id: {}, method: "eth_chainId" }, context())).toMatchObject({ id: null, error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: {} }, context())).toMatchObject({ error: { code: RPC_ERRORS.invalidParams } });
    expect(await answerRpc([], context())).toMatchObject({ error: { code: RPC_ERRORS.invalidRequest } });
    const tooMany = Array.from({ length: MAX_BATCH + 1 }, (_, id) => ({ jsonrpc: "2.0", id, method: "eth_chainId" }));
    expect(await answerRpc(tooMany, context())).toMatchObject({ error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc(tooMany.slice(0, MAX_BATCH), context())).toHaveLength(MAX_BATCH);
  });

  it("answers a refusal a token's read throws as its error", async () => {
    const refusing = context({}, { [TOKEN]: { ...UNIPLAY, balance: async () => Promise.reject(new RpcRefusal(RPC_ERRORS.server, "key-rotated")) } });
    expect(await errorOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], refusing)).toEqual({ code: RPC_ERRORS.server, message: "key-rotated" });
  });

  it("lets an unexpected failure through rather than answering it", async () => {
    const failing = context({}, { [TOKEN]: { ...UNIPLAY, balance: async () => Promise.reject(new Error("database gone")) } });
    await expect(ask("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], failing)).rejects.toThrow("database gone");
  });
});
