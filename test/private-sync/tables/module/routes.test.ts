import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SHIELDED_AREA } from "../../../../src/modules/areas.js";
import type { ReadHandle } from "../../../../src/db/api.js";
import { afterRead, RouteError } from "../../../../src/modules/route.js";
import type { AnyBinaryRoute, BinaryRoute } from "../../../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../../../src/runner/module-api.js";
import { fileEtag } from "../../../../src/private-sync/tables/files/index.js";
import { masksRoute, queryRoute, type RouteRefusal, requestsPerTable } from "../../../../src/private-sync/tables/index.js";
import {
  FILE_INPUT,
  FILE_READ_BYTES,
  fileRoute,
  HEIGHT_MANIFEST_INPUT,
  heightManifestRoute,
  MANIFEST_INPUT,
  manifestRoute,
  type SyncModuleCore,
} from "../../../../src/private-sync/tables/module/index.js";
import { standInRequest } from "../stand-in.js";
import { bytesOf, follow, makeCore, sha256, tempFolder } from "./harness.js";
import { ChainModel, ModelSubmodule, TEST_PROFILE } from "./model.js";

/**
 * The manifest and file routes of a sync module, beside the query and masks routes, served by UmbraDB's own listener
 * from the module's state: the latest manifest and a height's with their `ETag`, the refusals of a height, a file by
 * range with `If-Match`, 404 for an absent name, `503 not-ready` before the start, and a call at a past height of the
 * window answered while one at a height that left is gone.
 */

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** The area `mod-shielded` serves its routes in. */
const AREA = SHIELDED_AREA;

/** The routes, given an area, fit the core's binary route type, each with its input. */
export function routesFit(core: SyncModuleCore): readonly [BinaryRoute<typeof MANIFEST_INPUT>, BinaryRoute<typeof HEIGHT_MANIFEST_INPUT>, BinaryRoute<typeof FILE_INPUT>] {
  return [
    { ...manifestRoute(core, toError), area: AREA },
    { ...heightManifestRoute(core, toError), area: AREA },
    { ...fileRoute(core, toError), area: AREA },
  ];
}

/** Serves `core`'s five routes under `/shielded` on a free port. */
async function serve(core: SyncModuleCore): Promise<{ server: ModuleApiServer; base: string }> {
  const routes = new ApiRoutes();
  const registration = routes.open("mod-shielded");
  const binary: readonly AnyBinaryRoute[] = routesFit(core);
  for (const route of binary) registration.registry.binaryRoute(route);
  registration.registry.binaryRoute({ ...masksRoute(core.served, core.masks, toError, { profile: TEST_PROFILE }), area: AREA });
  registration.registry.binaryQueryRoute({ ...queryRoute(core.served, core.answerer, toError, afterRead, { profile: TEST_PROFILE }), area: AREA });
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, onError: () => undefined });
  const server = await listenModuleApi(api, "127.0.0.1:0");
  return { server, base: `http://127.0.0.1:${server.port}/${AREA.name}` };
}

interface Got {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
  readonly json: any;
}

async function request(url: string, init: RequestInit = {}): Promise<Got> {
  const response = await fetch(url, init);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, bytes, json };
}

describe("a sync module's routes through the core's listener", () => {
  const model = new ChainModel("routes");
  const files = tempFolder();
  const sub = new ModelSubmodule(model, { id: "outputs-and-nullifiers", names: { commitments: ["file", "table"], nullifiers: ["file", "table"] } });
  const { core } = makeCore({ model, submodules: [sub], folder: files.path });
  let server: ModuleApiServer;
  let base: string;

  beforeAll(async () => {
    ({ server, base } = await serve(core));
  });

  afterAll(async () => {
    await server?.close();
    await core.close();
    files.done();
  });

  it("answers 503 not-ready on every route before the start", async () => {
    for (const path of ["/manifest", "/10/manifest", "/file/nullifiers", "/10/masks/nullifiers/0/0?genesis=" + model.genesis]) {
      const got = await request(`${base}${path}`);
      expect(got.status, path).toBe(503);
      expect(got.json).toMatchObject({ code: "not-ready", latest: null, manifest: "/shielded/manifest" });
      expect(got.headers.get("retry-after")).toBe("5");
    }
  });

  it("serves the latest manifest's canonical bytes, and a height's of the window as published", async () => {
    core.head(40, 10);
    await core.idle();
    await follow(core, 11, 20);
    const latest = await request(`${base}/manifest`);
    expect(latest.status).toBe(200);
    expect(latest.headers.get("content-type")).toMatch(/^application\/json/);
    expect(Buffer.from(latest.bytes).equals(Buffer.from(core.published().latest!.bytes))).toBe(true);
    expect(latest.headers.get("etag")).toBe(`"${sha256(latest.bytes)}"`);
    const past = await request(`${base}/15/manifest`);
    expect(past.status).toBe(200);
    expect(Buffer.from(past.bytes).equals(Buffer.from(core.published().manifestAt(15)!.bytes))).toBe(true);
    expect(past.json).toMatchObject({ height: 15, oldestHeight: 10 });
  });

  it("refuses a height outside the window and another chain as the query route does", async () => {
    expect((await request(`${base}/9/manifest`)).json).toMatchObject({ code: "height-gone", latest: 20, manifest: "/shielded/20/manifest" });
    expect((await request(`${base}/9/manifest`)).status).toBe(410);
    const ahead = await request(`${base}/21/manifest`);
    expect([ahead.status, ahead.json.code, ahead.headers.get("retry-after")]).toEqual([409, "height-ahead", "2"]);
    const other = await request(`${base}/20/manifest?genesis=${"ab".repeat(32)}`);
    expect([other.status, other.json.code]).toEqual([410, "chain-changed"]);
    expect((await request(`${base}/20/manifest?genesis=${model.genesis}`)).status).toBe(200);
  });

  it("serves a file whole or by range with its etag, and 412 for the tag of an earlier state", async () => {
    const manifest = core.published().latest!.manifest;
    const whole = await request(`${base}/file/commitments`);
    expect(whole.status).toBe(200);
    expect(Buffer.from(whole.bytes).equals(Buffer.from(model.fileBytes("commitments", 20)))).toBe(true);
    // The route's description: the file's etag, of its current bytes, the manifest's genesis, era 0, the module and its name.
    expect(whole.headers.get("etag")).toBe(`"${fileEtag({ genesis: model.genesis, era: 0, module: "mod-shielded", name: "commitments" }, sha256(whole.bytes))}"`);
    expect(whole.headers.get("etag")).toBe(`"${manifest.names.commitments!.etag}"`);
    const part = await request(`${base}/file/commitments`, { headers: { range: "bytes=36-107", "if-match": `"${manifest.names.commitments!.etag}"` } });
    expect(part.status).toBe(206);
    expect(Buffer.from(part.bytes).equals(Buffer.from(model.fileBytes("commitments", 20).subarray(36, 108)))).toBe(true);
    const old = core.published().manifestAt(12)!.manifest.names.commitments!.etag;
    let h = 21;
    while (model.outputs(h)[1] === model.outputs(h)[0]) h++;
    await follow(core, 21, h);
    if (old !== core.published().latest!.manifest.names.commitments!.etag) {
      expect((await request(`${base}/file/commitments`, { headers: { "if-match": `"${old}"` } })).status).toBe(412);
    }
    expect(FILE_READ_BYTES).toBe(8 * 1024 * 1024);
  });

  it("answers 404 in the core's envelope for a name not in the manifest, on the file, query and masks routes", async () => {
    const h = core.published().latest!.manifest.height;
    for (const [path, method] of [
      ["/file/paths", "GET"],
      ["/file/no-such-name", "GET"],
      [`/${h}/masks/paths/0/0?genesis=${model.genesis}`, "GET"],
      [`/${h}/query/paths?genesis=${model.genesis}`, "POST"],
    ] as const) {
      const got = await request(`${base}${path}`, { method, ...(method === "POST" ? { body: new Uint8Array(8) } : {}) });
      expect(got.status, path).toBe(404);
      expect(got.json, path).toMatchObject({ error: { code: "not-found" } });
    }
  });

  it("answers a call and a block's masks of a name present, at the height served and at a past height of the window", async () => {
    const manifest = core.published().latest!.manifest;
    const rows = manifest.names.nullifiers!.rows!;
    const one = standInRequest(TEST_PROFILE, rows, 0);
    const call = Buffer.concat(Array.from({ length: requestsPerTable(TEST_PROFILE, 1) }, () => one));
    const answered = await request(`${base}/${manifest.height}/query/nullifiers?genesis=${model.genesis}`, { method: "POST", body: call });
    expect(answered.status).toBe(200);
    expect(answered.bytes.byteLength).toBeGreaterThan(0);
    const masks = await request(`${base}/${manifest.height}/masks/nullifiers/0/0?genesis=${model.genesis}`);
    expect(masks.status).toBe(200);
    // The heights published since the start, up to the last 20, are answered as their tables were.
    const past = await request(`${base}/${manifest.height - 1}/query/nullifiers?genesis=${model.genesis}`, { method: "POST", body: call });
    expect(past.status).toBe(200);
    expect(Buffer.from(past.bytes).equals(Buffer.from(await core.answerer.answer({ name: "nullifiers", table: 0, height: manifest.height - 1 }, call)))).toBe(true);
    expect((await request(`${base}/${manifest.oldestHeight}/masks/nullifiers/0/0?genesis=${model.genesis}`)).status).toBe(200);
  });

  it("refuses a call, a block's masks and the manifest of a height that left the window as gone", async () => {
    await follow(core, core.published().latest!.manifest.height + 1, 31);
    const manifest = core.published().latest!.manifest;
    expect([manifest.height, manifest.oldestHeight]).toEqual([31, 12]);
    const call = Buffer.concat(Array.from({ length: requestsPerTable(TEST_PROFILE, 1) }, () => standInRequest(TEST_PROFILE, manifest.names.nullifiers!.rows!, 0)));
    for (const [path, method] of [
      [`/11/query/nullifiers?genesis=${model.genesis}`, "POST"],
      [`/11/masks/nullifiers/0/0?genesis=${model.genesis}`, "GET"],
      ["/11/manifest", "GET"],
    ] as const) {
      const got = await request(`${base}${path}`, { method, ...(method === "POST" ? { body: call } : {}) });
      expect([got.status, got.json.code], path).toEqual([410, "height-gone"]);
      expect(got.json, path).toMatchObject({ latest: 31, manifest: "/shielded/31/manifest" });
    }
    expect((await request(`${base}/12/query/nullifiers?genesis=${model.genesis}`, { method: "POST", body: call })).status).toBe(200);
  });

  it("serves the date map only with both of its columns", async () => {
    expect(core.published().latest!.manifest.names["date-map"]).toBeDefined();
    const got = await request(`${base}/file/date-map`);
    expect(got.status).toBe(200);
    expect(Buffer.from(got.bytes).equals(Buffer.from(await bytesOf(core.published().file("date-map"))))).toBe(true);
  });

  it("at every block, each file's ETag is the manifest's etag and the etag of its bytes read whole", async () => {
    const from = core.published().latest!.manifest.height + 1;
    await follow(core, from, from + 12, async (h) => {
      const manifest = (await request(`${base}/manifest`)).json;
      expect(manifest.height).toBe(h);
      expect(Object.keys(manifest).filter((k) => ["commitments", "nullifiers", "date-map"].includes(k))).toEqual(["commitments", "nullifiers", "date-map"]);
      for (const name of ["commitments", "nullifiers", "date-map"]) {
        const file = await request(`${base}/file/${name}`);
        const etag = fileEtag({ genesis: model.genesis, era: 0, module: "mod-shielded", name }, sha256(file.bytes));
        expect([file.status, file.headers.get("etag"), manifest[name].etag], `${name} at ${h}`).toEqual([200, `"${etag}"`, etag]);
      }
    });
  });
});
