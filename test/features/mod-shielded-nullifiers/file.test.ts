import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { NULLIFIERS, NullifierBuilder } from "../../../src/features/mod-shielded-nullifiers/builder.js";
import { PAGE_ROWS } from "../../../src/features/mod-shielded-nullifiers/sql.js";
import { AppendOnlyFile, type PublicFile } from "../../../src/private-sync/tables/files/index.js";
import { nullifierRecord } from "../../../src/private-sync/tables/index.js";
import type { BuilderStart, BuilderStarted } from "../../../src/private-sync/tables/module/index.js";
import { sha256, tempFolder } from "../../private-sync/tables/module/harness.js";
import { StoredRows } from "./stored-rows.js";

/**
 * The nullifier file of `mod-shielded-nullifiers`' builder over a stand-in read of the stored rows: a start on an empty
 * folder, on a file behind (in pieces) and on a file that is not the chain's; a block with nullifiers, without, and
 * given again; the date map's counts; the file of a late start and of restarts equal to the one written in one run; and
 * restarts after a start at a block without nullifiers, and on a file whose record lies at such a block.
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

function startOf(rows: StoredRows, dir: string, height: number, windowHeights = 20): BuilderStart {
  return { module: "mod-shielded", height, first: 0, genesis: "00".repeat(32), read: rows.read(height), reads: rows.reads(), folder: dir, windowHeights };
}

async function bytes(file: PublicFile): Promise<Uint8Array> {
  return file.snapshot().read(0, file.snapshot().size);
}

/** Starts a builder at `start`, gives it every block to `last`, and closes it; the file's bytes at `last`. */
async function run(rows: StoredRows, dir: string, start: number, last: number, builder = new NullifierBuilder()): Promise<Uint8Array> {
  const started = await builder.start(startOf(rows, dir, start));
  for (let h = start + 1; h <= last; h++) await builder.block({ height: h, read: rows.read(h) });
  const out = await bytes(started.files[NULLIFIERS]!);
  await builder.close();
  return out;
}

describe("the nullifier file of mod-shielded-nullifiers", () => {
  const rows = StoredRows.generated("nullifier file", 300);

  it("starts on an empty folder: the entries of every nullifier to the start's height, a state there, the date map's counts", async () => {
    const builder = new NullifierBuilder();
    const dir = folder();
    rows.taken();
    const started: BuilderStarted = await builder.start(startOf(rows, dir, 120));
    const file = started.files[NULLIFIERS]!;
    expect(hex(await bytes(file))).toBe(hex(rows.file(120)));
    expect(file.stateAt(120)).toMatchObject({ height: 120, size: rows.through(120).length * 7, contentHash: sha256(rows.file(120)) });
    expect(Object.keys(started.files)).toEqual([NULLIFIERS]);
    // The catch-up read the rows in pages of chain order, and nothing else.
    expect(rows.taken()).toEqual({ height: 0, after: Math.ceil((rows.through(120).length + 1) / PAGE_ROWS), counts: 0 });
    for (const h of [0, 1, 37, 120, 121]) expect(await started.entriesBefore!(NULLIFIERS, h, rows.read(121)), `before ${h}`).toBe(rows.before(h));
    await expect(started.entriesBefore!(NULLIFIERS, 122, rows.read(121))).rejects.toThrow(/not given yet/);
    await expect(started.entriesBefore!("commitments", 5, rows.read(121))).rejects.toThrow(/no file commitments/);
    await builder.close();
  });

  it("appends 7 bytes a nullifier at a block, nothing to disk at a block without one, and the same bytes for a block given again", async () => {
    const builder = new NullifierBuilder();
    const dir = folder();
    const started = await builder.start(startOf(rows, dir, 50));
    const file = started.files[NULLIFIERS]!;
    const record = (): string => readFileSync(join(dir, `${NULLIFIERS}.json`), "utf8");
    let empties = 0;
    let fulls = 0;
    for (let h = 51; h <= 90; h++) {
      const before = { size: file.snapshot().size, contentHash: file.snapshot().contentHash, record: record() };
      const result = await builder.block({ height: h, read: rows.read(h) });
      const added = rows.rows.filter((r) => r.height === h);
      expect(hex(result.message![NULLIFIERS]!), `message ${h}`).toBe(hex(Buffer.concat(added.map((r) => r.nullifier.subarray(0, 7)))));
      // The table's records of the block, made from the same rows: none for a block without one.
      expect((result.changes?.[NULLIFIERS]?.appended ?? []).map(hex), `records ${h}`).toEqual(
        added.map((r) => hex(nullifierRecord(r.nullifier, r.height, r.transactionIndex))),
      );
      expect(file.stateAt(h), `state ${h}`).toMatchObject({ size: before.size + 7 * added.length });
      if (added.length === 0) {
        empties++;
        expect([file.snapshot().contentHash, record()], `block ${h} without nullifiers`).toEqual([before.contentHash, before.record]);
      } else fulls++;
      // Given again: nothing appended, the same message.
      const again = await builder.block({ height: h, read: rows.read(h) });
      expect(hex(again.message![NULLIFIERS]!)).toBe(hex(result.message![NULLIFIERS]!));
      expect(file.snapshot().size).toBe(before.size + 7 * added.length);
    }
    expect([empties > 3, fulls > 3]).toEqual([true, true]);
    expect(hex(await bytes(file))).toBe(hex(rows.file(90)));
    await expect(builder.block({ height: 92, read: rows.read(92) })).rejects.toThrow(/blocks between not given/);
    await builder.close();
  });

  it("brings a file behind to the start's height in pieces, each ending at a block's end", async () => {
    const dir = folder();
    await run(rows, dir, 10, 12);
    const builder = new NullifierBuilder({ pieceBytes: 70 });
    const started = await builder.start(startOf(rows, dir, 200));
    const file = started.files[NULLIFIERS]!;
    expect(hex(await bytes(file))).toBe(hex(rows.file(200)));
    // The pieces' states: at the last block of each piece, a piece of at least 70 bytes but the last.
    const states = file.states.filter((s) => s.height > 12);
    expect(states.at(-1)).toMatchObject({ height: 200, size: rows.through(200).length * 7 });
    expect(states.length).toBeGreaterThan(5);
    let size = rows.through(12).length * 7;
    for (const s of states.slice(0, -1)) {
      expect(s.size, `the piece at ${s.height} ends at a block's end`).toBe(rows.through(s.height).length * 7);
      expect(rows.rows.some((r) => r.height === s.height), `a piece ends at a block with nullifiers (${s.height})`).toBe(true);
      expect(s.size - size).toBeGreaterThanOrEqual(70);
      size = s.size;
    }
    await builder.close();
  });

  it("writes the same file in one run, from a late start, and over restarts at three heights", async () => {
    const one = await run(rows, folder(), 0, 300);
    expect(hex(one)).toBe(hex(rows.file(300)));
    expect(hex(await run(rows, folder(), 260, 300))).toBe(hex(one));
    const dir = folder();
    await run(rows, dir, 5, 40);
    await run(rows, dir, 41, 41);
    await run(rows, dir, 140, 220);
    expect(hex(await run(rows, dir, 230, 300))).toBe(hex(one));
  });

  it("starts again after a start at a block without nullifiers, at that block and before the next nullifier", async () => {
    // Two blocks in a row without nullifiers, after some that have them.
    const empty = (h: number): boolean => !rows.rows.some((r) => r.height === h);
    const c = Array.from({ length: 200 }, (_, i) => 50 + i).find((h) => empty(h) && empty(h + 1))!;
    expect(rows.before(c)).toBeGreaterThan(0);
    const dir = folder();
    expect(hex(await run(rows, dir, c, c))).toBe(hex(rows.file(c)));
    // The record lies at the last block with nullifiers, so a restart checks it by that block's entries, counting nothing.
    const record = JSON.parse(readFileSync(join(dir, `${NULLIFIERS}.json`), "utf8")) as { height: number };
    expect(record.height).toBe(rows.through(c).at(-1)!.height);
    rows.taken();
    expect(hex(await run(rows, dir, c, c))).toBe(hex(rows.file(c)));
    expect(rows.taken().counts).toBe(0);
    expect(hex(await run(rows, dir, c + 1, c + 1))).toBe(hex(rows.file(c + 1)));
    expect(hex(await run(rows, dir, c + 1, 300))).toBe(hex(rows.file(300)));
  });

  it("starts again on a file whose record lies at a block without nullifiers when it holds every nullifier to it", async () => {
    const empty = (h: number): boolean => !rows.rows.some((r) => r.height === h);
    const c = Array.from({ length: 200 }, (_, i) => 50 + i).find(empty)!;
    // The catch-up's last entries written at the start's height, a block that spent none.
    const written = async (bytes: Uint8Array): Promise<string> => {
      const dir = folder();
      const file = await AppendOnlyFile.open(dir, NULLIFIERS, { windowHeights: 20 });
      await file.append(c, bytes);
      await file.close();
      return dir;
    };
    const whole = await written(rows.file(c));
    expect(hex(await run(rows, whole, c, c))).toBe(hex(rows.file(c)));
    expect(hex(await run(rows, whole, c + 10, 300))).toBe(hex(rows.file(300)));
    // One entry short of the nullifiers to that block: not the chain's.
    const short = await written(rows.file(c).subarray(0, -7));
    await expect(new NullifierBuilder().start(startOf(rows, short, c))).rejects.toThrow(
      new RegExp(`holds ${rows.before(c) - 1} entries at height ${c}, a block without nullifiers, where the chain has ${rows.before(c)}`),
    );
  });

  it("fails a start on a file that is not the chain's: its last entries, part entries, damaged bytes, above the start", async () => {
    const dir = folder();
    await run(rows, dir, 30, 60);
    // Another chain's last block at the file's height.
    const other = new StoredRows(rows.rows.map((r) => (r.height === rows.through(60).at(-1)!.height ? { ...r, nullifier: Uint8Array.from(r.nullifier).fill(9, 0, 7) } : r)));
    await expect(new NullifierBuilder().start(startOf(other, dir, 70))).rejects.toThrow(/last entries are not the nullifiers of block/);
    await expect(new NullifierBuilder().start(startOf(rows, dir, 59))).rejects.toThrow(/above the start's 59/);
    // Its bytes changed: they no longer hash to the file's record.
    const data = join(dir, NULLIFIERS);
    const changed = readFileSync(data);
    changed[3] = changed[3]! ^ 1;
    writeFileSync(data, changed);
    await expect(new NullifierBuilder().start(startOf(rows, dir, 70))).rejects.toThrow(/do not hash to its record/);
    // The same file, started again unchanged, is accepted.
    changed[3] = changed[3]! ^ 1;
    writeFileSync(data, changed);
    expect(hex(await run(rows, dir, 70, 70))).toBe(hex(rows.file(70)));
  });
});
