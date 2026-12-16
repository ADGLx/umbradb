import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CommitmentsBuilder, type CommitmentsBuilderOptions } from "../../../src/features/mod-shielded-commitments/builder.js";
import { AppendOnlyFile, type PublicFile } from "../../../src/private-sync/tables/files/index.js";
import type { BuilderStarted, RowRead } from "../../../src/private-sync/tables/module/index.js";
import { BACKENDS, type TestDatabase } from "../../db/backends.js";
import { sha256, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ChainModel } from "../../private-sync/tables/module/model.js";
import { type Damage, LEDGER_TABLES_SQL, readsOf, StoredChain } from "./stored-rows.js";
import { STORED_HEIGHT } from "../../backbone/ledger-state-rows.js";

/**
 * `mod-shielded-commitments`' builder over stored rows on both backends (`./stored-rows.ts`: the rows `core-ledger-state`
 * stores for a chain, without a ledger): a start on an empty folder, on a file behind and on a file at the height,
 * written in pieces that end at a block's end; the checks against the tree's size; a block with outputs, without and
 * given again; and the failures, which write nothing.
 */

const GENESIS = "00".repeat(32);
const HEAD = 30;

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
const fileBytes = (file: PublicFile): Promise<Uint8Array> => file.read(0, file.size);
const record = (dir: string): string => readFileSync(join(dir, "mod-shielded-commitments", "commitments.json"), "utf8");

describe.each(BACKENDS)("mod-shielded-commitments' builder on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const chain = new StoredChain(new ChainModel("commitments builder"));
  /** A database holding the chain's rows of 0 to `to`. */
  async function stored(to = HEAD + 10, damage: Damage = {}): Promise<TestDatabase> {
    const database = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
    await chain.write(database.db, 0, to, damage);
    return database;
  }

  /** A builder started at `height` in `dir`'s submodule folder. */
  async function started(database: TestDatabase, dir: string, height: number, options: CommitmentsBuilderOptions = {}): Promise<{ builder: CommitmentsBuilder; got: BuilderStarted }> {
    const builder = new CommitmentsBuilder(options);
    const got = await database.db.read((read) =>
      builder.start({
        module: "mod-shielded",
        height,
        first: 0,
        genesis: GENESIS,
        read: read as unknown as RowRead,
        reads: readsOf(database.db),
        folder: join(dir, "mod-shielded-commitments"),
        windowHeights: 20,
      }),
    );
    return { builder, got };
  }

  const blockOf = (database: TestDatabase, builder: CommitmentsBuilder, height: number) =>
    database.db.read((read) => builder.block({ height, read: read as unknown as RowRead }));

  it("starts on an empty folder: every output to the height, in pieces that each end at a block's end", async () => {
    const database = await stored();
    try {
      const dir = folder();
      const { builder, got } = await started(database, dir, HEAD, { pieceBytes: 120, rangeHeights: 4 });
      const file = got.files.commitments!;
      expect(hex(await fileBytes(file))).toBe(hex(chain.fileAfter(HEAD)));
      // The record keeps the last block that added entries; the file is given the start's height in memory.
      const lastWithOutputs = Array.from({ length: HEAD + 1 }, (_, h) => HEAD - h).find((h) => chain.added(h).length > 0);
      expect([file.height, file.stateAt(HEAD)?.size, JSON.parse(record(dir)).height]).toEqual([HEAD, chain.fileAfter(HEAD).length, lastWithOutputs]);
      // Each state the start published ends at a block's end and is a piece of at most 120 bytes, or one block.
      const states = file.states;
      expect(states.length).toBeGreaterThan(3);
      let before = 0;
      for (const state of states) {
        expect(state.size, `the state of ${state.height}`).toBe(chain.fileAfter(state.height).length);
        const blocksIn = state.size - before;
        expect(blocksIn <= 120 || chain.added(state.height).length === blocksIn, `the piece ending at ${state.height}`).toBe(true);
        before = state.size;
      }
      expect(Object.keys(got)).toEqual(["files", "entriesBefore"]);
      await builder.close();
    } finally {
      await database.db.close();
    }
  }, 120_000);

  it("continues a file behind into the bytes of one run; leaves a file at the height as it was", async () => {
    const database = await stored();
    try {
      const dir = folder();
      const first = await started(database, dir, 10, { pieceBytes: 200 });
      await first.builder.close();
      const second = await started(database, dir, HEAD, { pieceBytes: 200 });
      const continued = await fileBytes(second.got.files.commitments!);
      await second.builder.close();
      expect(hex(continued)).toBe(hex(chain.fileAfter(HEAD)));
      const before = { record: record(dir), modified: statSync(join(dir, "mod-shielded-commitments", "commitments.json")).mtimeMs };
      const third = await started(database, dir, HEAD);
      const file = third.got.files.commitments!;
      expect([file.contentHash, file.height, file.stateAt(HEAD)?.contentHash]).toEqual([sha256(continued), HEAD, sha256(continued)]);
      expect({ record: record(dir), modified: statSync(join(dir, "mod-shielded-commitments", "commitments.json")).mtimeMs }).toEqual(before);
      await third.builder.close();
      // A start after a block that added nothing gives the file the start's height with no write.
      const quiet = Array.from({ length: 10 }, (_, i) => HEAD + 1 + i).find((h) => chain.added(h).length === 0);
      expect(quiet, "a block with no output after the head").toBeDefined();
      const fourth = await started(database, dir, quiet!);
      expect(fourth.got.files.commitments!.stateAt(quiet!)?.size).toBe(chain.fileAfter(quiet!).length);
      await fourth.builder.close();
    } finally {
      await database.db.close();
    }
  }, 120_000);

  it("gives each block's entries in one append and its message; a block with none writes nothing; a block given again writes nothing", async () => {
    const database = await stored();
    try {
      const dir = folder();
      const { builder, got } = await started(database, dir, 10);
      const file = got.files.commitments!;
      let quietSeen = false;
      for (let h = 11; h <= HEAD + 10; h++) {
        const sizeBefore = file.size;
        const recordBefore = record(dir);
        const result = await blockOf(database, builder, h);
        expect(Object.keys(result)).toEqual(["message"]);
        expect(hex(result.message!.commitments!), `block ${h}`).toBe(hex(chain.added(h)));
        expect(hex((await file.read(sizeBefore, file.size))), `block ${h}`).toBe(hex(chain.added(h)));
        expect(file.stateAt(h), `block ${h}`).toEqual({ height: h, size: chain.fileAfter(h).length, contentHash: sha256(chain.fileAfter(h)) });
        if (chain.added(h).length === 0) {
          quietSeen = true;
          expect(record(dir), `block ${h} adds nothing: its record is not written`).toBe(recordBefore);
        } else {
          expect(JSON.parse(record(dir)).height).toBe(h);
        }
      }
      expect(quietSeen).toBe(true);
      const again = await blockOf(database, builder, HEAD + 10);
      expect([hex(again.message!.commitments!), file.size, file.contentHash]).toEqual([
        hex(chain.added(HEAD + 10)),
        chain.fileAfter(HEAD + 10).length,
        sha256(chain.fileAfter(HEAD + 10)),
      ]);
      await builder.close();
    } finally {
      await database.db.close();
    }
  }, 120_000);

  it("gives the date map the entries before a block: the tree's size after the block before, 0 at genesis", async () => {
    const database = await stored();
    try {
      const { builder, got } = await started(database, folder(), HEAD);
      for (const h of [0, 1, 7, HEAD]) {
        const n = await database.db.read((read) => got.entriesBefore!("commitments", h, read as unknown as RowRead));
        expect(n, `before ${h}`).toBe(chain.model.outputsBefore(h));
      }
      await expect(database.db.read((read) => got.entriesBefore!("nullifiers", 3, read as unknown as RowRead))).rejects.toThrow(/gives no file nullifiers/);
      await builder.close();
    } finally {
      await database.db.close();
    }
  }, 120_000);

  it("refuses a start whose file is not the chain's, and leaves the file as it was", async () => {
    // A height whose block adds outputs, so the file's record names it.
    const at = Array.from({ length: 10 }, (_, i) => 20 + i).find((h) => chain.added(h).length > 0)!;
    const database = await stored();
    const damagedAt = await stored(HEAD + 10, { wrongSize: at });
    const damagedEnd = await stored(HEAD + 10, { wrongSize: HEAD });
    try {
      const dir = folder();
      const { builder } = await started(database, dir, at);
      await builder.close();
      const sub = join(dir, "mod-shielded-commitments");
      const kept = readFileSync(join(sub, "commitments"));
      // Its count at its height is not the tree's: refused before anything is written.
      await expect(started(damagedAt, dir, HEAD)).rejects.toThrow(new RegExp(`holds \\d+ entries at height ${at}, and the chain's tree holds`));
      expect(hex(readFileSync(join(sub, "commitments")))).toBe(hex(kept));
      // Its height above the start's.
      await expect(started(database, dir, at - 1)).rejects.toThrow(new RegExp(`holds height ${at}, above the start's height ${at - 1}`));
      // Bytes that do not hash to its record's content hash (the file library refuses it).
      const flipped = Buffer.from(kept);
      flipped[0] = flipped[0]! ^ 1;
      writeFileSync(join(sub, "commitments"), flipped);
      await expect(started(database, dir, HEAD)).rejects.toThrow(/do not hash to its record's content hash/);
      writeFileSync(join(sub, "commitments"), kept);
      // Bytes past its record (a write cut short before its record) are cut back, and the start goes on.
      appendFileSync(join(sub, "commitments"), Buffer.alloc(36, 7));
      const resumed = await started(database, dir, HEAD);
      expect(hex(await fileBytes(resumed.got.files.commitments!))).toBe(hex(chain.fileAfter(HEAD)));
      await resumed.builder.close();
      // A file of other than whole entries.
      const other = folder();
      const odd = await AppendOnlyFile.open(join(other, "mod-shielded-commitments"), "commitments");
      await odd.append(0, new Uint8Array(5));
      await odd.close();
      await expect(started(database, other, HEAD)).rejects.toThrow(/holds 5 bytes, not whole entries of 36/);
      // A tree size at the start's height that the outputs do not reach: the pieces written before the check hold whole
      // blocks of the chain's outputs (each position checked), and a start on the right rows goes on from them.
      const late = folder();
      await expect(started(damagedEnd, late, HEAD, { pieceBytes: 200 })).rejects.toThrow(/holds \d+ entries at height 30, and the chain's tree holds/);
      const partial = await AppendOnlyFile.open(join(late, "mod-shielded-commitments"), "commitments");
      expect(hex(await fileBytes(partial))).toBe(hex(chain.fileAfter(partial.height!)));
      await partial.close();
      const after = await started(database, late, HEAD);
      expect(hex(await fileBytes(after.got.files.commitments!))).toBe(hex(chain.fileAfter(HEAD)));
      await after.builder.close();
    } finally {
      await database.db.close();
      await damagedAt.db.close();
      await damagedEnd.db.close();
    }
  }, 120_000);

  it("throws at a gap in the tree positions or a tree size that is not the file's, and writes nothing", async () => {
    const position = chain.model.outputsBefore(15) + 0;
    const gapHeight = Array.from({ length: 40 }, (_, i) => i).find((h) => chain.model.outputs(h)[0] <= position && position < chain.model.outputs(h)[1])!;
    const gap = await stored(HEAD + 10, { skip: position });
    const wrong = await stored(HEAD + 10, { wrongSize: gapHeight });
    try {
      // A start across the gap.
      await expect(started(gap, folder(), HEAD)).rejects.toThrow(/has tree position \d+, where the file's next entry is \d+/);
      // A block with the gap.
      const dir = folder();
      const { builder, got } = await started(gap, dir, gapHeight - 1);
      const size = got.files.commitments!.size;
      await expect(blockOf(gap, builder, gapHeight)).rejects.toThrow(/where the file's next entry is/);
      expect(got.files.commitments!.size).toBe(size);
      await builder.close();
      // A block whose state's tree size is one more than the file's entries.
      const other = await started(wrong, folder(), gapHeight - 1);
      await expect(blockOf(wrong, other.builder, gapHeight)).rejects.toThrow(/and the chain's tree holds \d+ after it/);
      expect(other.got.files.commitments!.size).toBe(size);
      await other.builder.close();
    } finally {
      await gap.db.close();
      await wrong.db.close();
    }
  }, 120_000);

  it("reads only with the read each call is given, inside the call", async () => {
    const database = await stored();
    try {
      const used: string[] = [];
      let open = "";
      const watched = (name: string, read: RowRead): RowRead => ({
        height: read.height,
        query: (sql, params) => {
          used.push(name === open ? "inside" : `${name} after it settled`);
          return read.query(sql, params);
        },
      });
      const builder = new CommitmentsBuilder();
      const dir = folder();
      await database.db.read(async (read) => {
        open = "start";
        await builder.start({ module: "mod-shielded", height: 10, first: 0, genesis: GENESIS, read: watched("start", read as unknown as RowRead), reads: readsOf(database.db), folder: dir, windowHeights: 20 });
        open = "";
      });
      for (const h of [11, 12]) {
        await database.db.read(async (read) => {
          open = `block ${h}`;
          await builder.block({ height: h, read: watched(`block ${h}`, read as unknown as RowRead) });
          open = "";
        });
      }
      expect(new Set(used)).toEqual(new Set(["inside"]));
      await builder.close();
      await expect(blockOf(database, builder, 13)).rejects.toThrow(/is not started/);
    } finally {
      await database.db.close();
    }
  }, 120_000);
});
