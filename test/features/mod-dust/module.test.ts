import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { HeldEras } from "../../../src/features/mod-dust/era.js";
import { modDust } from "../../../src/features/mod-dust/mod-dust.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { DateMapWriter, decodeDateMap } from "../../../src/private-sync/tables/files/index.js";
import { IPIR_SP_1, requestsPerTable } from "../../../src/private-sync/tables/index.js";
import { inMemoryBlock } from "../../../src/runner/in-memory-source.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { standInRequest } from "../../private-sync/tables/stand-in.js";
import { sha256 } from "../../private-sync/tables/module/harness.js";
import { ALL_DUST_NAMES, DustModel, DustSubmodule, dustFolder } from "../../private-sync/tables/module/dust-model.js";
import { CALL_WARNING, PICKED, PROBE_WARNING, ReportingEngine } from "../../private-sync/tables/module/reporting-engine.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { blockSeconds, cursorReaches, get, hex, manifestReaches, type Run, standInDust, startRun, TEST_DUST, TEST_GLOBAL_TTL } from "./harness.js";

/**
 * `mod-dust` in the process, on both backends, over an in-memory chain that changes from ledger 8 to 9 at a chosen
 * height and test submodules over the Dust test chain: nothing served before ledger 9; a generation per block from the
 * era's first block, its files, date map and manifest counted from there; its routes through the module API's
 * listener, `era-changed` below the era; absent submodules' names answering 404; the `generations` topic; the Dust
 * parameters; a database whose stored blocks begin above the era; a new era through the module's era seam; a folder
 * that holds what the module does not own.
 */

const CHUNKS = { paths: 8, "first-coins": 2000, "generation-paths": 8 };
const FORK = 10;
const FILES = ["spends", "spends-chunks", "paths", "first-coins", "first-coins-changes", "generation-paths"] as const;

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = dustFolder();
  folders.push(f);
  return f.path;
};

/** The date map of the era beginning at `era`, at `height`: a writer fed its blocks, the stored times, the model's counts. */
function expectedDateMap(model: DustModel, era: number, height: number): Uint8Array {
  const writer = new DateMapWriter();
  const parts: Uint8Array[] = [];
  for (let h = era; h <= height; h++) {
    const before = model.state(era, h - 1);
    const step = writer.block(blockSeconds(h), [before.spends.length, before.coins.length]);
    parts.push(step.bytes);
    step.commit();
  }
  return Buffer.concat(parts);
}

/** A call to `name`'s tables at the manifest's height: the stand-in's request for row 0, as many as a call holds. */
function callOf(manifest: Record<string, any>, name: string) {
  const entry = manifest[name];
  return Buffer.concat(Array.from({ length: requestsPerTable(IPIR_SP_1, entry.tables) }, () => standInRequest(IPIR_SP_1, entry.rows as number, 0)));
}

/** Checks every file and the date map served at the latest height against the model's era `era`. */
async function expectFiles(origin: string, model: DustModel, era: number, height: number, manifest: Record<string, any>): Promise<Record<string, Uint8Array>> {
  const served: Record<string, Uint8Array> = {};
  for (const name of FILES) {
    const file = await get(`${origin}/dust/file/${name}`);
    expect(file.status, name).toBe(200);
    expect(hex(file.bytes), `${name} at ${height}`).toBe(hex(model.fileBytes(name, era, height)));
    // Every file's ETag is its etag, of its bytes, the manifest's genesis and era, the module and its name; no manifest
    // entry names the tag of spends-chunks.
    const etag = etagOf("mod-dust", manifest, name, file.bytes);
    expect(file.headers.get("etag"), name).toBe(`"${etag}"`);
    if (name !== "spends-chunks") expect(manifest[name].etag, name).toBe(etag);
    else expect(manifest[name], name).toBeUndefined();
    // The same file as of the manifest's height, by the module's own route.
    const atHeight = await get(`${origin}/dust/${manifest.height}/file/${name}`);
    expect([atHeight.status, hex(atHeight.bytes), atHeight.headers.get("etag")], `${name} as of ${manifest.height}`).toEqual([200, hex(file.bytes), `"${etag}"`]);
    served[name] = file.bytes;
  }
  const dateMap = await get(`${origin}/dust/file/date-map`);
  expect(hex(dateMap.bytes), `the date map at ${height}`).toBe(hex(expectedDateMap(model, era, height)));
  served["date-map"] = dateMap.bytes;
  return served;
}

describe.each(PROCESS_BACKENDS)("mod-dust on $name", (backend) => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  /** What a run served at its last height, for the backends' comparison. */
  const served: Record<string, Uint8Array> = {};

  it("serves nothing before ledger 9, then a generation per block from the era's first block, with its routes", async () => {
    const model = new DustModel("module", { eras: [FORK] });
    const sub = new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES });
    const path = folder();
    const db = await backend.database();
    const engine = new StandInEngine({ profile: IPIR_SP_1 });
    const run: Run = await startRun(db, {
      head: FORK - 1,
      fork: FORK,
      folder: path,
      serve: true,
      module: standInDust({}, engine),
      // Within the distance from the first block: it follows from there, so the era's first block is published.
      settings: { chunks: CHUNKS, startWithin: 1000, windowHeights: 3, loadedHeights: 1, recentCopies: 0 },
      submodules: [sub],
    });
    try {
      const origin = run.origin!;
      await cursorReaches(run.handle, BigInt(FORK - 1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      // Ledger 8: not ready on every route, no builder called, no file in the folder.
      expect((await get(`${origin}/dust/manifest`)).json).toMatchObject({ code: "not-ready", latest: null });
      expect((await get(`${origin}/dust/${FORK - 1}/manifest`)).status).toBe(503);
      expect((await get(`${origin}/dust/file/spends`)).status).toBe(503);
      expect(sub.starts).toEqual([]);
      expect(existsSync(path) ? readdirSync(path) : []).toEqual([]);

      // The era's first block: the first manifest, its files holding that block's rows alone.
      run.source.finalize(BigInt(FORK));
      const first = await manifestReaches(origin, FORK);
      expect(Object.keys(first).slice(0, 10)).toEqual(["format", "genesis", "height", "blockHash", "blockTime", "oldestHeight", "globalTtl", "eraFirstHeight", "parameters", "profile"]);
      expect(first).toMatchObject({
        genesis: hex(inMemoryBlock(0n).hash),
        blockHash: hex(inMemoryBlock(BigInt(FORK)).hash),
        oldestHeight: FORK,
        eraFirstHeight: FORK,
        globalTtl: Number(TEST_GLOBAL_TTL),
        parameters: { nightDustRatio: String(TEST_DUST.nightDustRatio), generationDecayRate: String(TEST_DUST.generationDecayRate), dustGracePeriodSeconds: String(TEST_DUST.dustGracePeriodSeconds) },
      });
      expect(Object.keys(first).slice(10)).toEqual(["spends", "paths", "first-coins", "first-coins-changes", "generation-paths", "date-map"]);
      expect(sub.starts.map(({ height, first: f }) => [height, f])).toEqual([[FORK, FORK]]);
      expect(readdirSync(path)).toEqual([`era-${FORK}`]);
      await expectFiles(origin, model, FORK, FORK, first);
      const map = decodeDateMap((await get(`${origin}/dust/file/date-map`)).bytes);
      expect([map.t0, map.pointers[0]]).toEqual([blockSeconds(FORK), [0, 0]]);

      // Later heights: the files from the era's first block on; the window the last 3 heights.
      const last = FORK + 6;
      for (let h = FORK + 1; h <= last; h++) {
        run.source.finalize(BigInt(h));
        await manifestReaches(origin, h);
      }
      // `loadedHeights` of 1 and `recentCopies` of 0: no copy of a past height is in memory.
      await expect.poll(() => [...engine.past].filter((b) => b.info().loaded)).toEqual([]);
      expect(engine.past.size).toBeGreaterThan(0);
      const latest = await get(`${origin}/dust/manifest`);
      const manifest = latest.json as Record<string, any>;
      expect([manifest.height, manifest.eraFirstHeight, manifest.oldestHeight]).toEqual([last, FORK, last - 2]);
      expect(latest.headers.get("etag")).toBe(`"${sha256(latest.bytes)}"`);
      Object.assign(served, await expectFiles(origin, model, FORK, last, manifest), { manifest: latest.bytes });
      const genesis = manifest.genesis as string;
      const answer = await get(`${origin}/dust/${last}/query/first-coins?genesis=${genesis}`, { method: "POST", body: callOf(manifest, "first-coins") });
      expect(answer.status).toBe(200);
      expect(answer.bytes.byteLength).toBeGreaterThan(0);
      expect((await get(`${origin}/dust/${last}/masks/generation-paths/0/0?genesis=${genesis}`)).status).toBe(200);
      expect((await get(`${origin}/dust/${last - 2}/masks/paths/0/0?genesis=${genesis}`)).status).toBe(200);
      // Below the era: era-changed, naming the latest; inside the era but out of the window: height-gone.
      for (const asked of [
        get(`${origin}/dust/${FORK - 1}/manifest`),
        get(`${origin}/dust/${FORK - 1}/query/first-coins?genesis=${genesis}`, { method: "POST", body: callOf(manifest, "first-coins") }),
        get(`${origin}/dust/${FORK - 1}/masks/paths/0/0?genesis=${genesis}`),
      ]) {
        const refused = await asked;
        expect([refused.status, refused.json]).toEqual([410, { code: "era-changed", message: expect.any(String), latest: last, manifest: `/dust/${last}/manifest` }]);
      }
      expect((await get(`${origin}/dust/${FORK}/manifest`)).json).toMatchObject({ code: "height-gone", latest: last });
      // mod-dust alone: mod-shielded's routes are the core's 404.
      expect((await get(`${origin}/shielded/manifest`)).status).toBe(404);
    } finally {
      await run.handle.stop();
    }
  }, 180_000);

  it("leaves out an absent submodule's names, their file, query and masks routes answering 404", async () => {
    const model = new DustModel("module absent", { eras: [0] });
    const db = await backend.database();
    // Without the first-coins submodule: the map, its change log, generation-paths and the date map are absent.
    const noCoins = await startRun(db, {
      head: 8,
      fork: 0,
      folder: folder(),
      serve: true,
      settings: { chunks: CHUNKS },
      submodules: [
        new DustSubmodule(model, { id: "test-dust-spends", names: { spends: ["file"] } }),
        new DustSubmodule(model, { id: "test-dust-paths", names: { paths: ["file", "table"] } }),
      ],
    });
    try {
      const origin = noCoins.origin!;
      const manifest = await manifestReaches(origin, 8);
      expect(Object.keys(manifest).slice(10)).toEqual(["spends", "paths"]);
      for (const name of ["spends", "spends-chunks", "paths"]) expect((await get(`${origin}/dust/file/${name}`)).status, name).toBe(200);
      for (const [route, method] of [
        ["/file/first-coins", "GET"],
        ["/file/first-coins-changes", "GET"],
        ["/file/generation-paths", "GET"],
        ["/file/date-map", "GET"],
        [`/8/query/first-coins?genesis=${manifest.genesis}`, "POST"],
        [`/8/masks/generation-paths/0/0?genesis=${manifest.genesis}`, "GET"],
      ] as const) {
        const got = await get(`${origin}/dust${route}`, { method, ...(method === "POST" ? { body: new Uint8Array(8) } : {}) });
        expect(got.status, route).toBe(404);
        expect(got.json, route).toMatchObject({ error: { code: "not-found" } });
      }
    } finally {
      await noCoins.handle.stop();
    }
    // Without the spends submodule: spends, its index and the date map are absent; the rest is served.
    const noSpends = await startRun(await backend.database(), {
      head: 8,
      fork: 0,
      folder: folder(),
      serve: true,
      settings: { chunks: CHUNKS },
      submodules: [
        new DustSubmodule(model, { id: "test-dust-first-coins", names: { "first-coins": ["file", "table"], "first-coins-changes": ["file"] } }),
        new DustSubmodule(model, { id: "test-dust-paths", names: { paths: ["file", "table"], "generation-paths": ["file", "table"] } }),
      ],
    });
    try {
      const origin = noSpends.origin!;
      const manifest = await manifestReaches(origin, 8);
      expect(Object.keys(manifest).slice(10)).toEqual(["paths", "first-coins", "first-coins-changes", "generation-paths"]);
      for (const name of ["spends", "spends-chunks", "date-map"]) expect((await get(`${origin}/dust/file/${name}`)).status, name).toBe(404);
      for (const name of ["paths", "first-coins", "first-coins-changes", "generation-paths"]) expect((await get(`${origin}/dust/file/${name}`)).status, name).toBe(200);
    } finally {
      await noSpends.handle.stop();
    }
  }, 180_000);

  it("sends each generation's message on dust.generations: the block's spends, first coins and changes", async () => {
    const model = new DustModel("module topic", { eras: [2] });
    const db = await backend.database();
    const run = await startRun(db, {
      head: 10,
      fork: 2,
      folder: folder(),
      serve: true,
      settings: { chunks: CHUNKS },
      submodules: [new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES })],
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
        socket.send(JSON.stringify({ type: "subscribe", topics: ["dust.generations"] }));
      }
      while (frames.some((f) => f.length === 0)) await new Promise((resolve) => setTimeout(resolve, 10));
      for (let h = 11; h <= 18; h++) {
        run.source.finalize(BigInt(h));
        await manifestReaches(origin, h);
      }
      const messages = (): { height: number; entries: Record<string, string> }[] =>
        frames[0]!.flatMap((text) => {
          const frame = JSON.parse(text) as { type: string; messages?: { topic: string; value: { height: number; entries: Record<string, string> } }[] };
          return frame.type === "height" ? frame.messages!.map((m) => m.value) : [];
        });
      const until = Date.now() + 30_000;
      while (!messages().some((m) => m.height === 17) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      const got = messages().filter((m) => m.height >= 11);
      expect(got.map((m) => m.height)).toEqual([11, 12, 13, 14, 15, 16, 17]);
      for (const m of got) {
        const before = model.state(2, m.height - 1);
        expect(Object.keys(m.entries)).toEqual(["spends", "first-coins", "first-coins-changes"]);
        expect(m.entries.spends, `spends at ${m.height}`).toBe(hex(model.spendMessage(2, m.height)));
        expect(m.entries["first-coins"]).toBe(hex(model.mapFile(2, m.height).subarray(before.coins.length * 4)));
        expect(m.entries["first-coins-changes"]).toBe(hex(model.changesFile(2, m.height).subarray(before.changes.length * 8)));
      }
      expect(frames[1]!.slice(1)).toEqual(frames[0]!.slice(1));
    } finally {
      for (const socket of sockets) socket.close();
      await run.handle.stop();
    }
  }, 120_000);

  it("writes the Dust parameters in force at each height, and the new ones after a change", async () => {
    const model = new DustModel("module parameters", { eras: [0] });
    const changed = { nightDustRatio: 6_000_000_000n, generationDecayRate: 9_000n, dustGracePeriodSeconds: 7_200n };
    const run = await startRun(await backend.database(), {
      head: 5,
      fork: 0,
      folder: folder(),
      serve: true,
      change: { at: 7, dust: changed },
      settings: { chunks: CHUNKS, startWithin: 0 },
      submodules: [new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES })],
    });
    try {
      const origin = run.origin!;
      const parameters: Record<number, unknown> = {};
      for (let h = 5; h <= 8; h++) {
        if (h > 5) run.source.finalize(BigInt(h));
        parameters[h] = (await manifestReaches(origin, h)).parameters;
      }
      const text = (d: typeof changed) => ({ nightDustRatio: String(d.nightDustRatio), generationDecayRate: String(d.generationDecayRate), dustGracePeriodSeconds: String(d.dustGracePeriodSeconds) });
      expect(parameters).toEqual({ 5: text(TEST_DUST), 6: text(TEST_DUST), 7: text(changed), 8: text(changed) });
    } finally {
      await run.handle.stop();
    }
  }, 120_000);

  it("serves nothing on a database whose stored blocks begin above the era's first block, and logs both", async () => {
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      warned.push(String(line));
    });
    const model = new DustModel("module mid-chain", { eras: [0] });
    const sub = new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES });
    const run = await startRun(await backend.database(), { head: 8, start: 5, fork: 0, folder: folder(), serve: true, settings: { startWithin: 1000 }, submodules: [sub] });
    try {
      await cursorReaches(run.handle, 8n);
      const until = Date.now() + 10_000;
      while (!warned.some((line) => line.includes("the stored blocks begin at 5")) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(warned.filter((line) => line.includes("the stored blocks begin at 5, and the ledger era may begin before them"))).toHaveLength(1);
      expect((await get(`${run.origin!}/dust/manifest`)).json).toMatchObject({ code: "not-ready" });
      expect(sub.starts).toEqual([]);
    } finally {
      await run.handle.stop();
      spy.mockRestore();
    }
  }, 120_000);

  it("refuses to start on a folder that holds what it does not own, removes nothing, and starts once it is gone", async () => {
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      warned.push(String(line));
    });
    const model = new DustModel("module folder", { eras: [FORK] });
    const sub = new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES });
    const path = folder();
    // An earlier era's folder, which the module owns, and an operator's file, which it does not.
    mkdirSync(join(path, "era-3", "test-dust-all"), { recursive: true });
    writeFileSync(join(path, "notes.txt"), "the operator's");
    const refusal = `mod-dust does not start on the folder ${path}, which is not its own`;
    const run = await startRun(await backend.database(), {
      head: FORK,
      fork: FORK,
      folder: path,
      serve: true,
      settings: { chunks: CHUNKS, startWithin: 1000 },
      submodules: [sub],
    });
    try {
      const origin = run.origin!;
      await cursorReaches(run.handle, BigInt(FORK));
      const until = Date.now() + 30_000;
      while (!warned.some((line) => line.includes(refusal)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(warned.find((line) => line.includes(refusal))).toContain("(a folder per ledger era, era-<first block>): notes.txt");
      expect((await get(`${origin}/dust/manifest`)).json).toMatchObject({ code: "not-ready" });
      expect(sub.starts).toEqual([]);
      expect(readdirSync(path).sort()).toEqual(["era-3", "notes.txt"]);

      // The file moved away: the next block starts it, in the era's folder, the earlier era's removed.
      rmSync(join(path, "notes.txt"));
      run.source.finalize(BigInt(FORK + 1));
      const manifest = await manifestReaches(origin, FORK + 1);
      expect(manifest.eraFirstHeight).toBe(FORK);
      // One start, at the committed height the next block's callbacks told: the era's first block or the next.
      expect(sub.starts.map(({ first }) => first)).toEqual([FORK]);
      expect(sub.starts[0]!.height).toBeGreaterThanOrEqual(FORK);
      expect(readdirSync(path)).toEqual([`era-${FORK}`]);
    } finally {
      await run.handle.stop();
      spy.mockRestore();
    }
  }, 120_000);

  it("logs its engine's answer backends once at start, and each warning the engine gives with the module's prefix", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    let engine: ReportingEngine | undefined;
    const module = modDust(({ onWarning }) => (engine = new ReportingEngine(onWarning))) as ModuleDeclaration;
    const model = new DustModel("module backends", { eras: [0] });
    const sub = new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES });
    const run = await startRun(await backend.database(), {
      head: 4,
      fork: 0,
      folder: folder(),
      module,
      settings: { chunks: CHUNKS, startWithin: 1000 },
      submodules: [sub],
    });
    try {
      const until = Date.now() + 60_000;
      while (!lines.some((l) => l.startsWith("mod-dust: serving at"))) {
        if (Date.now() > until) throw new Error(`mod-dust did not start: ${lines.join(" | ")}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(engine!.probes).toBe(1);
      // The report's lines once; its warning once, as the engine gave it, not again from the report.
      expect(lines.filter((l) => l === `mod-dust: ${PICKED}`)).toHaveLength(1);
      expect(lines.filter((l) => l === `mod-dust: ${PROBE_WARNING}`)).toHaveLength(1);
      // A warning of a table while it runs (its GPU failed, the CPU answered).
      engine!.warn(CALL_WARNING);
      expect(lines.filter((l) => l === `mod-dust: ${CALL_WARNING}`)).toHaveLength(1);
    } finally {
      await run.handle.stop();
      spy.mockRestore();
    }
  }, 120_000);

  it("starts again at a new era given by its era seam, in the new era's folder, with a window of one height", async () => {
    const second = 16;
    const model = new DustModel("module two eras", { eras: [FORK, second] });
    const sub = new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES });
    const held = new HeldEras();
    // The era seam: the helper's eras, with a second era from `second`, which no recorded chain has.
    const eras = { compute: held.compute.bind(held), at: async (h: number, read: never) => ({ ...(await held.at(h, read)), ...(h >= second ? { eraStart: second } : {}) }) };
    const path = folder();
    const run = await startRun(await backend.database(), {
      head: second - 1,
      fork: FORK,
      folder: path,
      serve: true,
      module: standInDust({ eras: () => eras }),
      settings: { chunks: CHUNKS, startWithin: 1000 },
      submodules: [sub],
    });
    try {
      const origin = run.origin!;
      await manifestReaches(origin, second - 1);
      expect(readdirSync(path)).toEqual([`era-${FORK}`]);
      run.source.finalize(BigInt(second));
      const manifest = await manifestReaches(origin, second);
      expect([manifest.eraFirstHeight, manifest.oldestHeight]).toEqual([second, second]);
      await expectFiles(origin, model, second, second, manifest);
      // The first start at a committed height of the first era (blocks commit faster than the module works), the second
      // at the new era's first block.
      expect(sub.starts.map(({ first }) => first)).toEqual([FORK, second]);
      expect(sub.starts[0]!.height).toBeGreaterThanOrEqual(FORK);
      expect(sub.starts[1]!.height).toBe(second);
      // The earlier era's folder is removed; a height of it is era-changed.
      expect(readdirSync(path)).toEqual([`era-${second}`]);
      expect(readdirSync(join(path, `era-${second}`))).toEqual(expect.arrayContaining(["date-map", "module.json", "test-dust-all"]));
      expect((await get(`${origin}/dust/${second - 1}/manifest`)).json).toMatchObject({ code: "era-changed", latest: second });
      run.source.finalize(BigInt(second + 2));
      const later = await manifestReaches(origin, second + 2);
      await expectFiles(origin, model, second, second + 2, later);
    } finally {
      await run.handle.stop();
    }
  }, 120_000);

  afterAll(() => {
    const kept = (globalThis as { modDustServed?: Record<string, Record<string, Uint8Array>> }).modDustServed ?? {};
    kept[backend.kind] = served;
    (globalThis as { modDustServed?: unknown }).modDustServed = kept;
  });
});

describe("the two backends", () => {
  it("served byte-equal files, date map and manifests at the last height", (context) => {
    const kept = (globalThis as { modDustServed?: Record<string, Record<string, Uint8Array>> }).modDustServed ?? {};
    const runs = Object.values(kept);
    // With one backend run (`UMBRADB_PROCESS_BACKENDS`, or a filter) nothing is compared: reported as skipped.
    if (runs.length < 2) context.skip(`${runs.length} backend ran; the comparison needs two`);
    for (const name of [...FILES, "date-map", "manifest"]) expect(hex(runs[1]![name]!), name).toBe(hex(runs[0]![name]!));
  });
});
