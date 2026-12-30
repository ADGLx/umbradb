import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SHIELDED_AREA } from "../../src/modules/areas.js";
import type { ReadHandle } from "../../src/db/api.js";
import { afterRead, RouteError } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { instantiateIpirClient, type IpirRequest, type IpirTableClient } from "../../src/private-sync/ipir-sp/client/index.js";
import { DEFAULT_ANSWERS_IN_FLIGHT, type IpirSpTable, load } from "../../src/private-sync/ipir-sp/index.js";
import type { ModuleFollower } from "../../src/private-sync/tables/follow/index.js";
import {
  assembleCall,
  IPIR_SP_1,
  type Manifest,
  masksRoute,
  masksToDownload,
  placeRecord,
  planCalls,
  queryRoute,
  recordOfRow,
  type RouteRefusal,
  type Served,
  type ServedState,
  servedState,
  splitAnswers,
} from "../../src/private-sync/tables/index.js";
import { scriptedRandom, wasmBytes } from "./ipir-sp/client/vectors.js";
import { ADDON_FILE, addonOrSkip } from "./ipir-sp/helpers.js";
import { TestChain } from "./tables/follow/chain.js";
import { follow, manifestOf, SHIELDED_NAMES, startFollower } from "./tables/follow/harness.js";

/**
 * The follower behind the query and masks routes (`src/private-sync/tables/routes.ts`), served by UmbraDB's own
 * listener over the server's add-on: a wallet built with the client's WebAssembly downloads a height's masks and sends
 * a padded call, and decodes its record; a call holding a request of another setup is `400 bad-call`; a call made while
 * the add-on has as many answers in flight as it takes is `503 server-busy`; a call at a height that left is
 * `410 height-gone` naming the latest. Skipped without the add-on unless
 * `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const p = IPIR_SP_1;
const START = 500;

/** The module's state: one height, the follower's, as a sync module would publish it. */
class Module implements Served {
  state!: ServedState;
  current(): ServedState {
    return this.state;
  }
  publish(manifest: Manifest): void {
    this.state = servedState({ module: "mod-shielded", genesis: manifest.genesis, prefix: "/shielded", manifests: [manifest] });
  }
}

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

describe.skipIf(addon === undefined)(`the follower behind the query and masks routes${skip}`, () => {
  const chain = new TestChain("routes", SHIELDED_NAMES, START).grow(1);
  const module = new Module();
  let follower: ModuleFollower;
  let server: ModuleApiServer;
  let base: string;
  let genesis: string;

  beforeAll(async () => {
    follower = await startFollower(chain, addon!, p, { sizing: { commitments: { chunk: 28_000 }, nullifiers: { chunk: 28_000 }, paths: { chunk: 110 } } });
    const manifest = manifestOf("mod-shielded", p, follower, START);
    genesis = manifest.genesis;
    module.publish(manifest);
    const routes = new ApiRoutes();
    const registration = routes.open("mod-shielded");
    const area = SHIELDED_AREA;
    registration.registry.binaryQueryRoute({ ...queryRoute(module, follower, toError, afterRead), area });
    registration.registry.binaryRoute({ ...masksRoute(module, follower, toError), area });
    registration.close();
    routes.check();
    const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
    const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, onError: () => undefined });
    server = await listenModuleApi(api, "127.0.0.1:0");
    base = `http://127.0.0.1:${server.port}`;
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    follower?.close();
  });

  const get = async (path: string): Promise<{ status: number; body: Uint8Array }> => {
    const response = await fetch(`${base}${path}?genesis=${genesis}`);
    return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
  };
  const post = async (path: string, body: Uint8Array): Promise<{ status: number; body: Uint8Array }> => {
    const response = await fetch(`${base}${path}?genesis=${genesis}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: body as Uint8Array<ArrayBuffer> });
    return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
  };

  /** A wallet's client of `commitments` at the module's height, with the masks it downloaded through the route. */
  async function walletOf(manifest: Manifest): Promise<IpirTableClient> {
    const table = follower.name("commitments").table(0)!.table as IpirSpTable;
    const parts = masksToDownload(manifest, ["commitments"]);
    const blocks: Uint8Array[] = [];
    for (const part of parts) {
      const answer = await get(`/shielded/${part.route}`);
      expect(answer.status).toBe(200);
      expect(Buffer.from(answer.body).equals(Buffer.from(table.masks(part.block).bytes))).toBe(true);
      blocks.push(answer.body);
    }
    // The masks file: the header (the profile's magic and the setup identifier) and every served block's masks.
    const header = table.publishedMasks().bytes.subarray(0, p.headerBytes);
    const masks = Buffer.concat([header, ...blocks]);
    const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom("follow routes").source });
    const view = follower.view("commitments");
    return ipir.client({ rows: view.rows, cols: view.cols, masks });
  }

  it("answers a wallet's padded call at the current height, which decodes to its record", async () => {
    const manifest = module.current().manifest(follower.height)!;
    const client = await walletOf(manifest);
    const view = follower.view("commitments");
    const key = view.count - 1;
    const place = placeRecord(p, 98, { rows: view.rows, tables: view.tables }, key);
    const [plan] = planCalls(manifest, "commitments", [{ table: place.table, row: place.row }], "full");
    const call = await assembleCall<IpirRequest>(plan!, { request: (_setup, r) => client.request(r) });
    expect(call.body.byteLength).toBe(32 * 40_228);
    const answer = await post(`/shielded/${follower.height}/query/commitments`, call.body);
    expect(answer.status).toBe(200);
    const real = splitAnswers(plan!, answer.body).findIndex((a) => a.real);
    const cells = client.decode(call.requests[real]!.state, splitAnswers(plan!, answer.body)[real]!.answer);
    const record = recordOfRow(p, 98, { rows: view.rows, tables: view.tables }, key, cells);
    expect(Buffer.from(record).equals(Buffer.from(chain.items("commitments", follower.height)[key] as Uint8Array))).toBe(true);
    client.free();
  }, 120_000);

  it("refuses a call holding a request of another setup as 400 bad-call", async () => {
    const manifest = module.current().manifest(follower.height)!;
    const client = await walletOf(manifest);
    const [plan] = planCalls(manifest, "commitments", [], "full");
    const call = await assembleCall(plan!, { request: (_setup, r) => client.request(r) });
    call.body[4] = call.body[4]! ^ 0xff;
    const answer = await post(`/shielded/${follower.height}/query/commitments`, call.body);
    expect(answer.status).toBe(400);
    expect(JSON.parse(Buffer.from(answer.body).toString("utf8"))).toMatchObject({ code: "bad-call", latest: follower.height });
    client.free();
  }, 120_000);

  it("refuses a call past the add-on's bound of answers in flight as 503 server-busy, and answers it once one ended", async () => {
    const manifest = module.current().manifest(follower.height)!;
    const client = await walletOf(manifest);
    const [plan] = planCalls(manifest, "commitments", [], "full");
    const { body } = await assembleCall(plan!, { request: (_setup, r) => client.request(r) });
    const send = () =>
      fetch(`${base}/shielded/${follower.height}/query/commitments?genesis=${genesis}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: body as Uint8Array<ArrayBuffer> });
    const hooks = createRequire(import.meta.url)(ADDON_FILE) as { testHold(options: { answers: string }): void; testHolds(): { answersInFlight: number } };
    load({ path: ADDON_FILE, maxAnswersInFlight: 2 });
    hooks.testHold({ answers: "hold" });
    try {
      const held = [send(), send()];
      while (hooks.testHolds().answersInFlight < 2) await new Promise((resolve) => setTimeout(resolve, 2));
      const refused = await send();
      expect([refused.status, refused.headers.get("retry-after"), refused.headers.get("x-umbra-height")]).toEqual([503, "2", "7"]);
      expect(await refused.json()).toMatchObject({ code: "server-busy", latest: follower.height, manifest: `/shielded/${follower.height}/manifest` });
      hooks.testHold({ answers: "run" });
      for (const answered of held) expect((await answered).status).toBe(200);
      expect((await send()).status).toBe(200);
    } finally {
      hooks.testHold({ answers: "run" });
      load({ path: ADDON_FILE, maxAnswersInFlight: DEFAULT_ANSWERS_IN_FLIGHT });
    }
    client.free();
  }, 120_000);

  it("refuses a call at a height that left as 410 height-gone naming the latest", async () => {
    const before = follower.height;
    const manifest = module.current().manifest(before)!;
    const client = await walletOf(manifest);
    const [plan] = planCalls(manifest, "commitments", [], "full");
    const call = await assembleCall(plan!, { request: (_setup, r) => client.request(r) });
    // The module publishes the next height in the same turn as the follower serves it.
    const prepared = await follower.prepare(before + 1, chain.changesAt(before + 1));
    follower.publish(prepared);
    module.publish(manifestOf("mod-shielded", p, follower, before + 1));
    const answer = await post(`/shielded/${before}/query/commitments`, call.body);
    expect(answer.status).toBe(410);
    expect(JSON.parse(Buffer.from(answer.body).toString("utf8"))).toMatchObject({ code: "height-gone", latest: before + 1, manifest: `/shielded/${before + 1}/manifest` });
    expect((await get(`/shielded/${before}/masks/commitments/0/0`)).status).toBe(410);
    client.free();
  }, 120_000);

  it("keeps following after the routes answered", async () => {
    expect(follower.height).toBe(START + 1);
    await expect(follow(follower, chain, START + 2)).rejects.toThrow(/no chain block/);
  });
});
