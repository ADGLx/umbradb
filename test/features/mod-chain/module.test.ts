import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { MOD_CHAIN } from "../../../src/features/mod-chain/mod-chain.js";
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
 *   routes in `/openapi.json`.
 */

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** A process context of the module whose entry starts at `start`, in a process where `segment-results` is `provided`. */
const context = (start: bigint, provided: boolean): ProcessContext => ({
  items: new Map(),
  revisions: [{ start, stop: null, version: UMBRADB_VERSION, settings: {} }],
  publish: () => undefined,
  provided: (item) => provided && item === "segment-results",
});

describe("mod-chain's declaration", () => {
  it("is a feature module without state that requires the blocks, the chain identity and block-parsed, may use segment-results, and may start at any height", () => {
    expect(MOD_CHAIN).toMatchObject({
      id: "mod-chain",
      requires: ["blocks", "chain-identity", "block-parsed"],
      mayUse: ["segment-results"],
      provides: [],
      migrations: [],
      startsMidChain: true,
    });
    expect(MOD_CHAIN.configSchema.parse({})).toEqual({});
    expect(Object.keys(MOD_CHAIN.points)).toEqual(["on-start-api"]);
    expect(MOD_CHAIN.entry({ start: 0, config: {} }).id).toBe("mod-chain");
    // One index, on block-parsed's transactions by hash, with no condition: not unique, as tx_hash is not.
    expect(MOD_CHAIN.tableIndexes).toEqual([{ item: "block-parsed", table: "transactions", columns: ["tx_hash"] }]);
    const build = resolveDeclarations({ userModules: [MOD_CHAIN] });
    expect(build.user.map((module) => module.id)).toEqual(["mod-chain"]);
    expect(build.core.map((module) => module.id)).toEqual(expect.arrayContaining(["core-block-parsed", "core-ledger-state"]));
  });

  it("registers its three routes at on-start-api, with segments only where a part provides segment-results", async () => {
    const register = async (p: ProcessContext) => {
      const routes: { name: string; http?: unknown; handle: unknown }[] = [];
      await MOD_CHAIN.points["on-start-api"]?.(p, { route: (route: { name: string; http?: unknown; handle: unknown }) => routes.push(route) } as never);
      return routes;
    };
    const routes = await register(context(5n, true));
    expect(routes.map((route) => [route.name, route.http])).toEqual([
      ["getTransaction", { method: "GET", path: "/v1/transaction" }],
      ["getBlock", { method: "GET", path: "/v1/block" }],
      ["getHead", { method: "GET", path: "/v1/head" }],
    ]);
    expect((await register(context(0n, false))).map((route) => route.name)).toEqual(["getTransaction", "getBlock", "getHead"]);
  });
});

describe.each(PROCESS_BACKENDS)("mod-chain in the process on $name", (backend) => {
  beforeAll(() => backend.start(), 240_000);
  afterAll(() => backend.stop(), 60_000);

  it("serves the head, blocks by height and by hash, transactions by hash and its refusals over HTTP, and lists its routes in /openapi.json", async () => {
    const S = 20;
    const HEAD = 24n;
    const db = await backend.database();
    const modules = [MOD_CHAIN as ModuleDeclaration];
    const data = libraryData(db.setting, [], { apiDocs: "spec" }, S);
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

      const head = await get("/mod-chain/v1/head");
      expect(head.status).toBe(200);
      expect(head.json).toMatchObject({ height: "24", hash: hashOf(HEAD) });
      expect(head.json.blockTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/);
      expect(Number.isInteger(head.json.protocolVersion)).toBe(true);

      const byHeight = await get("/mod-chain/v1/block?height=22");
      expect(byHeight.status).toBe(200);
      expect(byHeight.json).toEqual({
        height: "24",
        hash: hashOf(HEAD),
        block: { height: "22", hash: hashOf(22n), parentHash: hashOf(21n), blockTime: expect.any(String), protocolVersion: head.json.protocolVersion, transactions: [] },
      });
      expect(await get(`/mod-chain/v1/block?hash=${hashOf(22n)}`)).toEqual(byHeight);
      // Block S: its parent hash is the one the chain gave with it.
      expect((await get(`/mod-chain/v1/block?height=${S}`)).json.block).toMatchObject({ height: "20", parentHash: hashOf(19n) });
      // The head by height is the head.
      expect((await get("/mod-chain/v1/block?height=24")).json.block).toMatchObject({ hash: head.json.hash, blockTime: head.json.blockTime });

      expect(await get(`/mod-chain/v1/transaction?hash=${hex(new Uint8Array(32).fill(0x77))}`)).toEqual({ status: 200, json: { height: "24", hash: hashOf(HEAD), transactions: [] } });

      // The refusals: their statuses and codes.
      const refused = async (path: string) => {
        const answer = await get(path);
        return [answer.status, answer.json.error?.code];
      };
      expect(await refused(`/mod-chain/v1/transaction?hash=${hashOf(22n).slice(2)}`)).toEqual([400, "invalid-request"]);
      expect(await refused(`/mod-chain/v1/transaction?hash=${hashOf(22n).toUpperCase()}`)).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/transaction")).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/block")).toEqual([400, "invalid-request"]);
      expect(await refused(`/mod-chain/v1/block?height=22&hash=${hashOf(22n)}`)).toEqual([400, "invalid-request"]);
      expect(await refused("/mod-chain/v1/block?height=25")).toEqual([400, "height-ahead"]);
      expect(await refused("/mod-chain/v1/block?height=19")).toEqual([404, "no-block"]);
      expect(await refused(`/mod-chain/v1/block?hash=${hashOf(25n)}`)).toEqual([404, "no-block"]);
      expect(await refused("/mod-chain/v1/head?height=1")).toEqual([400, "invalid-request"]);

      const openapi = await get("/openapi.json");
      expect(openapi.status).toBe(200);
      for (const path of ["/mod-chain/v1/transaction", "/mod-chain/v1/block", "/mod-chain/v1/head"]) expect(Object.keys(openapi.json.paths)).toContain(path);
    } finally {
      await handle.stop();
    }
  }, 240_000);
});
