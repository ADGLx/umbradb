import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CommitmentsBuilder } from "../../../src/features/mod-shielded-commitments/builder.js";
import type { SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { BACKENDS, type TestDatabase } from "../../db/backends.js";
import { bytesOf, expectedDateMap, follow, makeCore, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ChainModel, ModelSubmodule } from "../../private-sync/tables/module/model.js";
import { type Damage, LEDGER_TABLES_SQL, readsOf, StoredChain } from "./stored-rows.js";
import { STORED_HEIGHT } from "../../backbone/ledger-state-rows.js";

/**
 * `mod-shielded-commitments`' builder in `mod-shielded`'s core (`src/private-sync/tables/module/`) over stored rows on
 * both backends, with the module's test submodule giving the other parts (the table of `commitments`, `nullifiers`, `paths`)
 * from the same chain model: the file and its manifest fields at every height, the date map's first column, the
 * `generations` topic's bytes, a start at a late height and restarts into the bytes of one run, and the names that
 * depend on the file absent when its start or a block fails.
 */

const HEAD = 40;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

describe.each(BACKENDS)("mod-shielded-commitments in mod-shielded's core on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const model = new ChainModel("commitments in the core");
  const chain = new StoredChain(model);
  async function stored(damage: Damage = {}): Promise<TestDatabase> {
    const database = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
    await chain.write(database.db, 0, HEAD, damage);
    return database;
  }

  /** A core over `database`'s rows with the builder under test and the model's submodule for every other part. */
  function core(database: TestDatabase, dir: string, startWithin?: number): { core: SyncModuleCore; logs: string[] } {
    const rest = new ModelSubmodule(model, { id: "test-rest", names: { commitments: ["table"], nullifiers: ["file", "table"], paths: ["file", "table"] } });
    const made = makeCore({ model, submodules: [rest], folder: dir, reads: readsOf(database.db), ...(startWithin === undefined ? {} : { startWithin }) });
    made.registry.register({ id: "mod-shielded-commitments", names: { commitments: ["file"] }, builder: new CommitmentsBuilder({ pieceBytes: 200, rangeHeights: 7 }) });
    return made;
  }

  const fileAt = async (c: SyncModuleCore): Promise<Uint8Array> => bytesOf(c.published().file("commitments"));

  it("publishes the file at every height with its entries and etag, the date map's first column, and each block's bytes in the topic's message", async () => {
    const database = await stored();
    try {
      const { core: c } = core(database, folder());
      c.head(HEAD, 0);
      await c.idle();
      await follow(c, 1, HEAD, async (h) => {
        const manifest = c.published().latest!.manifest;
        const file = await fileAt(c);
        expect(hex(file), `height ${h}`).toBe(hex(chain.fileAfter(h)));
        expect(manifest.names.commitments, `height ${h}`).toMatchObject({ fileBytes: 36, entries: file.length / 36, etag: etagOf("mod-shielded", manifest, "commitments", file) });
      });
      expect(Object.keys(c.published().latest!.manifest.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
      const messages = c.messagesFor(HEAD + 1);
      expect(messages.map((m) => m.height)).toEqual(Array.from({ length: HEAD }, (_, i) => i + 1));
      for (const m of messages) expect(m.entries.commitments, `the message of ${m.height}`).toBe(hex(chain.added(m.height)));
      expect(messages.some((m) => m.entries.commitments === "")).toBe(true);
      // The date map: the writer fed every block with this file's entries before it and the nullifiers'.
      expect(hex(await bytesOf(c.published().file("date-map")))).toBe(hex(await expectedDateMap(model, HEAD)));
      await c.close();
    } finally {
      await database.db.close();
    }
  }, 180_000);

  it("writes the same file and date map started at a late height, and continued after restarts at three heights", async () => {
    const database = await stored();
    try {
      const one = core(database, folder());
      one.core.head(HEAD, 0);
      await one.core.idle();
      const kept = new Map<number, Uint8Array>();
      await follow(one.core, 1, HEAD, async (h) => void kept.set(h, await fileAt(one.core)));
      const dateMap = await bytesOf(one.core.published().file("date-map"));
      await one.core.close();
      // A second server started at 30: byte-equal at every common height.
      const late = core(database, folder());
      late.core.head(HEAD, 30);
      await late.core.idle();
      await follow(late.core, 31, HEAD, async (h) => expect(hex(await fileAt(late.core)), `height ${h}`).toBe(hex(kept.get(h)!)));
      expect(hex(await bytesOf(late.core.published().file("date-map")))).toBe(hex(dateMap));
      await late.core.close();
      // One folder, stopped and started again at 12, 25 and 33.
      const dir = folder();
      let last = 0;
      for (const stop of [12, 25, 33, HEAD]) {
        const again = core(database, dir);
        again.core.head(HEAD, last);
        await again.core.idle();
        await follow(again.core, last + 1, stop);
        expect(hex(await fileAt(again.core)), `continued to ${stop}`).toBe(hex(kept.get(stop)!));
        last = stop;
        await again.core.close();
      }
      const final = core(database, dir);
      final.core.head(HEAD, HEAD);
      await final.core.idle();
      expect(hex(await bytesOf(final.core.published().file("date-map")))).toBe(hex(dateMap));
      await final.core.close();
    } finally {
      await database.db.close();
    }
  }, 180_000);

  it("leaves out commitments, paths and the date map when the file's start fails, or a block fails it; nullifiers stay", async () => {
    // A gap in the positions at a block after the start.
    const position = model.outputsBefore(25);
    const gapHeight = Array.from({ length: HEAD }, (_, h) => h).find((h) => model.outputs(h)[0] <= position && position < model.outputs(h)[1])!;
    const database = await stored();
    const gapped = await stored({ skip: position });
    try {
      // A file whose bytes do not hash to its record: the start fails.
      const dir = folder();
      const first = core(database, dir);
      first.core.head(HEAD, 10);
      await first.core.idle();
      await first.core.close();
      writeFileSync(join(dir, "mod-shielded-commitments", "commitments"), Buffer.alloc(model.outputsBefore(11) * 36, 1));
      const broken = core(database, dir);
      broken.core.head(HEAD, 12);
      await broken.core.idle();
      expect(Object.keys(broken.core.published().latest!.manifest.names)).toEqual(["nullifiers"]);
      expect(broken.logs.join("\n")).toMatch(/mod-shielded-commitments is absent: its start failed: .*do not hash to its record's content hash/);
      await broken.core.close();
      // A block whose outputs leave a gap: the submodule is dropped at that height, with the names that depend on it.
      const dropped = core(gapped, folder());
      dropped.core.head(HEAD, gapHeight - 2);
      await dropped.core.idle();
      await follow(dropped.core, gapHeight - 1, gapHeight + 1);
      const at = (h: number) => Object.keys(dropped.core.published().manifestAt(h)!.manifest.names);
      expect([at(gapHeight - 1), at(gapHeight), at(gapHeight + 1)]).toEqual([["commitments", "nullifiers", "paths", "date-map"], ["nullifiers"], ["nullifiers"]]);
      expect(dropped.logs.join("\n")).toMatch(/mod-shielded-commitments is dropped at block \d+: .*tree position/);
      await dropped.core.close();
    } finally {
      await database.db.close();
      await gapped.db.close();
    }
  }, 180_000);
});
