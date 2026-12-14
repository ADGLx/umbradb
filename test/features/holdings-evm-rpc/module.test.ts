import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { coreEntry, defineConfig } from "../../../src/config/entries.js";
import { CONFIDENTIAL_HOLDINGS, CONFIDENTIAL_HOLDINGS_ITEM, holdingsHubOf } from "../../../src/features/confidential-holdings/confidential-holdings.js";
import { HOLDINGS_EVM_RPC, HOLDINGS_EVM_RPC_ID } from "../../../src/features/holdings-evm-rpc/holdings-evm-rpc.js";
import { tokenAddress } from "../../../src/features/holdings-evm-rpc/tokens.js";
import { HOLDINGS_REST_API, HOLDINGS_REST_API_ID } from "../../../src/features/holdings-rest-api/holdings-rest-api.js";
import { startUmbraDB, type UmbraDBHandle } from "../../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { fakeSource } from "../confidential-holdings/fake-source.js";

const HEAD = 5n;
const CHAIN_ID = 4242;
const PUBLIC_URL = "https://umbradb.example/";
const HOLDER = `0x${"Cd".repeat(20)}`;
const OTHER = `0x${"ef".repeat(20)}`;

const FAKE_SOURCE_MODULE = defineModule({
  id: "holdings-fake",
  version: "1.0.0",
  side: "public",
  requires: [CONFIDENTIAL_HOLDINGS_ITEM],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  points: {
    async "on-start-api"(p) {
      holdingsHubOf(p).register(fakeSource());
    },
  },
});

interface Running {
  readonly base: string;
  stop(): Promise<void>;
}

/** UmbraDB on an in-memory chain of blocks 0 to {@link HEAD}, running the hub, the fake source, the REST API and this module. */
async function run(): Promise<Running> {
  const source = new InMemoryBlockSource({ head: HEAD });
  const genesis = await source.block(0n);
  const modules = [CONFIDENTIAL_HOLDINGS, FAKE_SOURCE_MODULE, HOLDINGS_REST_API, HOLDINGS_EVM_RPC] as ModuleDeclaration[];
  const settings: Record<string, Record<string, unknown>> = { [HOLDINGS_EVM_RPC_ID]: { chainId: CHAIN_ID, chainName: "Test chain", publicUrl: PUBLIC_URL } };
  const config = defineConfig({
    entries: [
      coreEntry({
        start: 0,
        stop: Number(HEAD),
        config: {
          network: "custom",
          genesisHash: `0x${Buffer.from(genesis.hash).toString("hex")}`,
          ledgerTable: { rows: [{ specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9" }] },
          node: "ws://127.0.0.1:9",
          database: { kind: "pglite", memory: true },
          developmentOptIn: true,
        },
      }),
      ...modules.map((module) => ({ id: module.id, start: 0, version: module.version, config: settings[module.id] ?? {} })),
    ],
  });
  const handle: UmbraDBHandle = startUmbraDB({ config: { data: config }, modules, source });
  const server: Server = createServer((request, response) => handle.api.http(request, response));
  await handle.started;
  await handle.ended;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async stop() {
      server.close();
      await handle.stop();
      await handle.closed;
    },
  };
}

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const balanceCall = (id: number, to: string, owner: string) => ({
  jsonrpc: "2.0",
  id,
  method: "eth_call",
  params: [{ to, data: `0x70a08231${"0".repeat(24)}${owner.slice(2).toLowerCase()}` }, "latest"],
});

describe("holdings-evm-rpc served by UmbraDB", () => {
  let running: Running;
  const rest = (path: string) => `${running.base}/${HOLDINGS_REST_API_ID}/v1${path}`;
  const own = (path: string) => `${running.base}/${HOLDINGS_EVM_RPC_ID}/v1${path}`;
  const open = async (credential: string) => ((await (await post(rest("/sessions/open"), { credentials: [{ source: "fake", credential }] })).json()) as { token: string }).token;

  beforeAll(async () => {
    running = await run();
  }, 120_000);
  afterAll(() => running.stop(), 60_000);

  it("binds a session to an address and answers the network, its RPC URL carrying the token", async () => {
    const token = await open("a");
    const answer = await post(own("/bind"), { token, address: HOLDER });
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { rpcUrl: string; rpcPath: string; chainId: string; chainName: string };
    expect(body.rpcPath).toBe(`/${HOLDINGS_EVM_RPC_ID}/v1/rpc/${token}`);
    expect(body.rpcUrl).toBe(`https://umbradb.example${body.rpcPath}`);
    expect(body.chainId).toBe(`0x${CHAIN_ID.toString(16)}`);
    expect(body.chainName).toBe("Test chain");
    expect((await post(own("/bind"), { token, address: "0x1234" })).status).toBe(400);
    const unknown = await post(own("/bind"), { token: "nope", address: HOLDER });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("unknown-session");
  });

  it("lists the session's tokens and answers the bound address's balance of each, 0 for another", async () => {
    const token = await open("b");
    const { rpcPath } = (await (await post(own("/bind"), { token, address: HOLDER })).json()) as { rpcPath: string };
    const listed = (await (await post(own("/tokens"), { token })).json()) as { tokens: { address: string; asset: string; symbol: string }[] };
    expect(listed.tokens.map((t) => [t.address, t.asset])).toEqual([[tokenAddress("fake:b"), "fake:b"]]);

    const rpc = (body: unknown) => post(`${running.base}${rpcPath}`, body);
    const answers = (await (await rpc([
      { jsonrpc: "2.0", id: 1, method: "eth_chainId" },
      { jsonrpc: "2.0", id: 2, method: "eth_blockNumber" },
      balanceCall(3, tokenAddress("fake:b"), HOLDER),
      balanceCall(4, tokenAddress("fake:b"), OTHER),
      balanceCall(5, tokenAddress("fake:elsewhere"), HOLDER),
    ])).json()) as { id: number; result: string }[];
    expect(answers.map((a) => a.result).slice(0, 2)).toEqual([`0x${CHAIN_ID.toString(16)}`, `0x${HEAD.toString(16)}`]);
    // The fake source's amount is the height plus its reads so far.
    expect(BigInt(answers[2]?.result as string)).toBeGreaterThan(HEAD);
    expect(BigInt(answers[3]?.result as string)).toBe(0n);
    expect(answers[4]?.result).toBe("0x");

    const symbol = (await (await rpc({ jsonrpc: "2.0", id: 6, method: "eth_call", params: [{ to: tokenAddress("fake:b"), data: "0x95d89b41" }] })).json()) as { result: string };
    expect(Buffer.from(symbol.result.slice(2 + 128), "hex").toString().replace(/\0+$/, "")).toBe(listed.tokens[0]?.symbol);
  });

  it("answers 0 to every address until the session is bound, and refuses its RPC once it is closed", async () => {
    const token = await open("c");
    const rpc = (body: unknown) => post(`${running.base}/${HOLDINGS_EVM_RPC_ID}/v1/rpc/${token}`, body);
    const unbound = (await (await rpc(balanceCall(1, tokenAddress("fake:c"), HOLDER))).json()) as { result: string };
    expect(BigInt(unbound.result)).toBe(0n);
    await post(rest("/sessions/close"), { token });
    const closed = await rpc({ jsonrpc: "2.0", id: 1, method: "eth_chainId" });
    expect(closed.status).toBe(404);
    expect(((await closed.json()) as { error: { code: number } }).error.code).toBe(-32000);
  });
});
