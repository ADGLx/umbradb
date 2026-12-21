import { describe, expect, it } from "vitest";

import { MarkError, NullifierMarks } from "../../../src/features/mod-shielded-nullifiers/marks.js";
import { PAGE_ROWS } from "../../../src/features/mod-shielded-nullifiers/sql.js";
import { entriesBefore, type NullifierRun, nullifierSource } from "../../../src/features/mod-shielded-nullifiers/source.js";
import type { FileState } from "../../../src/private-sync/tables/files/index.js";
import type { RecordSource } from "../../../src/private-sync/tables/follow/index.js";
import { StoredRows } from "./stored-rows.js";

/**
 * The nullifier table's source over a stand-in read of the stored rows: counts at the latest height, inside the file's
 * window and behind it; records of positions at a height's edges, inside one block, across heights without
 * nullifiers, before their marks exist, twice; a read beside the chain; the reads it costs; and the marks' checks.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A chain of about 9,000 nullifiers over 400 heights, many heights without one. */
const rows = StoredRows.generated("nullifier source", 400, { most: 45, sharedEvery: 11 });
const LATEST = 300;

/**
 * A run as a builder holds it after following to `LATEST`: a window of the file's states for the last `window`
 * heights, the marks of `marks` (none but (0, 0) by default) at `spacing`.
 */
function runOf(options: { readonly window?: number; readonly spacing?: number; readonly marks?: readonly [number, number][] } = {}): NullifierRun {
  const window = options.window ?? 0;
  const states = new Map<number, FileState>();
  for (let h = LATEST - window + 1; h <= LATEST; h++) states.set(h, { height: h, size: 7 * rows.before(h + 1), contentHash: "" });
  const marks = new NullifierMarks(options.spacing ?? 256);
  for (const [h, b] of options.marks ?? []) marks.add(h, b);
  return { file: { stateAt: (h: number) => states.get(h) }, marks, at: LATEST, tip: { height: LATEST + 1, before: rows.before(LATEST + 1) } };
}

async function all(source: RecordSource, height: number, first: number, end: number): Promise<{ records: Uint8Array[]; pieces: number }> {
  const records: Uint8Array[] = [];
  let pieces = 0;
  for await (const piece of source.read(height, first, end)) {
    pieces++;
    records.push(...piece);
  }
  return { records, pieces };
}

const expected = (height: number, first: number, end: number): string[] => rows.records(height).slice(first, end).map(hex);

describe("the nullifier table's source", () => {
  it("counts at the latest height from the entries held, inside the window from the file's states, behind it from the rows", async () => {
    const run = runOf({ window: 5 });
    const reads = rows.reads();
    const source = nullifierSource(run, reads);
    rows.taken();
    expect(await source.count(LATEST)).toBe(rows.before(LATEST + 1));
    expect(await source.count(LATEST - 3)).toBe(rows.before(LATEST - 2));
    expect(rows.taken()).toEqual({ height: 0, after: 0, counts: 0 });
    expect(await source.count(150)).toBe(rows.before(151));
    // Behind the window: the heights 0 to 150 counted per height, in one statement of 10,000 heights.
    expect(rows.taken()).toEqual({ height: 0, after: 0, counts: 1 });
    // Marks were made on the way: a count near them reads only the heights after the mark below.
    const marks = run.marks.size;
    expect(marks).toBeGreaterThan(5);
    expect(await source.count(140)).toBe(rows.before(141));
    expect(await source.count(0)).toBe(0);
    expect(run.marks.size).toBe(marks);
    expect(reads.opened()).toBe(3);
    await expect(source.count(LATEST + 1)).rejects.toThrow(/not given yet/);
  });

  it("reads the records of positions in chain order: a height's edges, inside one block, across heights without nullifiers", async () => {
    const source = nullifierSource(runOf(), rows.reads());
    const height = rows.rows.find((r) => r.height > 120 && rows.rows.filter((s) => s.height === r.height).length > 3)!.height;
    const [a, b] = [rows.before(height), rows.before(height + 1)];
    for (const [first, end, what] of [
      [a, b, "one block, from its first to its last"],
      [a + 1, b - 1, "inside one block"],
      [a - 1, b + 1, "a block and one record either side"],
      [0, 1, "the first"],
      [0, rows.before(LATEST + 1), "every record at the latest height"],
      [a, a, "none"],
    ] as const) {
      const got = await all(source, LATEST, first, end);
      expect(got.records.map(hex), what).toEqual(expected(LATEST, first, end));
      for (const record of got.records) expect(record.length).toBe(33);
    }
    const empty = Array.from({ length: LATEST }, (_, h) => h).filter((h) => h > 10 && rows.before(h) === rows.before(h + 1));
    expect(empty.length, "the chain has heights without nullifiers").toBeGreaterThan(2);
    const across = rows.before(empty[1]!);
    expect((await all(source, LATEST, across - 2, across + 2)).records.map(hex)).toEqual(expected(LATEST, across - 2, across + 2));
  });

  it("reaches a range before its marks exist by counting forward, then reads few rows; the same range twice reads the same", async () => {
    const run = runOf();
    const reads = rows.reads();
    const source = nullifierSource(run, reads);
    const first = rows.before(250) + 3;
    const end = first + 600;
    rows.taken();
    const once = await all(source, LATEST, first, end);
    expect(once.records.map(hex)).toEqual(expected(LATEST, first, end));
    const cost = rows.taken();
    // Counted forward from (0, 0) in one statement, then the rows from a mark within 256 of the position (and a block).
    expect(cost.counts).toBe(1);
    expect(cost.after).toBeLessThanOrEqual(2);
    const twice = await all(source, LATEST, first, end);
    expect(twice.records.map(hex)).toEqual(once.records.map(hex));
    const again = rows.taken();
    expect(again.counts).toBe(0);
    // Each statement in a read of its own; a piece is one page or less.
    expect(reads.opened()).toBe(cost.counts + cost.after + again.after);
    expect(once.pieces).toBe(cost.after);
    expect(once.pieces).toBeGreaterThanOrEqual(Math.ceil(600 / PAGE_ROWS));
  });

  it("reads a height behind the latest as it was, beside the later rows, and refuses positions past it", async () => {
    const source = nullifierSource(runOf(), rows.reads());
    const count = await source.count(200);
    expect(count).toBe(rows.before(201));
    expect((await all(source, 200, count - 10, count)).records.map(hex)).toEqual(expected(200, count - 10, count));
    await expect(all(source, 200, count - 10, count + 1)).rejects.toThrow(new RegExp(`hold ${count} nullifiers up to height 200, fewer than the ${count + 1}`));
    await expect(all(source, 200, 5, 4)).rejects.toThrow(/no records \[5, 4\)/);
  });

  it("reads the same records for each table after a split: the same range given twice by two tables", async () => {
    const source = nullifierSource(runOf({ spacing: 64 }), rows.reads());
    const unit = 1920;
    for (const first of [0, unit, 2 * unit]) {
      const [a, b] = await Promise.all([all(source, LATEST, first, first + unit), all(source, LATEST, first, first + unit)]);
      expect(a.records.map(hex)).toEqual(expected(LATEST, first, first + unit));
      expect(b.records.map(hex)).toEqual(a.records.map(hex));
    }
  });

  it("throws when a mark disagrees with the rows: the file and the stored rows differ", async () => {
    const h = 200;
    const wrong = rows.before(h) + 1;
    const source = nullifierSource(runOf({ marks: [[h, wrong]] }), rows.reads());
    await expect(all(source, LATEST, rows.before(h) - 5, rows.before(h) + 5)).rejects.toThrow(MarkError);
    const marks = new NullifierMarks(16);
    marks.add(100, 50);
    expect(() => marks.add(100, 51)).toThrow(/51 nullifiers before height 100 disagrees with 50/);
    expect(() => marks.add(120, 40)).toThrow(MarkError);
    expect(() => marks.add(90, 60)).toThrow(MarkError);
    expect(await entriesBefore(runOf(), (sql, params) => rows.read().query(sql, params), 0)).toBe(0);
  });
});
