import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { areaOf } from "../windows.js";
import type { ReadHandle } from "../../../../src/db/api.js";
import { RouteError } from "../../../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../../../src/runner/module-api.js";
import { fileEtag } from "../../../../src/private-sync/tables/files/index.js";
import { FILE_CHANGED, type RouteRefusal } from "../../../../src/private-sync/tables/index.js";
import {
  FILE_READ_BYTES,
  fileRoute,
  heightFileRoute,
  heightManifestRoute,
  manifestEtagContext,
  manifestRoute,
  type SyncModuleCore,
} from "../../../../src/private-sync/tables/module/index.js";
import { ALL_DUST_NAMES, DustModel, DustSubmodule, dustFolder, makeDustCore } from "./dust-model.js";
import { bytesOf, expectedDateMap, follow, makeCore, sha256, tempFolder } from "./harness.js";
import { ALL_NAMES, ChainModel, ModelSubmodule } from "./model.js";

/**
 * A sync module's files as of a height (`GET /<module>/<height>/file/<name>`), served by UmbraDB's own listener from the
 * module's state: at every height of the window each file is that height's bytes, size and `etag` (the one that
 * height's manifest names), so a wallet reads every file as of one height; an append-only file at every height of the
 * window, `spends` and `generation-paths` only while their bytes are still that height's, `410 file-changed` after.
 * The height is refused as the height manifest's route refuses it.
 */

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** The committed height the stand-in database's read is at: the core's `X-Umbra-Height`. */
const READ_HEIGHT = 7n;

/** Serves `core`'s manifest and file routes under its area on a free port. */
async function serve(core: SyncModuleCore, module: string): Promise<{ server: ModuleApiServer; base: string }> {
  const routes = new ApiRoutes();
  const registration = routes.open(module);
  const area = areaOf(core.module);
  const binary = [manifestRoute(core, toError), heightManifestRoute(core, toError), fileRoute(core, toError), heightFileRoute(core, toError)];
  for (const route of binary) registration.registry.binaryRoute({ ...route, area });
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: READ_HEIGHT, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, onError: () => undefined });
  const server = await listenModuleApi(api, "127.0.0.1:0");
  return { server, base: `http://127.0.0.1:${server.port}/${area.name}` };
}

interface Got {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
  readonly json: any;
}

async function request(url: string, headers: Record<string, string> = {}): Promise<Got> {
  const response = await fetch(url, { headers });
  const bytes = new Uint8Array(await response.arrayBuffer());
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, bytes, json };
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe("mod-shielded's files as of a height", () => {
  const model = new ChainModel("height files");
  const files = tempFolder();
  const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: files.path });
  let server: ModuleApiServer;
  let base: string;

  beforeAll(async () => {
    ({ server, base } = await serve(core, "mod-shielded"));
  });
  afterAll(async () => {
    await server?.close();
    await core.close();
    files.done();
  });

  /** What `name`'s file held at `height`, by the model. */
  const want = async (name: string, height: number): Promise<Uint8Array> =>
    name === "date-map" ? expectedDateMap(model, height) : model.fileBytes(name as "commitments" | "nullifiers" | "paths", height);

  it("answers 503 not-ready before the start", async () => {
    const got = await request(`${base}/10/file/commitments`);
    expect([got.status, got.json.code]).toEqual([503, "not-ready"]);
  });

  it("serves every file at every height of the window, after every block: that height's bytes, size and etag", async () => {
    core.head(60, 10);
    await core.idle();
    let checked = 0;
    await follow(core, 11, 40, async (latest) => {
      const state = core.published();
      const oldest = state.latest!.manifest.oldestHeight;
      for (let h = oldest; h <= latest; h++) {
        const manifest = state.manifestAt(h)!.manifest;
        for (const name of ["commitments", "nullifiers", "paths", "date-map"]) {
          const got = await request(`${base}/${h}/file/${name}`);
          const bytes = await want(name, h);
          const etag = manifest.names[name]!.etag;
          expect([got.status, hex(got.bytes)], `${name} at ${h} (latest ${latest})`).toEqual([200, hex(bytes)]);
          expect(got.headers.get("etag"), `${name} at ${h}`).toBe(`"${etag}"`);
          expect(fileEtag(manifestEtagContext(manifest, name), sha256(got.bytes))).toBe(etag);
          // Append-only: that height's bytes are the first bytes of the latest file.
          expect(hex((await bytesOf(state.file(name))).subarray(0, bytes.length))).toBe(hex(bytes));
          checked++;
        }
      }
    });
    expect(checked).toBeGreaterThan(1000);
  });

  it("answers ranges as of the height: open, closed, and 416 with that height's size", async () => {
    const state = core.published();
    const h = state.latest!.manifest.oldestHeight + 2;
    const bytes = model.fileBytes("commitments", h);
    const etag = `"${state.manifestAt(h)!.manifest.names.commitments!.etag}"`;
    const open = await request(`${base}/${h}/file/commitments`, { range: "bytes=36-" });
    expect([open.status, open.headers.get("content-range"), open.headers.get("etag"), hex(open.bytes)]).toEqual([206, `bytes 36-${bytes.length - 1}/${bytes.length}`, etag, hex(bytes.subarray(36))]);
    const closed = await request(`${base}/${h}/file/commitments`, { range: "bytes=0-35", "if-match": etag });
    expect([closed.status, closed.headers.get("content-range"), hex(closed.bytes)]).toEqual([206, `bytes 0-35/${bytes.length}`, hex(bytes.subarray(0, 36))]);
    const end = await request(`${base}/${h}/file/commitments`, { range: `bytes=${bytes.length}-` });
    expect([end.status, end.headers.get("content-range")]).toEqual([416, `bytes */${bytes.length}`]);
    // The latest file is longer: its own size, not that height's.
    expect(model.fileBytes("commitments", state.latest!.manifest.height).length).toBeGreaterThan(bytes.length);
  });

  it("refuses the height as the height manifest's route does, and a name that height does not hold", async () => {
    const state = core.published();
    const { height: latest, oldestHeight: oldest } = state.latest!.manifest;
    const ahead = await request(`${base}/${latest + 1}/file/commitments`);
    expect([ahead.status, ahead.json.code, ahead.json.latest, ahead.headers.get("retry-after")]).toEqual([409, "height-ahead", latest, "2"]);
    const gone = await request(`${base}/${oldest - 1}/file/commitments`);
    expect([gone.status, gone.json.code, gone.json.latest, gone.json.manifest]).toEqual([410, "height-gone", latest, `/shielded/${latest}/manifest`]);
    const other = await request(`${base}/${latest}/file/commitments?genesis=${"0".repeat(64)}`);
    expect([other.status, other.json.code]).toEqual([410, "chain-changed"]);
    expect((await request(`${base}/${latest}/file/commitments?genesis=${model.genesis}`)).status).toBe(200);
    for (const name of ["spends", "no-such-name", "spends-chunks"]) {
      const missing = await request(`${base}/${latest}/file/${name}`);
      expect([missing.status, missing.json.error.code], name).toEqual([404, "not-found"]);
    }
  });

  it("carries the core's X-Umbra-Height: the read's committed height, not the path's", async () => {
    const state = core.published();
    const h = state.latest!.manifest.oldestHeight;
    const got = await request(`${base}/${h}/file/nullifiers`);
    expect([got.status, got.headers.get("x-umbra-height")]).toEqual([200, String(READ_HEIGHT)]);
  });

  it("declares the latest file route's limit", () => {
    expect(heightFileRoute(core, toError).maxAnswerBytes).toBe(FILE_READ_BYTES);
    expect(heightFileRoute(core, toError).http).toEqual({ method: "GET", path: "/:height/file/:name" });
  });
});

describe("mod-dust's files as of a height", () => {
  const folders: { done(): void }[] = [];
  afterEach(() => {
    for (const f of folders.splice(0)) f.done();
  });

  it("serves an append-only file at every height of the window; spends and generation-paths only while their bytes are that height's, then 410 file-changed", async () => {
    const model = new DustModel("dust height files", { eras: [5] });
    const folder = dustFolder();
    folders.push(folder);
    const { core } = makeDustCore({ model, submodules: [new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES })], folder: folder.path, startWithin: 1000 });
    const { server, base } = await serve(core, "mod-dust");
    try {
      core.head(60);
      const kinds = { served: 0, changed: 0 };
      await follow(core, 0, 40, async (latest) => {
        const state = core.published();
        if (state.latest === undefined) return;
        const oldest = state.latest.manifest.oldestHeight;
        for (let h = oldest; h <= latest; h++) {
          const manifest = state.manifestAt(h)!.manifest;
          for (const name of ["spends", "spends-chunks", "paths", "first-coins", "first-coins-changes", "generation-paths"] as const) {
            const got = await request(`${base}/${h}/file/${name}`);
            const bytes = model.fileBytes(name, 5, h);
            const still = hex(bytes) === hex(model.fileBytes(name, 5, latest));
            const rewritten = name === "spends" || name === "generation-paths";
            if (rewritten && !still) {
              // Its bytes of that height are not kept: the latest height named, to read every file as of it.
              expect([got.status, got.json.code, got.json.latest, got.json.manifest], `${name} at ${h} (latest ${latest})`).toEqual([
                FILE_CHANGED.status,
                "file-changed",
                latest,
                `/dust/${latest}/manifest`,
              ]);
              kinds.changed++;
              continue;
            }
            const etag = fileEtag(manifestEtagContext(manifest, name), sha256(bytes));
            expect([got.status, hex(got.bytes), got.headers.get("etag")], `${name} at ${h} (latest ${latest})`).toEqual([200, hex(bytes), `"${etag}"`]);
            if (name !== "spends-chunks") expect(manifest.names[name]!.etag).toBe(etag);
            kinds.served++;
          }
        }
      });
      expect(kinds.changed).toBeGreaterThan(10);
      expect(kinds.served).toBeGreaterThan(1000);
    } finally {
      await server.close();
      await core.close();
    }
  });

  it("a file taken as of a height before a block is published reads that height's bytes after it", async () => {
    const model = new DustModel("dust height files during a block", { eras: [5] });
    const folder = dustFolder();
    folders.push(folder);
    const { core } = makeDustCore({ model, submodules: [new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES })], folder: folder.path, startWithin: 1000 });
    try {
      core.head(60);
      await follow(core, 0, 20);
      const state = core.published();
      const taken = ["paths", "first-coins", "spends-chunks", "spends", "generation-paths"].map((name) => [name, state.fileAt(name, 19)] as const);
      // The next blocks are published while the answers are under way.
      core.tell(25);
      const read = await Promise.all(
        taken.map(async ([name, at]) => {
          if (at === undefined || "changed" in at) return [name, "changed"] as const;
          return [name, hex(await at.file.read(0, at.file.size))] as const;
        }),
      );
      await core.idle();
      expect(core.published().latest!.manifest.height).toBe(25);
      for (const [name, got] of read) {
        if (got === "changed") expect(["spends", "generation-paths"], name).toContain(name);
        else expect(got, name).toBe(hex(model.fileBytes(name as "paths", 5, 19)));
      }
    } finally {
      await core.close();
    }
  });
});
