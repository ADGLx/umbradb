import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { type FileIo, fileEtag, nodeFileIo } from "../../../../src/private-sync/tables/files/index.js";
import { HeightLeft, namedTable, parseManifest, placeRecord, queryNames, requestsPerTable, tablesOf } from "../../../../src/private-sync/tables/index.js";
import {
  blockTimeText,
  lastHeights,
  manifestEtagContext,
  MODULE_RECORD,
  MODULE_RECORD_FORMAT,
  readModuleRecord,
  writeModuleRecord,
} from "../../../../src/private-sync/tables/module/index.js";
import { deferred } from "../follow/harness.js";
import { standInRequest } from "../stand-in.js";
import { bytesOf, ChainModel, expectedDateMap, follow, makeCore, sha256, tempFolder } from "./harness.js";
import { ALL_NAMES, ModelSubmodule, TEST_PROFILE } from "./model.js";

/**
 * A sync module's core over the stand-in engine and test submodules: a start within the distance of the head, a
 * generation published at every height with its manifest, files and tables of that height, the state replaced in one
 * turn, absent names, failures, the module's record, the date map, and the window of past heights: the follower's, its
 * manifests kept and its heights answered as they were.
 */

const folders: { done(): void }[] = [];
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};
afterEach(() => {
  for (const f of folders.splice(0)) f.done();
});

const NAMES = ["commitments", "nullifiers", "paths"] as const;

/** The window's length: the module's default, 20 heights. */
const WINDOW = 20;

/**
 * File operations whose reads a test can hold: `hold(read)` starts `read` with the next disk read held until
 * `release()`, as a slow disk would hold a wallet's range read.
 */
function heldReads(): { readonly io: FileIo; hold<T>(read: () => Promise<T>): Promise<T>; release(): void } {
  let gate: ReturnType<typeof deferred<void>> | undefined;
  const io: FileIo = {
    ...nodeFileIo,
    async open(path, mode) {
      const file = await nodeFileIo.open(path, mode);
      return {
        ...file,
        read: async (position, length) => {
          const waiting = gate;
          gate = undefined;
          await waiting?.promise;
          return file.read(position, length);
        },
        write: (position, bytes) => file.write(position, bytes),
        truncate: (length) => file.truncate(length),
        sync: () => file.sync(),
        close: () => file.close(),
      };
    },
  };
  let held: ReturnType<typeof deferred<void>> | undefined;
  return {
    io,
    hold: (read) => {
      held = deferred();
      gate = held;
      return read();
    },
    release: () => held?.resolve(),
  };
}

/**
 * Writes the records under `folder` as the build before format 2 wrote them: the module's record of format 1, and each
 * public file's record of format 1 with its content hash under `etag`, the data files as they are. Gives the records'
 * paths, relative to `folder`.
 */
function asFormat1(folder: string): string[] {
  const paths: string[] = [];
  const visit = (relative: string): void => {
    for (const entry of readdirSync(join(folder, relative), { withFileTypes: true })) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.name.endsWith(".json")) {
        const record = JSON.parse(readFileSync(join(folder, path), "utf8")) as Record<string, unknown>;
        expect(record.format).toBe(2);
        if (path === MODULE_RECORD) {
          writeFileSync(join(folder, path), JSON.stringify({ ...record, format: 1 }));
        } else {
          const old = Object.fromEntries(Object.entries(record).map(([key, value]) => (key === "contentHash" ? ["etag", value] : [key, key === "format" ? 1 : value])));
          writeFileSync(join(folder, path), `${JSON.stringify(old)}\n`);
        }
        paths.push(path);
      }
    }
  };
  visit("");
  return paths;
}

/** A call of one table of `name` at the height `manifest` names: the stand-in's request for `row`, as many as a call holds. */
function callOf(manifest: { readonly names: Readonly<Record<string, { readonly rows?: number; readonly tables?: number } | undefined>> }, name: string, row = 0): Uint8Array {
  const entry = manifest.names[name]!;
  const one = standInRequest(TEST_PROFILE, entry.rows!, row);
  return Buffer.concat(Array.from({ length: requestsPerTable(TEST_PROFILE, entry.tables!) }, () => one));
}

/**
 * Checks the state the core serves at `height` against the model; the module started at `start`, so its window is
 * `start` to `height`, at most its last 20 heights.
 */
async function expectGeneration(core: ReturnType<typeof makeCore>["core"], model: ChainModel, height: number, start = height): Promise<void> {
  const oldest = Math.max(start, height - WINDOW + 1);
  const state = core.published();
  const published = state.latest!;
  const m = published.manifest;
  expect(m.height).toBe(height);
  expect(m.blockHash).toBe((await model.chain().block(height, null as never)).hash);
  expect(m.blockTime).toBe(blockTimeText((await model.chain().block(height, null as never)).time));
  expect(m.oldestHeight).toBe(oldest);
  expect(m.globalTtl).toBe(1_209_600);
  expect(parseManifest("mod-shielded", new TextDecoder().decode(published.bytes), [TEST_PROFILE])).toEqual(m);
  expect(published.etag).toBe(sha256(published.bytes));
  for (const name of NAMES) {
    const bytes = await bytesOf(state.file(name));
    expect(Buffer.from(bytes).equals(Buffer.from(model.fileBytes(name, height))), `${name}'s file at ${height}`).toBe(true);
    // The manifest's etag and the file's: of the file's bytes, the manifest's genesis, era 0, the module and the name.
    const etag = fileEtag({ genesis: model.genesis, era: 0, module: "mod-shielded", name }, sha256(bytes));
    expect([m.names[name]!.etag, state.file(name)!.etag, fileEtag(manifestEtagContext(m, name), sha256(bytes))]).toEqual([etag, etag, etag]);
  }
  expect(m.names.commitments!.entries).toBe(model.outputsBefore(height + 1));
  expect(m.names.nullifiers!.entries).toBe(model.nullifiersBefore(height + 1));
  expect(m.names.paths!.root).toBe(model.roots(model.outputsBefore(height + 1)).root);
  for (const name of NAMES) {
    const view = core.follower!.view(name);
    expect({ tables: m.names[name]!.tables, rows: m.names[name]!.rows, cols: m.names[name]!.cols }).toEqual({ tables: view.tables, rows: view.rows, cols: view.cols });
    expect(view.height).toBe(height);
  }
  expect(tablesOf(m, "paths").records).toBe(Math.ceil(model.outputsBefore(height + 1) / 256));
}

describe("a sync module's start", () => {
  it("waits for a head, starts once a committed height is within the distance, and answers not-ready before", async () => {
    const model = new ChainModel("start");
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    const { core } = makeCore({ model, submodules: [sub], folder: folder(), startWithin: 10 });
    core.tell(5);
    await core.idle();
    expect(core.report().state).toBe("waiting");
    core.head(30, 19);
    await core.idle();
    expect(sub.starts).toBe(0);
    expect(core.published().latest).toBeUndefined();
    expect(core.published().served.latest).toBeUndefined();
    core.tell(20);
    await core.idle();
    expect(sub.starts).toBe(1);
    expect(core.report()).toMatchObject({ state: "serving", head: 30, committed: 20, published: { height: 20, oldest: 20 } });
    await expectGeneration(core, model, 20);
    // The start's height has no message: a wallet reads the files.
    expect(core.messagesFor(21)).toEqual([]);
    await core.close();
    expect(sub.closed).toBe(1);
    expect(core.published().latest).toBeUndefined();
  });

  it("a close asked while the start builds waits for it, then stops what it started", async () => {
    const model = new ChainModel("close while starting");
    const gate = deferred<void>();
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    const { core } = makeCore({ model, submodules: [sub], folder: folder(), engineOptions: { buildHook: () => gate.promise } });
    core.head(20, 10);
    while (core.report().state !== "starting") await new Promise((resolve) => setImmediate(resolve));
    const closing = core.close();
    gate.resolve();
    await closing;
    expect(core.report().state).toBe("closed");
    expect(core.published().latest).toBeUndefined();
    expect(sub.closed).toBe(1);
    core.tell(12);
    await core.idle();
    expect(core.report().state).toBe("closed");
  });

  it("logs one line at the end of a start with each running submodule's time, the date map's and the tables'", async () => {
    const model = new ChainModel("start times");
    const time = String.raw`\d+\.\d s`;
    const nullifiers = new ModelSubmodule(model, { id: "nullifier-files", names: { nullifiers: ["file", "table"] } });
    const outputs = new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
    const { core, logs } = makeCore({ model, submodules: [nullifiers, outputs], folder: folder() });
    core.head(20, 10);
    await core.idle();
    const line = new RegExp(`^mod-shielded: its start at 10 took ${time}: nullifier-files ${time}, outputs ${time}; the date map ${time}; the tables ${time}$`);
    expect(logs.filter((l) => line.test(l))).toHaveLength(1);
    // It comes before the state line, which ends the start.
    expect(logs.slice(-2).map((l) => line.test(l) || l.startsWith("mod-shielded: serving at 10;"))).toEqual([true, true]);
    expect(logs.at(-1)).toMatch(/^mod-shielded: serving at 10;/);
    // Once a start: the heights after it log none.
    await follow(core, 11, 13);
    expect(logs.filter((l) => l.includes("its start at"))).toHaveLength(1);
    await core.close();
    // A submodule whose start failed is not in the line, nor the date map it leaves absent.
    const broken = new ModelSubmodule(model, { id: "nullifier-files", names: { nullifiers: ["file", "table"] }, failStart: true });
    const rest = new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
    const second = makeCore({ model, submodules: [broken, rest], folder: folder() });
    second.core.head(20, 10);
    await second.core.idle();
    const without = new RegExp(`^mod-shielded: its start at 10 took ${time}: outputs ${time}; the tables ${time}$`);
    expect(second.logs.filter((l) => without.test(l))).toHaveLength(1);
    await second.core.close();
  });

  it("a restart's first committed height, told before any head, starts nothing; the head then starts it at the cursor", async () => {
    const model = new ChainModel("restart-order");
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    const { core } = makeCore({ model, submodules: [sub], folder: folder() });
    core.tell(12);
    await core.idle();
    expect(sub.starts).toBe(0);
    core.head(12, 12);
    await core.idle();
    expect(core.published().latest!.manifest.height).toBe(12);
    await core.close();
  });
});

describe("a generation at every height", () => {
  it("publishes every height after the start with its block, files, entries, tables and the parameters' globalTtl", async () => {
    const model = new ChainModel("every height");
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    const { core } = makeCore({ model, submodules: [sub], folder: folder() });
    core.head(60, 10);
    await core.idle();
    await follow(core, 11, 50, (h) => expectGeneration(core, model, h, 10));
    expect(sub.blocks).toEqual(Array.from({ length: 40 }, (_, i) => 11 + i));
    // A wallet queries the names whose tables are served; nullifiers among them, read for a history.
    expect(queryNames(core.published().latest!.manifest)).toEqual(["commitments", "nullifiers", "paths"]);
    await core.close();
  });

  it("publishes every missing height in order when told a later one, and nothing for a height told again", async () => {
    const model = new ChainModel("gaps");
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    const { core } = makeCore({ model, submodules: [sub], folder: folder() });
    core.head(40, 10);
    await core.idle();
    core.tell(16);
    await core.idle();
    expect(sub.blocks).toEqual([11, 12, 13, 14, 15, 16]);
    core.tell(14);
    core.tell(16);
    await core.idle();
    expect(sub.blocks).toEqual([11, 12, 13, 14, 15, 16]);
    expect(core.messagesFor(17).map((m) => m.height)).toEqual([11, 12, 13, 14, 15, 16]);
    await expectGeneration(core, model, 16, 10);
    await core.close();
  });

  it("gives the same files and manifests whether heights are told one by one or late and together", async () => {
    const model = new ChainModel("late");
    const one = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    const late = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    for (const { core } of [one, late]) {
      core.head(40, 10);
      await core.idle();
    }
    await follow(one.core, 11, 30);
    for (const h of [13, 19, 27, 30]) late.core.tell(h);
    await late.core.idle();
    const a = one.core.published();
    const b = late.core.published();
    expect(Buffer.from(b.latest!.bytes).equals(Buffer.from(a.latest!.bytes))).toBe(true);
    for (const name of [...NAMES, "date-map"]) expect(Buffer.from(await bytesOf(b.file(name))).equals(Buffer.from(await bytesOf(a.file(name))))).toBe(true);
    await one.core.close();
    await late.core.close();
  });

  it("queues one message per generation, in order, each with the bytes its files gained, empty when they gained none", async () => {
    const model = new ChainModel("messages");
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    core.head(30, 10);
    await core.idle();
    await follow(core, 11, 25);
    const messages = core.messagesFor(26);
    expect(messages.map((m) => m.height)).toEqual(Array.from({ length: 15 }, (_, i) => 11 + i));
    for (const m of messages) {
      const [o0, o1] = model.outputs(m.height);
      const [n0, n1] = model.nullifiers(m.height);
      expect(Object.keys(m.entries)).toEqual(["commitments", "nullifiers"]);
      expect(m.entries.commitments!.length).toBe((o1 - o0) * 72);
      expect(m.entries.nullifiers!.length).toBe((n1 - n0) * 14);
      expect(m.entries.commitments).toBe(Buffer.from(model.fileBytes("commitments", m.height).subarray(o0 * 36)).toString("hex"));
    }
    expect(messages.some((m) => m.entries.commitments === "" && m.entries.nullifiers === "")).toBe(true);
    // Block 26's frame committed: the messages it carried are sent, and 26's own is queued.
    core.tell(26);
    await core.idle();
    expect(core.messagesFor(27).map((m) => m.height)).toEqual([26]);
    await core.close();
  });

  it("keeps a message queued until a frame that carried it commits: a block write rolled back loses none", async () => {
    const model = new ChainModel("rolled back");
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    core.head(30, 10);
    await core.idle();
    await follow(core, 11, 13);
    const heights = (h: number): number[] => core.messagesFor(h).map((m) => m.height);
    // The write of block 14 carries 11 to 13, and rolls back: the write made again carries them again.
    expect(heights(14)).toEqual([11, 12, 13]);
    expect(heights(14)).toEqual([11, 12, 13]);
    // It commits: they leave the queue, and 14's message is queued.
    core.tell(14);
    await core.idle();
    expect(heights(15)).toEqual([14]);
    // Block 15's frame carries 14; the write of block 16 that follows it, before 15 is told committed, carries
    // nothing again, and a write of 15 made again carries 14 again.
    expect(heights(16)).toEqual([]);
    expect(heights(15)).toEqual([14]);
    core.tell(15);
    await core.idle();
    expect(heights(16)).toEqual([15]);
    // A committed height told by on-finalized's read sends what the frames up to it carried, too.
    core.head(30, 16);
    await core.idle();
    expect(heights(17)).toEqual([16]);
    await core.close();
  });
});

describe("the state replaced in one turn", () => {
  it("answers from the height before, whole, while a height's tables are prepared", async () => {
    const model = new ChainModel("one turn");
    const hold = {
      gate: undefined as ReturnType<typeof deferred<void>> | undefined,
      /** Resolved by a compile held once the submodule has written block `height`. */
      reached: undefined as ReturnType<typeof deferred<void>> | undefined,
      height: -1,
    };
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    const { core } = makeCore({
      model,
      submodules: [sub],
      folder: folder(),
      engineOptions: {
        compileHook: async () => {
          const gate = hold.gate;
          if (gate === undefined) return;
          if (sub.blocks.at(-1) === hold.height) hold.reached?.resolve();
          await gate.promise;
        },
      },
    });
    core.head(40, 10);
    await core.idle();
    await follow(core, 11, 20);
    let h = 21;
    while (model.outputs(h)[1] === model.outputs(h)[0]) h++;
    await follow(core, 21, h - 1);
    const before = core.published();
    const beforeBytes = await bytesOf(before.file("commitments"));
    hold.height = h;
    hold.reached = deferred<void>();
    hold.gate = deferred<void>();
    core.tell(h);
    // Block h is written to the files, and its tables compile, held: the state is still h − 1's, whole.
    await hold.reached.promise;
    const during = core.published();
    expect(during).toBe(before);
    expect(during.latest!.manifest.height).toBe(h - 1);
    expect(sub.files.commitments!.size).toBeGreaterThan(beforeBytes.byteLength);
    expect(Buffer.from(await bytesOf(during.file("commitments"))).equals(Buffer.from(beforeBytes))).toBe(true);
    hold.gate.resolve();
    await core.idle();
    expect(core.published().latest!.manifest.height).toBe(h);
    // The snapshot taken before still reads the height it was taken at.
    expect(Buffer.from(await bytesOf(before.file("commitments"))).equals(Buffer.from(beforeBytes))).toBe(true);
    await core.close();
  });
});

describe("absent names", () => {
  it("leaves out a name with one part only and the names that depend on it; the others are served", async () => {
    const model = new ChainModel("absent");
    const files = new ModelSubmodule(model, { id: "files", names: { commitments: ["file"], nullifiers: ["file", "table"] } });
    const { core } = makeCore({ model, submodules: [files], folder: folder() });
    core.head(20, 10);
    await core.idle();
    await follow(core, 11, 15);
    const state = core.published();
    expect(Object.keys(state.latest!.manifest.names)).toEqual(["nullifiers"]);
    expect(state.file("commitments")).toBeUndefined();
    expect(state.file("date-map")).toBeUndefined();
    expect(core.report().names.find((n) => n.name === "commitments")!.reason).toBe("no submodule gives its table");
    await core.close();
  });

  it("logs every name present when each name with a table has it: the date map, a file only, is not missing one", async () => {
    const model = new ChainModel("state line");
    const { core, logs } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    core.head(20, 10);
    await core.idle();
    expect(Object.keys(core.published().latest!.manifest.names)).toContain("date-map");
    expect(logs).toContain("mod-shielded: serving at 10; every name present");
    expect(logs.filter((l) => l.includes("undefined"))).toEqual([]);
    await core.close();
  });

  it("publishes a manifest with no name at every height when no submodule registered", async () => {
    const model = new ChainModel("none");
    const { core } = makeCore({ model, submodules: [], folder: folder() });
    core.head(20, 10);
    await core.idle();
    await follow(core, 11, 13);
    expect(core.published().latest!.manifest).toMatchObject({ height: 13, names: {} });
    expect(core.messagesFor(14).map((m) => [m.height, m.entries])).toEqual([
      [11, {}],
      [12, {}],
      [13, {}],
    ]);
    await core.close();
  });

  it("a submodule whose start throws is absent with its reason; the other names are served", async () => {
    const model = new ChainModel("failed start");
    const broken = new ModelSubmodule(model, { id: "nullifier-files", names: { nullifiers: ["file", "table"] }, failStart: true });
    const rest = new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
    const { core, logs } = makeCore({ model, submodules: [broken, rest], folder: folder() });
    core.head(20, 10);
    await core.idle();
    await follow(core, 11, 12);
    expect(Object.keys(core.published().latest!.manifest.names)).toEqual(["commitments", "paths"]);
    expect(core.report().submodules["nullifier-files"]).toEqual({ running: false, reason: "its start failed: nullifier-files fails its start on purpose" });
    expect(logs.some((l) => l.includes("nullifier-files is absent"))).toBe(true);
    expect(broken.blocks).toEqual([]);
    await core.close();
  });

  it("drops a submodule that throws at a block with the names that depend on it, and publishes the height without them", async () => {
    const model = new ChainModel("dropped");
    const nullifiers = new ModelSubmodule(model, { id: "nullifier-files", names: { nullifiers: ["file", "table"] }, failAt: 14 });
    const outputs = new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
    const { core } = makeCore({ model, submodules: [nullifiers, outputs], folder: folder() });
    core.head(30, 10);
    await core.idle();
    await follow(core, 11, 13);
    expect(Object.keys(core.published().latest!.manifest.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    const before = core.published().latest!.manifest;
    const answered = await core.answerer.answer({ name: "nullifiers", table: 0, height: 13 }, callOf(before, "nullifiers"));
    await follow(core, 14, 16);
    expect(core.published().latest!.manifest.height).toBe(16);
    expect(Object.keys(core.published().latest!.manifest.names)).toEqual(["commitments", "paths"]);
    // A height of the window from before the drop keeps its manifest, and its tables answer as they were then.
    expect(Object.keys(core.published().manifestAt(13)!.manifest.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    const later = await core.answerer.answer({ name: "nullifiers", table: 0, height: 13 }, callOf(before, "nullifiers"));
    expect(Buffer.from(later).equals(Buffer.from(answered))).toBe(true);
    expect(nullifiers.closed).toBe(1);
    expect(nullifiers.blocks).toEqual([11, 12, 13, 14]);
    expect(core.report().submodules["nullifier-files"]!.reason).toMatch(/^dropped at block 14: nullifier-files fails at block 14 on purpose/);
    // The tables no longer follow it, and hold it until 13, the last height that published it, leaves the window.
    expect(core.follower!.names).toEqual(["commitments", "paths"]);
    await follow(core, 17, 32);
    expect(core.follower!.oldest).toBe(13);
    expect(core.follower!.memory().names.nullifiers!.tables.length).toBeGreaterThan(0);
    expect(Buffer.from(await core.answerer.answer({ name: "nullifiers", table: 0, height: 13 }, callOf(before, "nullifiers"))).equals(Buffer.from(answered))).toBe(true);
    await follow(core, 33, 33);
    expect(core.follower!.memory().names.nullifiers).toBeUndefined();
    expect(core.follower!.window().names.nullifiers).toBeUndefined();
    await core.close();
  });

  it("keeps a name's file when its table is not served, and leaves the table out of what a wallet queries", async () => {
    const model = new ChainModel("stopped");
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    // One table at most, and a chunk of commitments that needs two: the tables never follow commitments.
    const { core } = makeCore({ model, submodules: [sub], folder: folder(), maxTables: 1, chunks: { commitments: 40_000, nullifiers: 2000, paths: 8 } });
    core.head(20, 10);
    await core.idle();
    await follow(core, 11, 14);
    const m = core.published().latest!.manifest;
    expect(Object.keys(m.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    expect(Object.keys(m.names.commitments!)).toEqual(["fileBytes", "entries", "etag"]);
    expect(queryNames(m)).toEqual(["nullifiers", "paths"]);
    expect(Buffer.from(await bytesOf(core.published().file("commitments"))).equals(Buffer.from(model.fileBytes("commitments", 14)))).toBe(true);
    expect(core.report().names[0]).toMatchObject({ name: "commitments", present: true, table: false });
    expect(core.report().names[0]!.reason).toMatch(/^its table is not served: commitments stopped following at height 10/);
    await core.close();
  });

  it("finishes a file read that took the state before its submodule was dropped, and closes the file after it", async () => {
    const model = new ChainModel("read across a drop");
    const held = heldReads();
    const nullifiers = new ModelSubmodule(model, { id: "nullifier-files", names: { nullifiers: ["file", "table"] }, failAt: 14, io: held.io });
    const outputs = new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
    const { core } = makeCore({ model, submodules: [nullifiers, outputs], folder: folder() });
    core.head(30, 10);
    await core.idle();
    await follow(core, 11, 13);
    // A wallet's read of the nullifier file at 13, held in its disk read while 14 drops the submodule.
    const file = core.published().file("nullifiers")!;
    const reading = held.hold(() => file.read(0, file.size));
    core.tell(14);
    while (core.published().latest!.manifest.height < 14) await new Promise((resolve) => setImmediate(resolve));
    expect(Object.keys(core.published().latest!.manifest.names)).toEqual(["commitments", "paths"]);
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(nullifiers.closed).toBe(0);
    held.release();
    expect(Buffer.from(await reading).equals(Buffer.from(model.fileBytes("nullifiers", 13)))).toBe(true);
    await core.idle();
    expect(nullifiers.closed).toBe(1);
    await core.close();
  });

  it("finishes a file read under way when the module closes, then closes its files", async () => {
    const model = new ChainModel("read across a close");
    const held = heldReads();
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES, io: held.io });
    const { core } = makeCore({ model, submodules: [sub], folder: folder() });
    core.head(30, 10);
    await core.idle();
    await follow(core, 11, 12);
    const file = core.published().file("commitments")!;
    const reading = held.hold(() => file.read(0, file.size));
    const closing = core.close();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(sub.closed).toBe(0);
    held.release();
    expect(Buffer.from(await reading).equals(Buffer.from(model.fileBytes("commitments", 12)))).toBe(true);
    await closing;
    expect(sub.closed).toBe(1);
  });

  it("keeps following a name whose table stopped when another submodule is dropped", async () => {
    const model = new ChainModel("stopped and dropped");
    const outputs = new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
    const nullifiers = new ModelSubmodule(model, { id: "nullifier-files", names: { nullifiers: ["file", "table"] }, failAt: 12 });
    const { core } = makeCore({ model, submodules: [outputs, nullifiers], folder: folder(), maxTables: 1, chunks: { commitments: 40_000, nullifiers: 2000, paths: 8 } });
    core.head(20, 10);
    await core.idle();
    await follow(core, 11, 14);
    // nullifiers is dropped and left; commitments, its table stopped, is still followed and its file served.
    expect(core.follower!.names).toEqual(["commitments", "paths"]);
    expect(core.follower!.view("commitments").stopped?.height).toBe(10);
    const m = core.published().latest!.manifest;
    expect(Object.keys(m.names)).toEqual(["commitments", "paths"]);
    expect(Object.keys(m.names.commitments!)).toEqual(["fileBytes", "entries", "etag"]);
    expect(core.report().lastFailure).toBeUndefined();
    await core.close();
  });
});

describe("failures that are not one submodule's", () => {
  it("publish nothing; the same height given again is published, with no file written twice", async () => {
    const model = new ChainModel("prepare fails");
    const fail = { next: false };
    const sub = new ModelSubmodule(model, { id: "all", names: ALL_NAMES });
    const { core, logs } = makeCore({
      model,
      submodules: [sub],
      folder: folder(),
      engineOptions: {
        compileHook: () => {
          if (fail.next) {
            fail.next = false;
            throw new Error("a compile fails on purpose");
          }
        },
      },
    });
    core.head(40, 10);
    await core.idle();
    let h = 11;
    while (model.outputs(h)[1] === model.outputs(h)[0]) h++;
    await follow(core, 11, h - 1);
    fail.next = true;
    core.tell(h);
    await core.idle();
    expect(core.published().latest!.manifest.height).toBe(h - 1);
    expect(core.report().lastFailure).toMatchObject({ height: h, message: "a compile fails on purpose" });
    expect(logs.some((l) => l.includes(`height ${h} not published: a compile fails on purpose`))).toBe(true);
    // The height is tried again at the next height told.
    core.tell(h);
    await core.idle();
    await expectGeneration(core, model, h, 10);
    expect(sub.blocks.filter((b) => b === h)).toHaveLength(2);
    await core.close();
  });
});

describe("the module's record and a restart", () => {
  it("continues the files from their records at a restart: they equal one run's, and the window starts again", async () => {
    const model = new ChainModel("restart");
    const path = folder();
    const first = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    first.core.head(50, 10);
    await first.core.idle();
    await follow(first.core, 11, 30);
    await first.core.close();
    expect(await readModuleRecord(path)).toMatchObject({ module: "mod-shielded", genesis: model.genesis, height: 30 });
    const second = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    second.core.head(50, 34);
    await second.core.idle();
    await follow(second.core, 35, 40);
    await expectGeneration(second.core, model, 40, 34);
    expect(second.core.follower!.oldest).toBe(34);
    expect(Buffer.from(await bytesOf(second.core.published().file("date-map"))).equals(Buffer.from(await expectedDateMap(model, 40)))).toBe(true);
    // A height from before the restart is not in the window.
    expect(second.core.published().manifestAt(30)).toBeUndefined();
    await second.core.close();
  });

  it("starts on a folder a build of format 1 wrote: empties what it owns, writes every file again from the rows, and keeps the rest", async () => {
    const model = new ChainModel("format 1");
    const path = folder();
    const first = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    first.core.head(50, 10);
    await first.core.idle();
    await follow(first.core, 11, 30);
    await first.core.close();
    const records = asFormat1(path);
    expect(records.sort()).toEqual(["all/commitments.json", "all/nullifiers.json", "all/paths.json", "date-map/date-map.json", MODULE_RECORD]);
    writeFileSync(join(path, "notes.txt"), "the operator's");
    const second = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    second.core.head(50, 34);
    await second.core.idle();
    expect(second.logs).toContain(
      `mod-shielded: the folder ${path} is emptied of what mod-shielded owns: the folder's files are of format 1, and this build writes format 2: they are written again from the stored rows`,
    );
    expect(second.core.report().names.every((n) => n.present)).toBe(true);
    await follow(second.core, 35, 40);
    await expectGeneration(second.core, model, 40, 34);
    expect(await readModuleRecord(path)).toMatchObject({ format: 2, module: "mod-shielded", height: 40 });
    for (const record of records.filter((r) => r !== MODULE_RECORD)) {
      expect(Object.keys(JSON.parse(readFileSync(join(path, record), "utf8")))).toContain("contentHash");
    }
    expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("the operator's");
    await second.core.close();
  });

  it("empties what it owns in a folder of another genesis, or one published above the start, and nothing else", async () => {
    const model = new ChainModel("other folder");
    const path = folder();
    mkdirSync(join(path, "all"), { recursive: true });
    writeFileSync(join(path, "all", "commitments"), "not this chain's");
    writeFileSync(join(path, "notes.txt"), "the operator's");
    writeFileSync(join(path, MODULE_RECORD), JSON.stringify({ format: MODULE_RECORD_FORMAT, module: "mod-shielded", genesis: "ab".repeat(32), first: 0, height: 5, hash: "cd".repeat(32) }));
    const a = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    a.core.head(20, 10);
    await a.core.idle();
    expect(a.logs.some((l) => l.includes("is emptied of what mod-shielded owns: the folder's files are of another genesis"))).toBe(true);
    await expectGeneration(a.core, model, 10);
    expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("the operator's");
    await follow(a.core, 11, 15);
    await a.core.close();
    const b = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    b.core.head(20, 12);
    await b.core.idle();
    expect(b.logs.some((l) => l.includes("published at height 15, above the start at 12"))).toBe(true);
    await expectGeneration(b.core, model, 12);
    expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("the operator's");
    await b.core.close();
  });

  it("refuses to start on a folder with no record that holds what it does not own, deletes nothing, and starts once it is gone", async () => {
    const model = new ChainModel("foreign folder");
    const path = folder();
    // An operator points the module at a data folder that holds a database and a backup.
    mkdirSync(join(path, "pgdata"), { recursive: true });
    writeFileSync(join(path, "pgdata", "PG_VERSION"), "17\n");
    writeFileSync(join(path, "backup-2026-11-26.dump"), "precious");
    const { core, logs } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    core.head(20, 10);
    await core.idle();
    expect(core.published().latest).toBeUndefined();
    expect(readdirSync(path).sort()).toEqual(["backup-2026-11-26.dump", "pgdata"]);
    expect(readFileSync(join(path, "pgdata", "PG_VERSION"), "utf8")).toBe("17\n");
    const refused = core.report().lastFailure!.message;
    expect(refused).toContain(path);
    expect(refused).toContain("backup-2026-11-26.dump");
    expect(refused).toContain("pgdata");
    expect(logs.some((l) => l.includes("emptied"))).toBe(false);
    // Refused again at the next height told, still deleting nothing; once the operator moves them away, it starts.
    core.tell(11);
    await core.idle();
    expect(core.published().latest).toBeUndefined();
    expect(existsSync(join(path, "pgdata", "PG_VERSION"))).toBe(true);
    rmSync(join(path, "pgdata"), { recursive: true });
    rmSync(join(path, "backup-2026-11-26.dump"));
    core.tell(12);
    await core.idle();
    await expectGeneration(core, model, 12);
    await core.close();
  });

  it("refuses to start on a folder that holds another module's record, and leaves that module's files", async () => {
    const model = new ChainModel("two modules");
    const path = folder();
    // mod-dust's folder: its record and a submodule's file.
    await writeModuleRecord(path, { module: "mod-dust", genesis: model.genesis, first: 0, height: 9, hash: "cd".repeat(32) });
    mkdirSync(join(path, "spends"), { recursive: true });
    writeFileSync(join(path, "spends", "spends"), "mod-dust's");
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    core.head(20, 10);
    await core.idle();
    expect(core.published().latest).toBeUndefined();
    expect(core.report().lastFailure!.message).toMatch(/mod-dust's record/);
    expect(core.report().lastFailure!.message).toContain(path);
    expect(readdirSync(path).sort()).toEqual([MODULE_RECORD, "spends"]);
    expect(await readModuleRecord(path)).toMatchObject({ module: "mod-dust", height: 9 });
    expect(readFileSync(join(path, "spends", "spends"), "utf8")).toBe("mod-dust's");
    await core.close();
  });

  it("empties a folder with no record that holds only what it owns: a first start cut short", async () => {
    const model = new ChainModel("cut short");
    const path = folder();
    for (const own of ["all", "date-map"]) {
      mkdirSync(join(path, own), { recursive: true });
      writeFileSync(join(path, own, "left"), "from a start cut short");
    }
    writeFileSync(join(path, `${MODULE_RECORD}.tmp`), "{");
    const { core, logs } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: path });
    core.head(20, 10);
    await core.idle();
    expect(logs.some((l) => l.includes("is emptied of what mod-shielded owns: the folder holds no record of mod-shielded that can be read"))).toBe(true);
    await expectGeneration(core, model, 10);
    for (const own of ["all", "date-map"]) expect(existsSync(join(path, own, "left"))).toBe(false);
    await core.close();
  });
});

describe("the date map", () => {
  it("equals a writer fed every block from genesis, after a start and block by block", async () => {
    const model = new ChainModel("date map");
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    core.head(80, 30);
    await core.idle();
    expect(Buffer.from(await bytesOf(core.published().file("date-map"))).equals(Buffer.from(await expectedDateMap(model, 30)))).toBe(true);
    await follow(core, 31, 75, async (h) => {
      const bytes = await bytesOf(core.published().file("date-map"));
      expect(Buffer.from(bytes).equals(Buffer.from(await expectedDateMap(model, h))), `the date map at ${h}`).toBe(true);
      expect(core.published().latest!.manifest.names["date-map"]!.entries).toBe(Math.floor(h / 24) + 1);
    });
    await core.close();
  });

  it("is absent when a column's owner is", async () => {
    const model = new ChainModel("one column");
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"] } })], folder: folder() });
    core.head(30, 10);
    await core.idle();
    expect(core.report().names.find((n) => n.name === "date-map")).toMatchObject({ present: false, reason: "its column nullifiers is absent" });
    await core.close();
  });
});

describe("two servers", () => {
  it("started at different heights serve byte-equal files and date map; their manifests may differ only in shapes and oldestHeight", async () => {
    const model = new ChainModel("two servers");
    const a = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    const b = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    a.core.head(60, 10);
    b.core.head(60, 25);
    await a.core.idle();
    await b.core.idle();
    await follow(a.core, 11, 40);
    await follow(b.core, 26, 40);
    for (const name of [...NAMES, "date-map"]) {
      expect(Buffer.from(await bytesOf(a.core.published().file(name))).equals(Buffer.from(await bytesOf(b.core.published().file(name)))), name).toBe(true);
    }
    const ma = a.core.published().latest!.manifest;
    const mb = b.core.published().latest!.manifest;
    expect([ma.oldestHeight, mb.oldestHeight]).toEqual([21, 25]);
    const without = (m: typeof ma) => ({ ...m, oldestHeight: 0, names: Object.fromEntries(Object.entries(m.names).map(([n, e]) => [n, { ...e, tables: 0, rows: 0, cols: 0 }])) });
    expect(without(mb)).toEqual(without(ma));
    await a.core.close();
    await b.core.close();
  });
});

describe("the window of past heights", () => {
  it("is the follower's: keeps each height's manifest with the bytes it was published with, its shapes the follower's then, and drops a height that left", async () => {
    const model = new ChainModel("window");
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    core.head(80, 10);
    await core.idle();
    const kept = new Map<number, Uint8Array>();
    await follow(core, 11, 45, (h) => {
      kept.set(h, core.published().latest!.bytes);
      const state = core.published();
      const oldest = Math.max(10, h - 19);
      expect(core.follower!.oldest).toBe(oldest);
      expect(state.served.oldest).toBe(oldest);
      expect(state.latest!.manifest.oldestHeight).toBe(oldest);
      expect(state.manifestAt(oldest)).toBeDefined();
      expect(state.manifestAt(oldest - 1)).toBeUndefined();
    });
    const state = core.published();
    for (let h = 26; h <= 45; h++) {
      expect(Buffer.from(state.manifestAt(h)!.bytes).equals(Buffer.from(kept.get(h)!))).toBe(true);
      // Each height's manifest gives the shapes the follower served then.
      for (const name of NAMES) {
        const entry = state.manifestAt(h)!.manifest.names[name]!;
        const view = core.follower!.view(name, h);
        expect({ tables: entry.tables, rows: entry.rows, cols: entry.cols }, `${name} at ${h}`).toEqual({ tables: view.tables, rows: view.rows, cols: view.cols });
      }
    }
    // An earlier height's manifest keeps the oldestHeight it was published with.
    expect(state.manifestAt(30)!.manifest.oldestHeight).toBe(11);
    expect(state.manifestAt(25)).toBeUndefined();
    await core.close();
  });

  it("answers a call and a block's masks at every height of the window as the tables were then; a height that left is gone", async () => {
    const model = new ChainModel("past heights");
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    core.head(80, 10);
    await core.idle();
    // The row of the last output up to 40: empty at the window's oldest height, written before its latest.
    const key = model.outputsBefore(41) - 1;
    expect(key).toBeGreaterThanOrEqual(model.outputsBefore(22));
    const then = new Map<number, { answers: Record<string, Uint8Array>; masks: Record<string, Uint8Array> }>();
    const take = async (h: number): Promise<{ answers: Record<string, Uint8Array>; masks: Record<string, Uint8Array> }> => {
      const manifest = core.published().manifestAt(h)!.manifest;
      const entry = manifest.names.commitments!;
      const place = placeRecord(TEST_PROFILE, namedTable("mod-shielded", "commitments").recordBytes, { rows: entry.rows!, tables: entry.tables! }, key);
      const answers: Record<string, Uint8Array> = {};
      const masks: Record<string, Uint8Array> = {};
      for (const name of NAMES) {
        const row = name === "commitments" ? place.row : 0;
        answers[name] = await core.answerer.answer({ name, table: name === "commitments" ? place.table : 0, height: h }, callOf(manifest, name, row));
        masks[name] = await core.masks.masks({ name, table: 0, block: 0, height: h });
      }
      return { answers, masks };
    };
    then.set(10, await take(10));
    await follow(core, 11, 40, async (h) => {
      then.set(h, await take(h));
    });
    // The records the window spans changed the tables: an answer at its oldest height is not the latest's.
    expect(Buffer.from(then.get(21)!.answers.commitments!).equals(Buffer.from(then.get(40)!.answers.commitments!))).toBe(false);
    for (let g = 21; g <= 40; g++) {
      const now = await take(g);
      for (const name of NAMES) {
        expect(Buffer.from(now.answers[name]!).equals(Buffer.from(then.get(g)!.answers[name]!)), `${name}'s answer at ${g}`).toBe(true);
        expect(Buffer.from(now.masks[name]!).equals(Buffer.from(then.get(g)!.masks[name]!)), `${name}'s masks at ${g}`).toBe(true);
      }
    }
    // Height 20 left at the publication of 40; 9 was never published.
    const manifest = core.published().latest!.manifest;
    for (const h of [20, 9]) {
      await expect(core.answerer.answer({ name: "commitments", table: 0, height: h }, callOf(manifest, "commitments"))).rejects.toBeInstanceOf(HeightLeft);
      await expect(core.masks.masks({ name: "commitments", table: 0, block: 0, height: h })).rejects.toBeInstanceOf(HeightLeft);
    }
    await core.close();
  });

  it("keeps a seam's window shorter than the follower's, and cuts a longer one to the follower's", async () => {
    const model = new ChainModel("seam");
    const short = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder(), window: lastHeights(5) });
    const long = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder(), window: lastHeights(30) });
    for (const { core } of [short, long]) {
      core.head(80, 10);
      await core.idle();
      await follow(core, 11, 40);
    }
    expect([short.core.published().served.oldest, short.core.follower!.oldest]).toEqual([36, 21]);
    expect(short.core.published().manifestAt(35)).toBeUndefined();
    expect([long.core.published().served.oldest, long.core.follower!.oldest]).toEqual([21, 21]);
    expect(long.core.published().manifestAt(20)).toBeUndefined();
    await short.core.close();
    await long.core.close();
  });
});
