import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SHIELDED_AREA } from "../../src/modules/areas.js";
import type { ReadHandle } from "../../src/db/api.js";
import { afterRead, RouteError } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import type { ModuleFollower } from "../../src/private-sync/tables/follow/index.js";
import {
  assembleCall,
  countsParameter,
  type Manifest,
  masksRoute,
  parseManifest,
  planCalls,
  type Profile,
  queryRoute,
  type RouteRefusal,
  type Served,
  type ServedState,
  servedState,
  tablesOf,
} from "../../src/private-sync/tables/index.js";
import { labelEtagOf } from "./file-etag.js";
import { type NameSpec, SMALL, TestChain } from "./tables/follow/chain.js";
import { follow, manifestOf, SHIELDED_NAMES, startFollower } from "./tables/follow/harness.js";
import { StandInEngine } from "./tables/follow/stand-in-engine.js";
import { standInScheme } from "./tables/stand-in.js";

/**
 * The window of 20 heights through the query and masks routes (`src/private-sync/tables/routes.ts`), served by
 * UmbraDB's own listener, the follower over the stand-in engine behind them and a module that publishes a manifest a
 * height and drops the manifests of the heights that leave: after a start one height is answered, then two, up to 20;
 * with the window full and the latest height h, h − 19 is answered on both routes, h − 20 (the 21st height back) is
 * `410 height-gone` naming h and its manifest, h + 1 is `409`. Across a split inside the window each height takes its
 * own call: one height's call sent at the other is `400 bad-call`.
 */

/** `SMALL` with a table of at most 2^18 cells: `commitments` splits past 5,120 records a table. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** A sync module as the routes see it: the manifests of the window, one a height, dropped as their height leaves. */
class Module implements Served {
  readonly #manifests: Manifest[] = [];
  state!: ServedState;
  constructor(
    readonly profile: Profile,
    readonly follower: ModuleFollower,
    readonly manifestNow: () => Manifest = () => manifestOf("mod-shielded", profile, follower, follower.oldest),
  ) {
    this.published();
  }
  current(): ServedState {
    return this.state;
  }
  /** After a publication: the new height's manifest, and the window's others. */
  published(): void {
    const follower = this.follower;
    this.#manifests.push(this.manifestNow());
    while (this.#manifests[0]!.height < follower.oldest) this.#manifests.shift();
    this.state = servedState({ module: "mod-shielded", genesis: this.#manifests[0]!.genesis, prefix: "/shielded", manifests: this.#manifests });
  }
}

/** A listener of the two routes of `module`; `readEnded` runs as each request's read ends, before its answer is made. */
async function listen(module: Module, readEnded: () => Promise<void> = async () => {}): Promise<{ server: ModuleApiServer; base: string }> {
  const routes = new ApiRoutes();
  const registration = routes.open("mod-shielded");
  const area = SHIELDED_AREA;
  registration.registry.binaryQueryRoute({ ...queryRoute(module, module.follower, toError, afterRead, { profile: module.profile }), area });
  registration.registry.binaryRoute({ ...masksRoute(module, module.follower, toError, { profile: module.profile }), area });
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const api = new ModuleApi(routes, { db: { read: (body) => body(read).finally(readEnded) }, timeoutMs: 30_000, onError: () => undefined });
  const server = await listenModuleApi(api, "127.0.0.1:0");
  return { server, base: `http://127.0.0.1:${server.port}` };
}

/** The routes' client: a call's body for a height's manifest, and the two requests. */
function client(base: string, genesis: string) {
  const ask = async (method: "GET" | "POST", route: string, body?: Uint8Array, counts?: string) => {
    const response = await fetch(`${base}${route}?genesis=${genesis}${counts === undefined ? "" : `&counts=${counts}`}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/octet-stream" }, body: body as Uint8Array<ArrayBuffer> }),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, bytes, json: () => JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown> };
  };
  return {
    call: async (manifest: Manifest, name: string) => (await assembleCall(planCalls(manifest, name, [], "full")[0]!, standInScheme)).body,
    /** A short call of one request to table 0, and its `counts`. */
    short: async (manifest: Manifest, name: string) => {
      const plan = planCalls(manifest, name, [{ table: 0, row: 1 }], "short")[0]!;
      return { body: (await assembleCall(plan, standInScheme)).body, counts: countsParameter(plan.layout)! };
    },
    query: (height: number, name: string, body: Uint8Array, counts?: string) => ask("POST", `/shielded/${height}/query/${name}`, body, counts),
    masks: (height: number, name: string, table: number, block: number) => ask("GET", `/shielded/${height}/masks/${name}/${table}/${block}`),
  };
}

describe("the window of 20 heights through the routes", () => {
  const START = 300;
  const chain = new TestChain("window routes", SHIELDED_NAMES, START).grow(24);
  let follower: ModuleFollower;
  let module: Module;
  let server: ModuleApiServer;
  let wallet: ReturnType<typeof client>;
  /** The manifest of each height, as published. */
  const manifests = new Map<number, Manifest>();

  beforeAll(async () => {
    follower = await startFollower(chain, new StandInEngine({ profile: SMALL }), SMALL, { window: {} });
    module = new Module(SMALL, follower);
    manifests.set(START, module.state.manifest(START)!);
    const listening = await listen(module);
    server = listening.server;
    wallet = client(listening.base, manifests.get(START)!.genesis);
  });

  afterAll(async () => {
    await server?.close();
    follower?.close();
  });

  /** Height `g` answered on both routes: a call of its own manifest for every name, a block's masks. */
  async function expectAnswered(g: number): Promise<void> {
    const manifest = manifests.get(g)!;
    for (const name of ["commitments", "nullifiers", "paths"]) {
      const body = await wallet.call(manifest, name);
      const answered = await wallet.query(g, name, body);
      expect(answered.status, `${name} at ${g}`).toBe(200);
      // The route's answers are the follower's at that height.
      expect(Buffer.from(answered.bytes).equals(Buffer.from(await follower.answer({ name, table: 0, height: g }, body)))).toBe(true);
      const masks = await wallet.masks(g, name, 0, 0);
      expect(masks.status).toBe(200);
      expect(Buffer.from(masks.bytes).equals(Buffer.from(await follower.masks({ name, table: 0, block: 0, height: g })))).toBe(true);
    }
  }

  it("answers one height after a start, then two, up to 20, and refuses the height before the first as gone", async () => {
    await expectAnswered(START);
    const before = await wallet.query(START - 1, "commitments", await wallet.call(manifests.get(START)!, "commitments"));
    expect(before.status).toBe(410);
    expect(before.json()).toMatchObject({ code: "height-gone", latest: START, manifest: `/shielded/${START}/manifest` });
    for (let h = START + 1; h < START + 20; h++) {
      await follow(follower, chain, h);
      module.published();
      manifests.set(h, module.state.manifest(h)!);
      expect([module.state.oldest, module.state.latest]).toEqual([START, h]);
      await expectAnswered(START);
      await expectAnswered(h);
    }
    expect((await wallet.query(START - 1, "commitments", await wallet.call(manifests.get(START)!, "commitments"))).status).toBe(410);
  });

  it("with the window full, answers h − 19 and refuses h − 20 as gone, naming h, and h + 1 as ahead", async () => {
    for (let h = START + 20; h <= chain.height; h++) {
      await follow(follower, chain, h);
      module.published();
      manifests.set(h, module.state.manifest(h)!);
      expect([module.state.oldest, follower.oldest]).toEqual([h - 19, h - 19]);
      await expectAnswered(h - 19);
      const gone = h - 20;
      const call = await wallet.call(manifests.get(gone)!, "commitments");
      for (const answer of [await wallet.query(gone, "commitments", call), await wallet.masks(gone, "commitments", 0, 0)]) {
        expect(answer.status).toBe(410);
        expect(answer.json()).toMatchObject({ code: "height-gone", latest: h, manifest: `/shielded/${h}/manifest` });
      }
      expect((await wallet.query(h + 1, "commitments", await wallet.call(manifests.get(h)!, "commitments"))).status).toBe(409);
      expect((await wallet.masks(h + 1, "commitments", 0, 0)).status).toBe(409);
    }
  });
});

describe("a height published between a call's read and its answer", () => {
  it("answers the latest height read as an earlier one, with the same bytes, and the height that leaves 410", async () => {
    const chain = new TestChain("window between", SHIELDED_NAMES, 300).grow(4);
    const follower = await startFollower(chain, new StandInEngine({ profile: SMALL }), SMALL, { window: { heights: 2 } });
    const module = new Module(SMALL, follower);
    const next = async (): Promise<void> => {
      await follow(follower, chain, follower.height + 1);
      module.published();
    };
    let publishes = false;
    const { server, base } = await listen(module, async () => {
      if (publishes) await next();
      publishes = false;
    });
    await next();
    const latest = module.state.manifest(301)!;
    const wallet = client(base, latest.genesis);
    const body = await wallet.call(latest, "commitments");
    const expected = Buffer.from(await follower.answer({ name: "commitments", table: 0, height: 301 }, body));
    publishes = true;
    const answered = await wallet.query(301, "commitments", body);
    expect([follower.height, answered.status, Buffer.from(answered.bytes).equals(expected)]).toEqual([302, 200, true]);
    // The window is 301 and 302: 301 is read, and leaves as 303 is published.
    publishes = true;
    const gone = await wallet.query(301, "commitments", body);
    expect([gone.status, gone.json()]).toEqual([410, expect.objectContaining({ code: "height-gone", latest: 303, manifest: "/shielded/303/manifest" })]);
    await server.close();
    follower.close();
  });
});

describe("a name that stops following inside the window through the routes", () => {
  it("answers its query and masks 404, as for an absent name, at the heights before its stop that list its table", async () => {
    // 39,000 records of 98 bytes in 8 tables of 5,120; the step from 40,500 needs a ninth: it stops at height 4, at 40,600.
    const names: readonly NameSpec[] = [{ name: "commitments", layout: "records", recordBytes: 98, initial: 39_000, appended: [0, 0] }];
    const chain = new TestChain("stopped", names, 1);
    const follower = await startFollower(chain, new StandInEngine({ profile: SPLIT }), SPLIT, {
      sizing: { commitments: { chunk: 1500, margin: 700 } },
      window: {},
      onBuildError: () => {},
    });
    const hex = (byte: string): string => byte.repeat(32);
    const manifestNow = (): Manifest => {
      const v = follower.view("commitments");
      const json = {
        format: 1,
        genesis: hex("9b"),
        height: follower.height,
        blockHash: hex("b5"),
        blockTime: "2026-11-26T12:00:00Z",
        oldestHeight: follower.oldest,
        globalTtl: 3600,
        profile: { name: SPLIT.name, ring: SPLIT.ring, cellBytes: SPLIT.cellBytes, maxRows: SPLIT.maxRows, maxCells: SPLIT.maxCells, callRequests: SPLIT.callRequests },
        // A name with no table is left out.
        ...(v.tables === 0 ? {} : { commitments: { fileBytes: 36, tableBytes: 98, entries: v.count, tables: v.tables, rows: v.rows, cols: v.cols, etag: labelEtagOf("mod-shielded", { genesis: hex("9b") }, "commitments", `mod-shielded commitments at ${follower.height}`) } }),
      };
      return parseManifest("mod-shielded", JSON.stringify(json), [SPLIT]);
    };
    const module = new Module(SPLIT, follower, manifestNow);
    const { server, base } = await listen(module);
    const wallet = client(base, module.state.manifest(1)!.genesis);
    const manifests = new Map<number, Manifest>([[1, module.state.manifest(1)!]]);
    for (const [h, n] of [[2, 600], [3, 500], [4, 500], [5, 10]] as const) {
      chain.push({ commitments: { appended: Array.from({ length: n }, (_, i) => new Uint8Array(98).fill((h * 7 + i) & 0xff)) } });
      await follow(follower, chain, h);
      module.published();
      manifests.set(h, module.state.manifest(h)!);
      await follower.settled();
    }
    expect(follower.view("commitments").stopped?.height).toBe(4);
    expect([module.state.oldest, module.state.latest]).toEqual([1, 5]);
    for (const g of [1, 2, 3]) {
      // Its manifest still lists the table, and a call built from it reaches the follower.
      expect(tablesOf(manifests.get(g)!, "commitments").tables).toBe(8);
      const body = await wallet.call(manifests.get(g)!, "commitments");
      for (const answer of [await wallet.query(g, "commitments", body), await wallet.masks(g, "commitments", 0, 0)]) {
        expect(answer.status, `height ${g}`).toBe(404);
        expect(answer.json()).toMatchObject({ error: { code: "not-found" } });
      }
    }
    // From the stop on, the manifests leave it out: 404 before the follower is asked.
    for (const g of [4, 5]) expect((await wallet.masks(g, "commitments", 0, 0)).status).toBe(404);
    await server.close();
    follower.close();
  }, 120_000);
});

describe("a split inside the window through the routes", () => {
  it("answers each height with its own call size, refuses one height's call at the other, and releases the old layout", async () => {
    // `commitments` alone (a group record does not fit a table of 2^18 cells): a manifest of the one name.
    const names: readonly NameSpec[] = [{ name: "commitments", layout: "records", recordBytes: 98, initial: 3000, appended: [90, 110] }];
    const chain = new TestChain("split", names, 1).grow(30);
    const engine = new StandInEngine({ profile: SPLIT });
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { commitments: { chunk: 1500, margin: 700 } }, window: {} });
    const hex = (byte: string): string => byte.repeat(32);
    const manifestNow = (): Manifest => {
      const v = follower.view("commitments");
      const json = {
        format: 1,
        genesis: hex("9b"),
        height: follower.height,
        blockHash: hex("b5"),
        blockTime: "2026-11-26T12:00:00Z",
        oldestHeight: follower.oldest,
        globalTtl: 3600,
        profile: { name: SPLIT.name, ring: SPLIT.ring, cellBytes: SPLIT.cellBytes, maxRows: SPLIT.maxRows, maxCells: SPLIT.maxCells, callRequests: SPLIT.callRequests },
        commitments: { fileBytes: 36, tableBytes: 98, entries: v.count, tables: v.tables, rows: v.rows, cols: v.cols, etag: labelEtagOf("mod-shielded", { genesis: hex("9b") }, "commitments", `mod-shielded commitments at ${follower.height}`) },
      };
      return parseManifest("mod-shielded", JSON.stringify(json), [SPLIT]);
    };
    const module = new Module(SPLIT, follower, manifestNow);
    const { server, base } = await listen(module);
    const wallet = client(base, module.state.manifest(1)!.genesis);
    const manifests = new Map<number, Manifest>([[1, module.state.manifest(1)!]]);
    let split = 0;
    for (let h = 2; h <= chain.height; h++) {
      const published = await follow(follower, chain, h);
      module.published();
      manifests.set(h, module.state.manifest(h)!);
      if (split === 0 && published.names.find((n) => n.name === "commitments")!.switched) split = h;
      await follower.settled();
    }
    expect(split).toBeGreaterThan(2);
    expect(chain.height - split).toBeLessThan(19);
    const before = tablesOf(manifests.get(split - 1)!, "commitments");
    const after = tablesOf(manifests.get(split)!, "commitments");
    expect([before.tables, after.tables]).toEqual([1, 2]);
    // 32 requests to the one table before, 16 to each of two after: each height's call is answered there.
    const oldCall = await wallet.call(manifests.get(split - 1)!, "commitments");
    const newCall = await wallet.call(manifests.get(split)!, "commitments");
    expect((await wallet.query(split - 1, "commitments", oldCall)).status).toBe(200);
    expect((await wallet.query(split, "commitments", newCall)).status).toBe(200);
    // A short call names its requests to each table: one height's sent at the other is refused.
    const oldShort = await wallet.short(manifests.get(split - 1)!, "commitments");
    const newShort = await wallet.short(manifests.get(split)!, "commitments");
    expect((await wallet.query(split - 1, "commitments", oldShort.body, oldShort.counts)).status).toBe(200);
    for (const [height, call] of [
      [split - 1, newShort],
      [split, oldShort],
    ] as const) {
      const crossed = await wallet.query(height, "commitments", call.body, call.counts);
      expect(crossed.status).toBe(400);
      expect(crossed.json()).toMatchObject({ code: "bad-call" });
    }
    // A full call is 32 requests of the rows' length whatever the tables: across a split that keeps the rows (as this
    // one does, 256 before and after) the two heights' full calls are one length, and only the rows tell them apart.
    if (before.rows === after.rows) expect(oldCall.length).toBe(newCall.length);
    else expect((await wallet.query(split, "commitments", oldCall)).status).toBe(400);
    // The old layout's table answers its heights; its masks too.
    expect((await wallet.masks(split - 1, "commitments", 0, 0)).status).toBe(200);
    expect((await wallet.masks(split - 1, "commitments", 1, 0)).status).toBe(404);
    // The old layout is released when its last height leaves.
    const tables = engine.tableCount();
    for (let h = chain.height + 1; follower.oldest < split; h++) {
      chain.grow(1);
      await follow(follower, chain, h);
      module.published();
    }
    expect(follower.memory().names.commitments!.kept).toEqual([]);
    expect(engine.tableCount()).toBeLessThan(tables);
    await server.close();
    follower.close();
  }, 120_000);
});
