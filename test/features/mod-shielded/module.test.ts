import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { MOD_SHIELDED, modShielded } from "../../../src/features/mod-shielded/mod-shielded.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { IPIR_SP_1, requestsPerTable } from "../../../src/private-sync/tables/index.js";
import { inMemoryBlock } from "../../../src/runner/in-memory-source.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { standInRequest } from "../../private-sync/tables/stand-in.js";
import { expectedDateMap, sha256, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ALL_NAMES, ChainModel, ModelSubmodule } from "../../private-sync/tables/module/model.js";
import { CALL_WARNING, PICKED, PROBE_WARNING, ReportingEngine } from "../../private-sync/tables/module/reporting-engine.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { cursorReaches, manifestReaches, type Run, standInShielded, startRun, TEST_GLOBAL_TTL } from "./harness.js";

/**
 * `mod-shielded` in the process, on both backends, over the in-memory chain and test submodules: a generation per
 * block, published whole; its routes through the module API's listener, at the latest height and at the past heights
 * of its window; an absent submodule's names answering 404; the `generations` topic; and its refusals at a start.
 */

const CHUNKS = { commitments: 2000, nullifiers: 2000, paths: 8 };
const HEAD = 40;

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

async function get(url: string, init: RequestInit = {}): Promise<{ status: number; bytes: Uint8Array; json: any; headers: Headers }> {
  const response = await fetch(url, init);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    json = undefined;
  }
  return { status: response.status, bytes, json, headers: response.headers };
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Whether `error` or one of its causes has a message matching `pattern`. */
function caused(error: unknown, pattern: RegExp): boolean {
  for (let at = error, n = 0; at !== undefined && at !== null && n < 10; at = (at as { cause?: unknown }).cause, n++) {
    if (pattern.test(String((at as { message?: unknown }).message))) return true;
  }
  return false;
}

describe.each(PROCESS_BACKENDS)("mod-shielded on $name", (backend) => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  /** What a run served at the head, for the backends' comparison. */
  const served: Record<string, Uint8Array> = {};

  it("publishes a generation per block and serves it: the manifest, its files, a call and a block's masks, at every height of its window", async () => {
    const model = new ChainModel("module");
    const db = await backend.database();
    const engine = new StandInEngine({ profile: IPIR_SP_1 });
    const run: Run = await startRun(db, {
      head: HEAD,
      folder: folder(),
      serve: true,
      module: standInShielded(engine),
      // Started at the head, with a window of 3 heights, so which heights are served is known.
      settings: { chunks: CHUNKS, startWithin: 0, windowHeights: 3, loadedHeights: 1, recentCopies: 0 },
      submodules: [new ModelSubmodule(model, { id: "test-shielded-all", names: ALL_NAMES })],
    });
    try {
      await cursorReaches(run.handle, BigInt(HEAD));
      const origin = run.origin!;
      const manifest = await manifestReaches(origin, HEAD);
      expect(Object.keys(manifest).slice(0, 8)).toEqual(["format", "genesis", "height", "blockHash", "blockTime", "oldestHeight", "globalTtl", "profile"]);
      expect(manifest).toMatchObject({
        genesis: hex(inMemoryBlock(0n).hash),
        blockHash: hex(inMemoryBlock(BigInt(HEAD)).hash),
        blockTime: "2026-01-02T16:00:00Z",
        oldestHeight: HEAD,
        globalTtl: Number(TEST_GLOBAL_TTL),
      });
      expect(Object.keys(manifest).slice(8)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
      for (const name of ["commitments", "nullifiers", "paths"] as const) {
        const file = await get(`${origin}/shielded/file/${name}`);
        expect(file.status, name).toBe(200);
        expect(hex(file.bytes), name).toBe(hex(model.fileBytes(name, HEAD)));
        expect([manifest[name].etag, file.headers.get("etag")]).toEqual([etagOf("mod-shielded", manifest, name, file.bytes), `"${manifest[name].etag}"`]);
        // The same file as of the manifest's height, by the module's own route.
        const atHeight = await get(`${origin}/shielded/${manifest.height}/file/${name}`);
        expect([atHeight.status, hex(atHeight.bytes), atHeight.headers.get("etag")], `${name} as of ${manifest.height}`).toEqual([200, hex(file.bytes), `"${manifest[name].etag}"`]);
        served[name] = file.bytes;
      }
      const dateMap = await get(`${origin}/shielded/file/date-map`);
      expect(hex(dateMap.bytes)).toBe(hex(await expectedDateMap(model, HEAD)));
      served["date-map"] = dateMap.bytes;
      const latest = await get(`${origin}/shielded/manifest`);
      expect(latest.headers.get("etag")).toBe(`"${sha256(latest.bytes)}"`);
      served.manifest = latest.bytes;
      // A wallet's call: a stand-in request for each of the call's requests to the nullifier table.
      const rows = manifest.nullifiers.rows as number;
      const one = standInRequest(IPIR_SP_1, rows, 0);
      const call = Buffer.concat(Array.from({ length: requestsPerTable(IPIR_SP_1, manifest.nullifiers.tables) }, () => one));
      const genesis = manifest.genesis as string;
      const answer = await get(`${origin}/shielded/${HEAD}/query/nullifiers?genesis=${genesis}`, { method: "POST", body: call });
      expect(answer.status).toBe(200);
      expect(answer.bytes.byteLength).toBeGreaterThan(0);
      const masks = await get(`${origin}/shielded/${HEAD}/masks/commitments/0/0?genesis=${genesis}`);
      expect(masks.status).toBe(200);
      expect(masks.bytes.byteLength).toBe(14_848);
      // The window starts at the module's start: a height before it is gone.
      expect((await get(`${origin}/shielded/${HEAD - 1}/manifest`)).json).toMatchObject({ code: "height-gone", latest: HEAD });
      expect((await get(`${origin}/shielded/${HEAD}/manifest`)).bytes).toEqual(latest.bytes);
      // Five blocks more, the last two with outputs and nullifiers: each height's manifest and answer as served when it
      // was the latest.
      const last = HEAD + 5;
      const then = new Map<number, { manifest: Uint8Array; answer: Uint8Array }>([[HEAD, { manifest: latest.bytes, answer: answer.bytes }]]);
      const callAt = (m: Record<string, any>) =>
        Buffer.concat(Array.from({ length: requestsPerTable(IPIR_SP_1, m.nullifiers.tables) }, () => standInRequest(IPIR_SP_1, m.nullifiers.rows as number, 0)));
      for (let h = HEAD + 1; h <= last; h++) {
        run.source.finalize(BigInt(h));
        const m = await manifestReaches(origin, h);
        const bytes = (await get(`${origin}/shielded/manifest`)).bytes;
        const answered = await get(`${origin}/shielded/${h}/query/nullifiers?genesis=${genesis}`, { method: "POST", body: callAt(m) });
        expect(answered.status).toBe(200);
        then.set(h, { manifest: bytes, answer: answered.bytes });
      }
      // `loadedHeights` of 1 and `recentCopies` of 0: no copy of a past height is in memory.
      await expect.poll(() => [...engine.past].filter((b) => b.info().loaded)).toEqual([]);
      expect(engine.past.size).toBeGreaterThan(0);
      // The window is the last 3 heights: the past ones answered as they were, the start's height gone.
      expect(JSON.parse(Buffer.from(then.get(last)!.manifest).toString("utf8")).oldestHeight).toBe(last - 2);
      for (let h = last - 2; h < last; h++) {
        const past = await get(`${origin}/shielded/${h}/manifest`);
        expect(hex(past.bytes), `the manifest of ${h}`).toBe(hex(then.get(h)!.manifest));
        const m = past.json as Record<string, any>;
        const again = await get(`${origin}/shielded/${h}/query/nullifiers?genesis=${genesis}`, { method: "POST", body: callAt(m) });
        expect([again.status, hex(again.bytes)], `the call at ${h}`).toEqual([200, hex(then.get(h)!.answer)]);
        expect((await get(`${origin}/shielded/${h}/masks/commitments/0/0?genesis=${genesis}`)).status, `the masks at ${h}`).toBe(200);
      }
      // The past heights' calls made what they needed again.
      expect(engine.pastMade).toBeGreaterThan(0);
      const gone = await get(`${origin}/shielded/${HEAD}/query/nullifiers?genesis=${genesis}`, { method: "POST", body: call });
      expect([gone.status, gone.json.code, gone.json.latest]).toEqual([410, "height-gone", last]);
      expect((await get(`${origin}/shielded/${HEAD}/masks/commitments/0/0?genesis=${genesis}`)).status).toBe(410);
      expect((await get(`${origin}/shielded/${HEAD}/manifest`)).status).toBe(410);
    } finally {
      await run.handle.stop();
    }
  }, 180_000);

  it("leaves out an absent submodule's names: their file, query and masks routes answer 404", async () => {
    const model = new ChainModel("module absent");
    const db = await backend.database();
    const run = await startRun(db, {
      head: 12,
      folder: folder(),
      serve: true,
      settings: { chunks: CHUNKS },
      submodules: [new ModelSubmodule(model, { id: "test-shielded-nullifiers", names: { nullifiers: ["file", "table"] } })],
    });
    try {
      const origin = run.origin!;
      const manifest = await manifestReaches(origin, 12);
      expect(Object.keys(manifest).filter((k) => !["format", "genesis", "height", "blockHash", "blockTime", "oldestHeight", "globalTtl", "profile"].includes(k))).toEqual(["nullifiers"]);
      for (const [path, method] of [
        ["/file/commitments", "GET"],
        ["/file/date-map", "GET"],
        [`/12/query/commitments?genesis=${manifest.genesis}`, "POST"],
        [`/12/masks/paths/0/0?genesis=${manifest.genesis}`, "GET"],
      ] as const) {
        const got = await get(`${origin}/shielded${path}`, { method, ...(method === "POST" ? { body: new Uint8Array(8) } : {}) });
        expect(got.status, path).toBe(404);
        expect(got.json, path).toMatchObject({ error: { code: "not-found" } });
      }
    } finally {
      await run.handle.stop();
    }
  }, 120_000);

  it("sends each generation's message on shielded.generations, the same bytes to every subscriber", async () => {
    const model = new ChainModel("module topic");
    const db = await backend.database();
    const run = await startRun(db, {
      head: 10,
      folder: folder(),
      serve: true,
      settings: { chunks: CHUNKS },
      submodules: [new ModelSubmodule(model, { id: "test-shielded-all", names: ALL_NAMES })],
    });
    const sockets: WebSocket[] = [];
    try {
      const origin = run.origin!;
      await manifestReaches(origin, 10);
      const frames: string[][] = [[], []];
      for (const i of [0, 1]) {
        const socket = new WebSocket(origin.replace("http", "ws"));
        sockets.push(socket);
        await new Promise((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        });
        socket.on("message", (data) => frames[i]!.push(String(data)));
        socket.send(JSON.stringify({ type: "subscribe", topics: ["shielded.generations"] }));
      }
      while (frames.some((f) => f.length === 0)) await new Promise((resolve) => setTimeout(resolve, 10));
      // A block every time the last one's generation is published, as a chain's blocks come seconds apart.
      for (let h = 11; h <= 16; h++) {
        run.source.finalize(BigInt(h));
        await manifestReaches(origin, h);
      }
      const messages = (): { height: number; entries: Record<string, string> }[] =>
        frames[0]!.flatMap((text) => {
          const frame = JSON.parse(text) as { type: string; messages?: { topic: string; value: { height: number; entries: Record<string, string> } }[] };
          return frame.type === "height" ? frame.messages!.map((m) => m.value) : [];
        });
      const until = Date.now() + 30_000;
      // A generation's message arrives in a later height's frame: the last one waits for a block after it.
      while (!messages().some((m) => m.height === 15) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      // Generations published before the next block's frame (those of the start's catch-up) arrive together in it.
      const got = messages();
      const heights = got.map((m) => m.height);
      expect(heights.filter((h) => h >= 11)).toEqual([11, 12, 13, 14, 15]);
      expect(heights).toEqual(Array.from({ length: heights.length }, (_, i) => heights[0]! + i));
      for (const m of got) {
        const [o0, o1] = model.outputs(m.height);
        expect(m.entries.commitments).toBe(hex(model.fileBytes("commitments", m.height).subarray(o0 * 36, o1 * 36)));
        expect(Object.keys(m.entries)).toEqual(["commitments", "nullifiers"]);
      }
      expect(frames[1]!.slice(1)).toEqual(frames[0]!.slice(1));
    } finally {
      for (const socket of sockets) socket.close();
      await run.handle.stop();
    }
  }, 120_000);

  it("logs its engine's answer backends once at start, and each warning the engine gives with the module's prefix", async () => {
    const model = new ChainModel("module backends");
    const db = await backend.database();
    let engine: ReportingEngine | undefined;
    const module = modShielded(({ onWarning }) => (engine = new ReportingEngine(onWarning))) as ModuleDeclaration;
    const lines: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      const run = await startRun(db, {
        head: 12,
        folder: folder(),
        module,
        settings: { chunks: CHUNKS, startWithin: 0 },
        submodules: [new ModelSubmodule(model, { id: "test-shielded-all", names: ALL_NAMES })],
      });
      try {
        const until = Date.now() + 60_000;
        while (!lines.some((l) => l.startsWith("mod-shielded: serving at"))) {
          if (Date.now() > until) throw new Error(`mod-shielded did not start: ${lines.join(" | ")}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(engine!.probes).toBe(1);
        // The report's lines once; its warning once, as the engine gave it, not again from the report.
        expect(lines.filter((l) => l === `mod-shielded: ${PICKED}`)).toHaveLength(1);
        expect(lines.filter((l) => l === `mod-shielded: ${PROBE_WARNING}`)).toHaveLength(1);
        // A warning of a table while it runs (its GPU failed, the CPU answered).
        engine!.warn(CALL_WARNING);
        expect(lines.filter((l) => l === `mod-shielded: ${CALL_WARNING}`)).toHaveLength(1);
      } finally {
        await run.handle.stop();
      }
    } finally {
      warn.mockRestore();
    }
  }, 120_000);

  it("is refused on a database whose first height is not 0", async () => {
    const db = await backend.database();
    const refused = await startRun(db, { head: 8, start: 5, folder: folder() }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caused(refused, /this database's first height is 5/)).toBe(true);
  }, 120_000);

  afterAll(() => {
    const kept = (globalThis as { modShieldedServed?: Record<string, Record<string, Uint8Array>> }).modShieldedServed ?? {};
    kept[backend.kind] = served;
    (globalThis as { modShieldedServed?: unknown }).modShieldedServed = kept;
  });
});

describe("the two backends", () => {
  it("served byte-equal files, date map and manifests at the head", () => {
    const kept = (globalThis as { modShieldedServed?: Record<string, Record<string, Uint8Array>> }).modShieldedServed ?? {};
    const runs = Object.values(kept);
    if (runs.length < 2) return;
    for (const name of ["commitments", "nullifiers", "paths", "date-map", "manifest"]) expect(hex(runs[1]![name]!), name).toBe(hex(runs[0]![name]!));
  });
});

const { addon, skip } = addonOrSkip();

describe.skipIf(addon !== undefined)(`mod-shielded without the add-on built${skip === "" ? "" : ""}`, () => {
  const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite")!;
  beforeAll(() => backend.start());
  afterAll(() => backend.stop());

  it("refuses to start, with the add-on's message naming the command that builds it", async () => {
    const db = await backend.database();
    const refused = await startRun(db, { head: 3, folder: folder(), module: MOD_SHIELDED }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caused(refused, /npm run build:native/)).toBe(true);
  }, 60_000);
});
