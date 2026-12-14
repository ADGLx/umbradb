import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SpendsBuilder } from "../../../src/features/mod-dust-spends/builder.js";
import { DateMapWriter, type FileSnapshot, RewrittenTailFile } from "../../../src/private-sync/tables/files/index.js";
import { decodeSpendChunk, decodeSpendChunks, SPEND_CHUNK_ENTRIES, spendChunkEnd, spendChunkEntry, spendEntry, spendIndexStarts } from "../../../src/private-sync/tables/index.js";
import type { SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { BACKENDS, type TestDatabase } from "../../db/backends.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { bytesOf, follow } from "../../private-sync/tables/module/harness.js";
import { DustModel, DustSubmodule, makeDustCore } from "../../private-sync/tables/module/dust-model.js";
import { blockTime, type Damage, damaged, DUST_SPENDS_TABLES_SQL, entryOfRow, filesAfter, GeneratedDust, readsOf, type StoredDust, writeStored } from "./stored-spends.js";
import { STORED_HEIGHT } from "../../backbone/ledger-state-rows.js";

/**
 * `mod-dust-spends`' builder in `mod-dust`'s core (`src/private-sync/tables/module/`) over stored rows on both backends,
 * with a test submodule giving the first coins (for the date map's second column): a chain of more than three chunks,
 * its era from block 3. At every height the two files and `spends`' manifest fields; the index's ranges read each
 * chunk; the date map's first column; each block's entries alone in the topic's message; a start at a late height and
 * restarts (one in the block that fills a chunk) into the bytes of one run; a stop between the two files' writes; and
 * `spends`, `spends-chunks` and the date map absent when the start fails or a block does.
 */

const FIRST = 3;
const HEAD = 22;
/** Heights whose spends cross the chunks: chunk 0 filled exactly at 6, two closed at 9, one closed and one opened at 12. */
const SPENDS_AT = new Map<number, number>([
  [FIRST, 2],
  [5, 3000],
  [6, 1094],
  [7, 5],
  [9, 8187],
  [11, 1000],
  [12, 3500],
]);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const chain = new GeneratedDust("spends in the core", { first: FIRST, head: HEAD, spendsAt: SPENDS_AT, strayBelow: true });

const folders: string[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

/** What each backend served at the head, by its name, for the backends' comparison. */
const SERVED = new Map<string, Record<string, string>>();
const folder = (): string => {
  const f = mkdtempSync(join(tmpdir(), "umbradb-dust-spends-core-"));
  folders.push(f);
  return f;
};

/** The date map a writer gives fed the era's blocks to `height`: the blocks' times, this file's counts, the model's coins. */
function expectedDateMap(model: DustModel, height: number): Uint8Array {
  const writer = new DateMapWriter();
  const parts: Uint8Array[] = [];
  for (let h = FIRST; h <= height; h++) {
    const step = writer.block(blockTime(h), [h === FIRST ? 0 : filesAfter(chain, h - 1).entries, model.state(FIRST, h - 1).coins.length]);
    parts.push(step.bytes);
    step.commit();
  }
  return Buffer.concat(parts);
}

describe.each(BACKENDS)("mod-dust-spends in mod-dust's core on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const model = new DustModel("spends in the core", { eras: [FIRST] });
  async function stored(source: StoredDust = chain): Promise<TestDatabase> {
    const database = await backend.database(DUST_SPENDS_TABLES_SQL, STORED_HEIGHT);
    await writeStored(database.db, source, 0, HEAD);
    return database;
  }

  /** A core over `database`'s rows with the builder under test and a test submodule for the first coins. */
  function core(database: TestDatabase, dir: string, options: { startWithin?: number } = {}): { core: SyncModuleCore; logs: string[] } {
    const coins = new DustSubmodule(model, { id: "test-first-coins", names: { "first-coins": ["file", "table"], "first-coins-changes": ["file"] } });
    const made = makeDustCore({ model, submodules: [coins], folder: dir, reads: readsOf(database.db), windowHeights: 4, ...(options.startWithin === undefined ? {} : { startWithin: options.startWithin }) });
    made.registry.register({ id: "mod-dust-spends", names: { spends: ["file"] }, builder: new SpendsBuilder({ pieceBytes: 20_000, rangeHeights: 4 }) });
    return made;
  }

  const fileOf = async (c: SyncModuleCore, name: string): Promise<Uint8Array> => bytesOf(c.published().file(name));

  /** What both backends served at the head, for their comparison. */
  const served: Record<string, string> = {};

  it("publishes both files at every height from the era's first block, the index's ranges read each chunk, and the topic carries each block's entries alone", async () => {
    const database = await stored();
    try {
      const { core: c } = core(database, folder(), { startWithin: 1000 });
      c.head(HEAD);
      // Requests without pause: every state read holds both files of one height, the index ⌈entries / 4,096⌉ long.
      let polling = true;
      const looked: string[] = [];
      const poller = (async () => {
        while (polling) {
          const state = c.published();
          const entry = state.latest?.manifest.names.spends;
          if (entry !== undefined) {
            const [spends, index] = [state.file("spends")!, state.file("spends-chunks")!];
            if (spends.etag !== entry.etag || index.size !== 8 * Math.ceil(entry.entries! / SPEND_CHUNK_ENTRIES)) looked.push(`mixed at ${state.latest!.manifest.height}`);
            else looked.push("one height");
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
      })();
      await follow(c, 0, HEAD, async (h) => {
        if (h < FIRST) return expect(c.published().latest, `height ${h}`).toBeUndefined();
        const want = filesAfter(chain, h);
        const manifest = c.published().latest!.manifest;
        const spends = await fileOf(c, "spends");
        expect(hex(spends), `spends at ${h}`).toBe(hex(want.spends));
        expect(hex(await fileOf(c, "spends-chunks")), `spends-chunks at ${h}`).toBe(hex(want.index));
        expect(manifest.names.spends, `the manifest at ${h}`).toEqual({ chunkEntries: SPEND_CHUNK_ENTRIES, entries: want.entries, etag: etagOf("mod-dust", manifest, "spends", spends) });
        expect(Object.keys(manifest.names)).toEqual(["spends", "first-coins", "first-coins-changes", "date-map"]);
      });
      polling = false;
      await poller;
      expect(looked.filter((l) => l !== "one height")).toEqual([]);
      expect(looked.length).toBeGreaterThan(HEAD);
      // The index's ranges: chunk k is bytes [start k, start k+1); the last runs to the end.
      const latest = c.published();
      const snapshot = latest.file("spends") as FileSnapshot;
      const starts = spendIndexStarts(await fileOf(c, "spends-chunks"));
      expect(starts.length).toBe(Math.ceil(latest.latest!.manifest.names.spends!.entries! / SPEND_CHUNK_ENTRIES));
      expect(starts.length).toBeGreaterThan(3);
      for (const [k, start] of starts.entries()) {
        const end = starts[k + 1] ?? snapshot.size;
        const chunk = decodeSpendChunk(await snapshot.read(start, end));
        expect([chunk.first, k === starts.length - 1 || chunk.count === SPEND_CHUNK_ENTRIES]).toEqual([k * SPEND_CHUNK_ENTRIES, true]);
      }
      // Reading from entry e: its chunk from its start, the entries before e skipped, gives the entries from e on.
      const all = Array.from({ length: HEAD - FIRST + 1 }, (_, i) => chain.rowsAt(FIRST + i)).flat().map(entryOfRow);
      for (const e of [0, 4095, 4096, 9000, all.length - 1]) {
        const at = spendEntry(latest.latest!.manifest, e);
        const range = await snapshot.read(starts[at.chunk]!, snapshot.size);
        const read = decodeSpendChunks(range, at.chunk).flatMap((chunk) => Array.from({ length: chunk.count }, (_, i) => spendChunkEntry(chunk, i))).slice(at.skip);
        expect(read, `from entry ${e}`).toEqual(all.slice(e));
      }
      // The topic: each block's entries alone, decoding to its rows; nothing for a block without a spend.
      // The messages the frame of the block after the head carries: none carried before, so every one queued.
      const messages = c.messagesFor(HEAD + 1);
      // From the block after the start's (the start publishes its height without a message).
      expect(messages.map((m) => m.height)).toEqual(Array.from({ length: HEAD - FIRST }, (_, i) => FIRST + 1 + i));
      for (const m of messages) {
        const rows = chain.rowsAt(m.height);
        const text = m.entries.spends!;
        if (rows.length === 0) {
          expect(text, `the message of ${m.height}`).toBe("");
          continue;
        }
        const chunks = decodeSpendChunks(Uint8Array.from(Buffer.from(text, "hex")));
        expect(chunks[0]!.firstHeight).toBe(m.height);
        expect(chunks.flatMap((chunk) => Array.from({ length: chunk.count }, (_, i) => spendChunkEntry(chunk, i)))).toEqual(rows.map(entryOfRow));
      }
      // The date map: the writer fed this file's counts before each block, and the first coins'.
      const dateMap = await fileOf(c, "date-map");
      expect(hex(dateMap)).toBe(hex(expectedDateMap(model, HEAD)));
      Object.assign(served, { spends: hex(await fileOf(c, "spends")), index: hex(await fileOf(c, "spends-chunks")), dateMap: hex(dateMap) });
      await c.close();
    } finally {
      await database.db.close();
    }
  }, 180_000);

  it("writes the same files started at a late height, and after restarts at three heights, one in the block that fills a chunk; and after a stop between the two files' writes", async () => {
    const database = await stored();
    try {
      const one = core(database, folder(), { startWithin: 1000 });
      one.core.head(HEAD);
      const kept = new Map<number, [string, string]>();
      await follow(one.core, 0, HEAD, async (h) => {
        if (h >= FIRST) kept.set(h, [hex(await fileOf(one.core, "spends")), hex(await fileOf(one.core, "spends-chunks"))]);
      });
      await one.core.close();
      // A second server started at 15: byte-equal at every common height.
      const late = core(database, folder(), { startWithin: 1000 });
      late.core.head(HEAD, 15);
      await late.core.idle();
      await follow(late.core, 15, HEAD, async (h) => expect([hex(await fileOf(late.core, "spends")), hex(await fileOf(late.core, "spends-chunks"))], `height ${h}`).toEqual(kept.get(h)));
      await late.core.close();
      // One folder, stopped and started again at 6 (fills chunk 0 exactly), 10 and 13.
      const dir = folder();
      let last = -1;
      for (const stop of [6, 10, 13, HEAD]) {
        const again = core(database, dir, { startWithin: 1000 });
        again.core.head(HEAD, last < 0 ? undefined : last);
        await again.core.idle();
        await follow(again.core, last + 1, stop);
        expect([hex(await fileOf(again.core, "spends")), hex(await fileOf(again.core, "spends-chunks"))], `continued to ${stop}`).toEqual(kept.get(stop));
        last = stop;
        await again.core.close();
      }
      // A stop between the two writes of a block that opens a chunk: the index as it was before it.
      const stopped = folder();
      const before = core(database, stopped, { startWithin: 1000 });
      before.core.head(HEAD);
      await follow(before.core, 0, 11);
      await before.core.close();
      const sub = join(stopped, "mod-dust-spends");
      const keep = folder();
      for (const f of ["spends-chunks", "spends-chunks.json"]) copyFileSync(join(sub, f), join(keep, f));
      const through = core(database, stopped, { startWithin: 1000 });
      through.core.head(HEAD, 11);
      await through.core.idle();
      await follow(through.core, 12, 12);
      await through.core.close();
      for (const f of ["spends-chunks", "spends-chunks.json"]) copyFileSync(join(keep, f), join(sub, f));
      const resumed = core(database, stopped, { startWithin: 1000 });
      resumed.core.head(HEAD, 12);
      await resumed.core.idle();
      await follow(resumed.core, 13, HEAD);
      expect([hex(await fileOf(resumed.core, "spends")), hex(await fileOf(resumed.core, "spends-chunks"))]).toEqual(kept.get(HEAD));
      await resumed.core.close();
    } finally {
      await database.db.close();
    }
  }, 180_000);

  it.each<[string, Damage | "tail"]>([
    ["a tail that does not decode", "tail"],
    ["a count that is not the chain's", { wrongCount: 10 }],
  ])("leaves out spends, spends-chunks and the date map when its start meets %s; the first coins stay", async (_, damage) => {
    const database = await stored();
    const wrong = damage === "tail" ? database : await stored(damaged(chain, damage));
    try {
      // A file of one chunk still filling (height 4) for the tail; one of full chunks (height 10) for the count.
      const upTo = damage === "tail" ? 4 : 10;
      const dir = folder();
      const first = core(database, dir, { startWithin: 1000 });
      first.core.head(HEAD);
      await follow(first.core, 0, upTo);
      await first.core.close();
      if (damage === "tail") {
        // The spend file written again whole at its height, its record right, its tail not a chunk; the index kept.
        const sub = join(dir, "mod-dust-spends");
        for (const f of ["spends", "spends.json", "spends.tail-0", "spends.tail-1"]) rmSync(join(sub, f), { force: true });
        const file = await RewrittenTailFile.open(sub, "spends");
        await file.rewriteTail(upTo, Uint8Array.of(9, 9, 9));
        await file.close();
      }
      const broken = core(wrong, dir, { startWithin: 1000 });
      broken.core.head(HEAD, upTo);
      await broken.core.idle();
      await follow(broken.core, upTo + 1, upTo + 1);
      const latest = broken.core.published();
      expect(Object.keys(latest.latest!.manifest.names)).toEqual(["first-coins", "first-coins-changes"]);
      expect([latest.file("spends"), latest.file("spends-chunks"), latest.file("date-map")]).toEqual([undefined, undefined, undefined]);
      expect(broken.logs.join("\n")).toMatch(damage === "tail" ? /mod-dust-spends is absent: its start failed: file\/spends' tail is not one chunk/ : /mod-dust-spends is absent: its start failed: file\/spends' tail holds entries/);
      await broken.core.close();
    } finally {
      await database.db.close();
      if (wrong !== database) await wrong.db.close();
    }
  }, 180_000);

  it("is dropped at a block whose count is not the chain's, with the date map; the first coins stay", async () => {
    const wrong = await stored(damaged(chain, { wrongCount: 12 }));
    try {
      const dropped = core(wrong, folder(), { startWithin: 1000 });
      dropped.core.head(HEAD);
      await follow(dropped.core, 0, 13);
      const at = (h: number) => Object.keys(dropped.core.published().manifestAt(h)!.manifest.names);
      expect([at(11), at(12), at(13)]).toEqual([["spends", "first-coins", "first-coins-changes", "date-map"], ["first-coins", "first-coins-changes"], ["first-coins", "first-coins-changes"]]);
      expect(dropped.core.published().file("spends-chunks")).toBeUndefined();
      expect(dropped.logs.join("\n")).toMatch(/mod-dust-spends is dropped at block 12: block 12 brings file\/spends to \d+ entries/);
      await dropped.core.close();
    } finally {
      await wrong.db.close();
    }
  }, 180_000);

  it("alone, without the first coins' submodule: spends and its index are served, the date map is not", async () => {
    const database = await stored();
    try {
      const made = makeDustCore({ model, submodules: [], folder: folder(), reads: readsOf(database.db), startWithin: 1000 });
      made.registry.register({ id: "mod-dust-spends", names: { spends: ["file"] }, builder: new SpendsBuilder() });
      made.core.head(HEAD);
      await follow(made.core, 0, 8);
      const state = made.core.published();
      expect(Object.keys(state.latest!.manifest.names)).toEqual(["spends"]);
      expect([state.file("date-map"), hex(await bytesOf(state.file("spends-chunks")))]).toEqual([undefined, hex(filesAfter(chain, 8).index)]);
      await made.core.close();
    } finally {
      await database.db.close();
    }
  }, 180_000);

  afterAll(() => {
    // Kept for the backends' comparison, once the backend's tests have served it.
    if (Object.keys(served).length > 0) SERVED.set(backend.name, { ...served });
  });
});

describe("the two backends", () => {
  it("served the same bytes", (context) => {
    const runs = [...SERVED.values()];
    // With one backend run (a filter) nothing is compared: reported as skipped.
    if (runs.length < 2) context.skip(`${runs.length} backend ran; the comparison needs two`);
    expect(runs[1]).toEqual(runs[0]);
  });
});

it("the stored rows below the era are never part of the file", () => {
  expect(chain.rowsAt(FIRST - 1)).toHaveLength(1);
  const all = Array.from({ length: HEAD - FIRST + 1 }, (_, i) => chain.rowsAt(FIRST + i)).flat();
  expect(filesAfter(chain, HEAD).entries).toBe(all.length);
  expect(spendChunkEnd(filesAfter(chain, HEAD).spends, 0).first).toBe(0);
});
