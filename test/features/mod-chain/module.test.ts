import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { once } from "node:events";
import { WebSocket } from "ws";
import { answerGraphql } from "../../../src/features/mod-chain/graphql.js";
import { addressPrefix, MOD_CHAIN } from "../../../src/features/mod-chain/mod-chain.js";
import { GRAPHQL_REFUSAL_TEXT } from "../../../src/runner/graphql-refusal.js";
import { startUmbraDB } from "../../../src/library/start-umbradb.js";
import type { ModuleDeclaration, ProcessContext } from "../../../src/modules/declaration.js";
import { inMemoryBlock, InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { resolveDeclarations } from "../../../src/runner/resolve.js";
import { cursorReaches, libraryData } from "../../library/library-fixtures.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";

/**
 * `mod-chain` as a module: its declaration, what it registers, and a run through the real process.
 * - the declaration: what it requires and may use, no state, its one index on `transactions (tx_hash)`;
 * - `on-start-api` registers its three routes, made with or without segments as a part provides `segment-results`;
 * - the process (`startUmbraDB`, PostgreSQL and PGlite) with `core-chain-events`, `core-block-parsed` and `mod-chain`
 *   from S = 20 on in-memory blocks: the routes over HTTP give the head, a block by height and by hash with its
 *   parent, a transaction hash not stored as an empty list, the refusals with their statuses and codes, and the
 *   routes in `/openapi.json`; the GraphQL path's refusal over HTTP, and the core's close of a GraphQL WebSocket client.
 */

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/**
 * A process context of the module whose entry starts at `start`, in a process where `segment-results` is `provided`, on
 * `network` with the module's `settings`; `items` names other items some part provides.
 */
const context = (start: bigint, provided: boolean, network = "preprod", settings: Record<string, unknown> = {}, items: readonly string[] = []): ProcessContext => ({
  items: new Map([["config", { entries: [{ id: "core", buildVersion: true, settings: { network } }] }]]),
  revisions: [{ start, stop: null, version: UMBRADB_VERSION, settings }],
  publish: () => undefined,
  provided: (item) => (provided && item === "segment-results") || items.includes(item),
});

describe("mod-chain's declaration", () => {
  it("FR-010, FR-011: is a feature module without state that requires the blocks, the chain identity, block-parsed, chain-events and config, may use the items getBlocks' parts read, and may start at any height", () => {
    expect(MOD_CHAIN).toMatchObject({
      id: "mod-chain",
      requires: ["blocks", "chain-identity", "block-parsed", "chain-events", "config"],
      mayUse: ["segment-results", "ledger-state", "ledger-events", "contract-states", "contract-tx-states", "unshielded-outputs", "tx-identifiers"],
      provides: [],
      migrations: [],
      startsMidChain: true,
    });
    expect(MOD_CHAIN.configSchema.parse({})).toEqual({});
    expect(Object.keys(MOD_CHAIN.points)).toEqual(["on-start-api"]);
    expect(MOD_CHAIN.entry({ start: 0, config: {} }).id).toBe("mod-chain");
    // Transactions by hash, not unique as tx_hash is not; the outputs a span created and spent; the contracts it
    // touched; the states after each transaction by height.
    expect(MOD_CHAIN.tableIndexes).toEqual([
      { item: "block-parsed", table: "transactions", columns: ["tx_hash"] },
      { item: "unshielded-outputs", table: "outputs", columns: ["height", "tx_index", "seq"] },
      { item: "unshielded-outputs", table: "outputs", columns: ["spent_height", "spent_tx_index"], where: "spent_height IS NOT NULL" },
      { item: "contract-states", table: "states", columns: ["height", "contract_address"] },
      { item: "contract-tx-states", table: "states", columns: ["height"] },
    ]);
    const build = resolveDeclarations({ userModules: [MOD_CHAIN] });
    expect(build.user.map((module) => module.id)).toEqual(["mod-chain"]);
    expect(build.core.map((module) => module.id)).toEqual(expect.arrayContaining(["core-block-parsed", "core-ledger-state"]));
  });

  it("registers its four routes at on-start-api, with segments only where a part provides segment-results", async () => {
    const register = async (p: ProcessContext) => {
      const routes: { name: string; http?: unknown; handle: unknown }[] = [];
      const raw: [string, string][] = [];
      await MOD_CHAIN.points["on-start-api"]?.(p, {
        route: (route: { name: string; http?: unknown; handle: unknown }) => routes.push(route),
        http: (method: string, path: string) => raw.push([method, path]),
      } as never);
      return { routes, raw };
    };
    const { routes, raw } = await register(context(5n, true));
    expect(routes.map((route) => [route.name, route.http])).toEqual([
      ["getTransaction", { method: "GET", path: "/v1/transaction" }],
      ["getBlock", { method: "GET", path: "/v1/block" }],
      ["getHead", { method: "GET", path: "/v1/head" }],
      ["getBlocks", { method: "GET", path: "/v1/blocks" }],
    ]);
    // The GraphQL path, at the official indexer's place, any version.
    expect(raw).toEqual([["POST", "/api/:version/graphql"], ["GET", "/api/:version/graphql"]]);
    expect((await register(context(0n, false))).routes.map((route) => route.name)).toEqual(["getTransaction", "getBlock", "getHead", "getBlocks"]);
  });

  it("FR-012: takes networkId for unshielded addresses on a custom network that runs core-unshielded, and refuses it on a known network", async () => {
    expect(addressPrefix("mainnet", undefined, true)).toBe("mn_addr");
    expect(addressPrefix("preprod", undefined, false)).toBe("mn_addr_preprod");
    expect(addressPrefix("custom", "devnet-7", true)).toBe("mn_addr_devnet-7");
    expect(addressPrefix("custom", "devnet-7", false)).toBe("mn_addr_devnet-7");
    expect(addressPrefix("custom", undefined, false)).toBeNull();
    expect(() => addressPrefix("custom", undefined, true)).toThrow(/networkId is required/);
    expect(() => addressPrefix("preprod", "preprod", true)).toThrow(/networkId is given only with the network custom/);
    expect(MOD_CHAIN.configSchema.safeParse({ networkId: "Dev Net" }).success).toBe(false);
    expect(MOD_CHAIN.configSchema.safeParse({ networkId: "devnet-7" }).success).toBe(true);
    // At on-start-api: a start the module cannot name addresses for is refused there.
    const start = (p: ProcessContext) =>
      MOD_CHAIN.points["on-start-api"]?.(p, { route: () => undefined, http: () => undefined } as never) as Promise<void>;
    await expect(start(context(0n, false, "custom", {}, ["unshielded-outputs"]))).rejects.toThrow(/networkId is required/);
    await expect(start(context(0n, false, "preprod", { networkId: "x" }))).rejects.toThrow(/given only with the network custom/);
    await expect(start(context(0n, false, "custom", { networkId: "devnet-7" }, ["unshielded-outputs"]))).resolves.toBeUndefined();
    await expect(start(context(0n, false, "custom"))).resolves.toBeUndefined();
  });

  it("answers every GraphQL request with status 200 and one GraphQL error carrying the core's text and code, reading nothing", async () => {
    const read = new Proxy({}, { get: () => { throw new Error("the GraphQL handler read"); } });
    const requests: { params: Record<string, string>; body: unknown }[] = [
      { params: { version: "v4" }, body: { query: "query { block { protocolVersion } }" } },
      { params: { version: "v3", query: "{ block { height } }" }, body: undefined },
      { params: { version: "v4" }, body: { query: "subscription { blocks { height } }", variables: { a: 1 }, operationName: "X" } },
    ];
    for (const request of requests) {
      const answer = await answerGraphql(request, read as never, { queueWrite: () => { throw new Error("the GraphQL handler wrote"); } });
      expect(answer).toEqual({ status: 200, body: { errors: [{ message: GRAPHQL_REFUSAL_TEXT, extensions: { code: "UMBRADB_GRAPHQL_NOT_IMPLEMENTED" } }] } });
      expect("data" in (answer.body as object)).toBe(false);
    }
  });
});

describe.each(PROCESS_BACKENDS)("mod-chain in the process on $name", (backend) => {
  beforeAll(() => backend.start(), 240_000);
  afterAll(() => backend.stop(), 60_000);

  it("serves the head, blocks by height and by hash, ranges of blocks bounded by the core's apiRangeHeights (FR-002), transactions by hash and its refusals over HTTP, and lists its routes in /openapi.json", async () => {
    const S = 20;
    const HEAD = 24n;
    const db = await backend.database();
    const modules = [MOD_CHAIN as ModuleDeclaration];
    const data = libraryData(db.setting, [], { apiDocs: "spec", apiRangeHeights: 2 }, S);
    const core = ["core-chain-events", "core-block-parsed"].map((id) => ({ id, start: S, version: UMBRADB_VERSION, config: {} }));
    const handle = startUmbraDB({
      config: { data: { entries: [...data.entries, ...core, { id: MOD_CHAIN.id, start: S, version: MOD_CHAIN.version, config: {} }] } },
      modules,
      source: new InMemoryBlockSource({ head: HEAD }),
      network: { api: { port: 0 } },
    });
    try {
      await handle.started;
      await cursorReaches(handle, HEAD);
      const api = handle.status().listening.api;
      if (api === null) throw new Error("the module API does not listen");
      const origin = `http://${api.host.includes(":") ? `[${api.host}]` : api.host}:${api.port}`;
      const get = async (path: string): Promise<{ status: number; json: any }> => {
        const answer = await fetch(`${origin}${path}`);
        return { status: answer.status, json: await answer.json() };
      };
      const hashOf = (height: bigint): string => hex(inMemoryBlock(height).hash);
      /** The committed height and block hash an answer was read at, from its headers: no body but getHead's repeats them. */
      const readOf = async (path: string): Promise<(string | null)[]> => {
        const { headers } = await fetch(`${origin}${path}`);
        return [headers.get("x-umbra-height"), headers.get("x-umbra-hash")];
      };

      const head = await get("/mod-chain/v1/head");
      expect(head.status).toBe(200);
      expect(head.json).toMatchObject({ height: "24", hash: hashOf(HEAD) });
      expect(head.json.blockTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/);
      expect(Number.isInteger(head.json.protocolVersion)).toBe(true);

      const byHeight = await get("/mod-chain/v1/block?height=22");
      expect(byHeight.status).toBe(200);
      expect(byHeight.json).toEqual({
        block: { height: "22", hash: hashOf(22n), parentHash: hashOf(21n), blockTime: expect.any(String), protocolVersion: head.json.protocolVersion, transactions: [] },
      });
      expect(await get(`/mod-chain/v1/block?hash=${hashOf(22n)}`)).toEqual(byHeight);
      expect(await readOf("/mod-chain/v1/block?height=22")).toEqual(["24", hashOf(HEAD)]);
      // Block S: its parent hash is the one the chain gave with it.
      expect((await get(`/mod-chain/v1/block?height=${S}`)).json.block).toMatchObject({ height: "20", parentHash: hashOf(19n) });
      // The head by height is the head.
      expect((await get("/mod-chain/v1/block?height=24")).json.block).toMatchObject({ hash: head.json.hash, blockTime: head.json.blockTime });

      expect(await get(`/mod-chain/v1/transaction?hash=${hex(new Uint8Array(32).fill(0x77))}`)).toEqual({ status: 200, json: { transactions: [] } });
      expect(await readOf(`/mod-chain/v1/transaction?hash=${hex(new Uint8Array(32).fill(0x77))}`)).toEqual(["24", hashOf(HEAD)]);

      // A range: two heights at a time, as the core entry's apiRangeHeights says; each block as getBlock gives it.
      const range = await get("/mod-chain/v1/blocks?from=21&to=24");
      expect(range.status).toBe(200);
      expect({ ...range.json, blocks: undefined }).toEqual({ from: "21", to: "22", next: "23", blocks: undefined });
      expect(await readOf("/mod-chain/v1/blocks?from=21&to=24")).toEqual(["24", hashOf(HEAD)]);
      expect(range.json.blocks).toEqual([(await get("/mod-chain/v1/block?height=21")).json.block, byHeight.json.block]);
      expect(await get("/mod-chain/v1/blocks?from=23")).toMatchObject({ status: 200, json: { from: "23", to: "24", next: null } });

      // The refusals: their statuses and codes.
      const refused = async (path: string) => {
        const answer = await get(path);
        return [answer.status, answer.json.error?.code];
      };
      expect(await refused(`/mod-chain/v1/transaction?hash=${hashOf(22n).slice(2)}`)).toEqual([400, "invalid-request"]);
      expect(await refused(`/mod-chain/v1/transaction?hash=${hashOf(22n).toUpperCase()}`)).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/transaction")).toEqual([400, "invalid-request"]);
      // This process does not run core-tx-identifiers.
      expect(await refused(`/mod-chain/v1/transaction?identifier=0x00${hashOf(22n).slice(2)}`)).toEqual([400, "identifiers-unavailable"]);
      expect(await refused("/mod-chain/v1/block")).toEqual([400, "invalid-request"]);
      expect(await refused(`/mod-chain/v1/block?height=22&hash=${hashOf(22n)}`)).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/block?height=25")).toEqual([400, "height-ahead"]);
      expect(await refused("/mod-chain/v1/block?height=19")).toEqual([404, "no-block"]);
      expect(await refused(`/mod-chain/v1/block?hash=${hashOf(25n)}`)).toEqual([404, "no-block"]);
      expect(await refused("/mod-chain/v1/head?height=1")).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/blocks?from=25")).toEqual([400, "height-ahead"]);
      expect(await refused("/mod-chain/v1/blocks?from=19")).toEqual([400, "before-start"]);
      expect(await refused("/mod-chain/v1/blocks?from=22&to=21")).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/blocks?from=22&include=logs")).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/blocks?from=22&include=contracts")).toEqual([400, "part-unavailable"]);
      expect(await refused("/mod-chain/v1/blocks?from=22&include=mints")).toEqual([400, "part-unavailable"]);
      // Neither core-ledger-state nor core-unshielded runs here.
      expect(await refused("/mod-chain/v1/blocks?from=22&include=zswap")).toEqual([400, "part-unavailable"]);
      expect(await refused("/mod-chain/v1/blocks?from=22&include=unshielded")).toEqual([400, "part-unavailable"]);

      // The GraphQL path: one POST or GET, status 200, one GraphQL error and no data, at v4 and its alias v3.
      const refusal = { errors: [{ message: GRAPHQL_REFUSAL_TEXT, extensions: { code: "UMBRADB_GRAPHQL_NOT_IMPLEMENTED" } }] };
      for (const [path, init] of [
        ["/api/v4/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "query { block { protocolVersion } }" }) }],
        ["/api/v3/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "{ transactions(offset: { hash: \"00\" }) { hash } }", variables: {} }) }],
        ["/api/v4/graphql?query=%7B%20block%20%7B%20height%20%7D%20%7D", { method: "GET" }],
      ] as const) {
        const answer = await fetch(`${origin}${path}`, init);
        expect([path, answer.status, answer.headers.get("content-type")]).toEqual([path, 200, "application/json; charset=utf-8"]);
        expect(await answer.json()).toEqual(refusal);
      }
      // A GraphQL WebSocket client, with midnight-js's offer: completed with graphql-transport-ws, then closed 4400.
      const socket = new WebSocket(`${origin.replace("http", "ws")}/api/v4/graphql/ws`, ["graphql-transport-ws+deflate", "graphql-transport-ws"]);
      const closed = once(socket, "close");
      await once(socket, "open");
      expect(socket.protocol).toBe("graphql-transport-ws");
      const [code, reason] = await closed;
      expect([code, String(reason)]).toEqual([4400, GRAPHQL_REFUSAL_TEXT]);

      const openapi = await get("/openapi.json");
      expect(openapi.status).toBe(200);
      for (const path of ["/mod-chain/v1/transaction", "/mod-chain/v1/block", "/mod-chain/v1/head", "/mod-chain/v1/blocks"]) expect(Object.keys(openapi.json.paths)).toContain(path);
    } finally {
      await handle.stop();
    }
  }, 240_000);
});
