import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { NULLIFIERS, NullifierBuilder } from "../../../src/features/mod-shielded-nullifiers/builder.js";
import { DateMapWriter } from "../../../src/private-sync/tables/files/index.js";
import type { Profile } from "../../../src/private-sync/tables/index.js";
import { type ReadSource, SubmoduleRegistry, SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { SMALL } from "../../private-sync/tables/follow/chain.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { bytesOf, follow, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ChainModel, ModelSubmodule, TEST_CHUNKS, TEST_PROFILE } from "../../private-sync/tables/module/model.js";
import { StoredRows } from "./stored-rows.js";

/**
 * `mod-shielded-nullifiers`' builder inside the sync module's core, over a stand-in read of the stored rows, with a
 * test submodule for `commitments` and `paths`: a generation per block with `nullifiers` in its manifest and message;
 * the date map's second column; a restart, also after a start at a block without nullifiers; the name and the date map
 * absent when the start fails; and a table that
 * no layout holds, stopped while its file is served.
 */

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A core of `mod-shielded` with the nullifier builder and a test submodule for the other names. */
function coreOf(
  rows: StoredRows,
  model: ChainModel,
  dir: string,
  options: { readonly profile?: Profile; readonly maxTables?: number; readonly reads?: ReadSource; readonly alone?: boolean } = {},
) {
  const registry = new SubmoduleRegistry("mod-shielded");
  if (options.alone !== true) {
    registry.register(new ModelSubmodule(model, { id: "test-shielded-outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } }).registration);
  }
  const builder = new NullifierBuilder();
  registry.register({ id: "mod-shielded-nullifiers", names: { [NULLIFIERS]: ["file", "table"] }, builder });
  const logs: string[] = [];
  const core = new SyncModuleCore({
    module: "mod-shielded",
    prefix: "/shielded",
    genesis: model.genesis,
    folder: dir,
    engine: new StandInEngine({ profile: options.profile ?? TEST_PROFILE }),
    registry,
    reads: options.reads ?? rows.reads(),
    chain: model.chain(),
    profile: options.profile ?? TEST_PROFILE,
    chunks: TEST_CHUNKS,
    log: (line) => logs.push(line),
    ...(options.maxTables === undefined ? {} : { maxTables: options.maxTables }),
  });
  return { core, logs };
}

/** The date map a writer gives fed every block from 0 to `height`: the model's times and outputs, the rows' nullifiers. */
function expectedDateMap(model: ChainModel, rows: StoredRows, height: number): Promise<Uint8Array> {
  return (async () => {
    const writer = new DateMapWriter();
    const chain = model.chain();
    const parts: Uint8Array[] = [];
    for (let h = 0; h <= height; h++) {
      const step = writer.block((await chain.block(h, null as never)).time, [model.outputsBefore(h), rows.before(h)]);
      parts.push(step.bytes);
      step.commit();
    }
    return Buffer.concat(parts);
  })();
}

describe("mod-shielded-nullifiers in the sync module's core", () => {
  const rows = StoredRows.generated("nullifiers in the core", 120, { sharedEvery: 5 });
  const model = new ChainModel("nullifiers in the core");

  it("publishes nullifiers at every height: its entries and etag, its message, and the date map's second column", async () => {
    const { core } = coreOf(rows, model, folder());
    core.head(80, 30);
    await core.idle();
    await follow(core, 31, 80);
    const state = core.published();
    const manifest = state.latest!.manifest;
    expect(Object.keys(manifest.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    expect(manifest.names.nullifiers).toMatchObject({ fileBytes: 7, tableBytes: 33, entries: rows.through(80).length, etag: etagOf("mod-shielded", manifest, "nullifiers", rows.file(80)) });
    expect(hex(await bytesOf(state.file(NULLIFIERS)))).toBe(hex(rows.file(80)));
    expect(hex(await bytesOf(state.file("date-map")))).toBe(hex(await expectedDateMap(model, rows, 80)));
    // Each height after the start: the entries it added, whole, in its message.
    const messages = core.messagesFor(81);
    expect(messages.map((m) => m.height)).toEqual(Array.from({ length: 50 }, (_, i) => 31 + i));
    for (const m of messages) {
      const added = rows.rows.filter((r) => r.height === m.height).map((r) => hex(r.nullifier.subarray(0, 7)));
      expect(m.entries.nullifiers, `the message of ${m.height}`).toBe(added.join(""));
    }
    await core.close();
  });

  it("continues its file and date map over a restart as one run writes them", async () => {
    const dir = folder();
    const first = coreOf(rows, model, dir).core;
    first.head(60, 20);
    await first.idle();
    await follow(first, 21, 45);
    await first.close();
    const second = coreOf(rows, model, dir).core;
    second.head(100, 70);
    await second.idle();
    await follow(second, 71, 100);
    const state = second.published();
    expect(hex(await bytesOf(state.file(NULLIFIERS)))).toBe(hex(rows.file(100)));
    expect(hex(await bytesOf(state.file("date-map")))).toBe(hex(await expectedDateMap(model, rows, 100)));
    expect(state.latest!.manifest.names.nullifiers!.entries).toBe(rows.through(100).length);
    await second.close();
  });

  it("starts again after a start at a block without nullifiers and a restart before the next nullifier", async () => {
    // Three blocks in a row without nullifiers, after some that have them.
    const empty = (h: number): boolean => !rows.rows.some((r) => r.height === h);
    const c = Array.from({ length: 80 }, (_, i) => 30 + i).find((h) => empty(h) && empty(h + 1) && empty(h + 2))!;
    expect(rows.before(c)).toBeGreaterThan(0);
    const dir = folder();
    const first = coreOf(rows, model, dir).core;
    first.head(c, c);
    await first.idle();
    expect(Object.keys(first.published().latest!.manifest.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    await first.close();
    const { core: second, logs } = coreOf(rows, model, dir);
    second.head(c + 2, c + 2);
    await second.idle();
    await follow(second, c + 3, 100);
    expect(logs.filter((l) => /its start failed/.test(l))).toEqual([]);
    const state = second.published();
    expect(Object.keys(state.latest!.manifest.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    expect(hex(await bytesOf(state.file(NULLIFIERS)))).toBe(hex(rows.file(100)));
    expect(hex(await bytesOf(state.file("date-map")))).toBe(hex(await expectedDateMap(model, rows, 100)));
    await second.close();
  });

  it("leaves nullifiers and the date map out when its file fails the start; the other names are served", async () => {
    const dir = folder();
    const first = coreOf(rows, model, dir).core;
    first.head(40, 30);
    await first.idle();
    await first.close();
    writeFileSync(join(dir, "mod-shielded-nullifiers", NULLIFIERS), Buffer.from("not the chain's entries"));
    const { core, logs } = coreOf(rows, model, dir);
    core.head(40, 35);
    await core.idle();
    expect(Object.keys(core.published().latest!.manifest.names)).toEqual(["commitments", "paths"]);
    expect(core.published().file(NULLIFIERS)).toBeUndefined();
    expect(logs.some((l) => /mod-shielded-nullifiers is absent: its start failed/.test(l))).toBe(true);
    await core.close();
  });

  it("keeps serving its file when no layout of the tables a call takes holds its records", async () => {
    // One table of 2^16 cells holds 3,840 records of 33 bytes; with at most one table, more are not served.
    const profile: Profile = Object.freeze({ ...SMALL, name: "small-one-table", maxCells: 2 ** 16 });
    const many = StoredRows.generated("nullifiers not served", 120, { most: 80 });
    const height = Array.from({ length: 120 }, (_, h) => h).find((h) => many.before(h + 1) > 3840)!;
    // Alone: without commitments' file the date map is absent, and the test submodule's tables need larger ones.
    const { core } = coreOf(many, model, folder(), { profile, maxTables: 1, alone: true });
    core.head(height + 2, height);
    await core.idle();
    await follow(core, height + 1, height + 2);
    const latest = core.published().latest!.manifest;
    const entry = latest.names.nullifiers!;
    expect(entry).toMatchObject({ fileBytes: 7, entries: many.through(height + 2).length, etag: etagOf("mod-shielded", latest, "nullifiers", many.file(height + 2)) });
    expect(entry.tables).toBeUndefined();
    expect(hex(await bytesOf(core.published().file(NULLIFIERS)))).toBe(hex(many.file(height + 2)));
    expect(Object.keys(core.published().latest!.manifest.names)).toEqual([NULLIFIERS]);
    expect(core.report().names.find((n) => n.name === NULLIFIERS)).toMatchObject({ present: true, table: false });
    await core.close();
  });
});
