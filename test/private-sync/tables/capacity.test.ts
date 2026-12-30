import { describe, expect, it } from "vitest";

import {
  type Allocation,
  allocationFor,
  capacityOf,
  IPIR_SP_1,
  memoryBytes,
  mostRecordsPerTable,
  NAMED_TABLES,
  namedTable,
  nextRecord,
  recordGeometry,
  servedCols,
  shapeFor,
  tablesFor,
} from "../../../src/private-sync/tables/index.js";
import { seeded } from "./random.js";

const p = IPIR_SP_1;

describe("the named tables and their default chunks", () => {
  it("lists the six tables of the two sync modules with the spec's chunks", () => {
    expect(NAMED_TABLES.map((t) => [t.module, t.name, t.recordBytes, t.layout, t.defaultChunk])).toEqual([
      ["mod-shielded", "commitments", 98, "records", 28_000],
      ["mod-shielded", "nullifiers", 33, "records", 28_000],
      ["mod-shielded", "paths", 8192, "groups", 110],
      ["mod-dust", "paths", 8192, "groups", 38_000],
      ["mod-dust", "first-coins", 64, "records", 110_000],
      ["mod-dust", "generation-paths", 8192, "groups", 420],
    ]);
    expect(namedTable("mod-dust", "paths").defaultChunk).toBe(38_000);
    expect(() => namedTable("mod-dust", "commitments")).toThrow(/mod-dust has no table commitments/);
  });
});

describe("balanced tables", () => {
  it("keeps one table while a shape holds the records, and gives the commitments table its first split at 21,495,809", () => {
    expect(tablesFor(p, 98, 0)).toEqual({ tables: 1, rows: 2048, cols: 2048 });
    expect(tablesFor(p, 98, 21_495_808)).toEqual({ tables: 1, rows: 16_384, cols: 65_536 });
    expect(tablesFor(p, 98, 21_495_809)).toMatchObject({ tables: 2 });
  });

  it("gives the spec's splits at 50 and 100 million outputs", () => {
    expect(tablesFor(p, 98, 50_000_000)).toEqual({ tables: 3, rows: 20_480, cols: 40_960 });
    expect(tablesFor(p, 98, 100_000_000)).toEqual({ tables: 5, rows: 20_480, cols: 49_152 });
    // Group tables are at most 8 blocks wide, so they split by rows: 195,313 and 390,625 groups.
    expect(tablesFor(p, 8192, Math.ceil(50_000_000 / 256))).toEqual({ tables: 2, rows: 24_576, cols: 16_384 });
    expect(tablesFor(p, 8192, Math.ceil(100_000_000 / 256))).toEqual({ tables: 3, rows: 32_768, cols: 16_384 });
    // The nullifier records, 120 a row of a block: one table at 10 and 50 million, two at 100 million.
    expect(tablesFor(p, 33, 10_000_000)).toEqual({ tables: 1, rows: 8192, cols: 22_528 });
    expect(tablesFor(p, 33, 50_000_000)).toEqual({ tables: 1, rows: 18_432, cols: 47_104 });
    expect(tablesFor(p, 33, 100_000_000)).toEqual({ tables: 2, rows: 18_432, cols: 47_104 });
  });

  it("gives a group table its first split past 131,072 groups (33,554,432 leaves), 4 groups a row of 32,768 rows", () => {
    expect(mostRecordsPerTable(p, 8192)).toBe(131_072);
    expect(tablesFor(p, 8192, 131_072)).toEqual({ tables: 1, rows: 32_768, cols: 16_384 });
    expect(tablesFor(p, 8192, 131_073)).toEqual({ tables: 2, rows: 18_432, cols: 16_384 });
    // 10 million leaves: one table, 8 blocks.
    expect(tablesFor(p, 8192, Math.ceil(10_000_000 / 256))).toEqual({ tables: 1, rows: 10_240, cols: 16_384 });
    // The most a table of records one block wide holds is unchanged: 2^30 cells.
    expect(mostRecordsPerTable(p, 98)).toBe(21_495_808);
    expect(mostRecordsPerTable(p, 64)).toBe(33_554_432);
    expect(mostRecordsPerTable(p, 33)).toBe(2 ** 19 * 120);
  });

  it("holds every record count it is given, in the fewest tables (seeded)", () => {
    const rng = seeded(2026);
    for (let i = 0; i < 300; i++) {
      const bytes = [98, 33, 64, 8192][i % 4]!;
      const records = rng.int(0, 120_000_000);
      const a = tablesFor(p, bytes, records);
      const g = recordGeometry(p, bytes);
      expect(a.tables * capacityOf(p, g, a)).toBeGreaterThanOrEqual(records);
      if (a.tables > 1) expect(shapeFor(p, bytes, Math.ceil(records / (a.tables - 1)))).toBeUndefined();
    }
  });
});

describe("chunks and capacity", () => {
  it("gives the six tables of Mainnet today: the next multiple of the chunk above the records, its shape and memory", () => {
    const gb = (bytes: number): number => Number((bytes / 1e9).toFixed(2));
    const cases = [
      ["mod-shielded", "commitments", 38_053, 56_000, 2048, 2048, 0.04],
      ["mod-shielded", "nullifiers", 38_053, 56_000, 2048, 2048, 0.04],
      ["mod-shielded", "paths", 149, 220, 2048, 4096, 0.08],
      ["mod-dust", "paths", 3647, 38_000, 10_240, 16_384, 0.6],
      ["mod-dust", "first-coins", 10_410, 110_000, 2048, 2048, 0.04],
      ["mod-dust", "generation-paths", 41, 420, 2048, 4096, 0.08],
    ] as const;
    for (const [module, name, entries, capacity, rows, cols, memory] of cases) {
      const t = namedTable(module, name);
      const build = allocationFor(p, t.recordBytes, { entries, chunk: t.defaultChunk });
      expect(build).toEqual({ tables: 1, rows, cols, capacity });
      expect(gb(memoryBytes(p, build))).toBe(memory);
    }
  });

  it("gives every name, one below, at and one above every multiple of its chunk up to 8 tables, the step's one allocation, which holds the records; tables never go down", () => {
    const random = seeded(0x137);
    for (const { module, name, recordBytes, defaultChunk: chunk } of NAMED_TABLES) {
      const g = recordGeometry(p, recordBytes);
      const of = (entries: number) => allocationFor(p, recordBytes, { entries, chunk });
      const has = ({ tables, rows, cols }: Allocation) => `${tables} × ${rows} × ${cols}`;
      let before: Allocation = of(0);
      let steps = 0;
      let switches = 0;
      let splits = 0;
      for (let multiple = 0; ; multiple += chunk, steps++) {
        const at = of(multiple);
        if (at.tables > 8) {
          // The last step of 8 tables ends here: no table of 8 would hold the next step.
          expect(before.tables, `${module} ${name}`).toBe(8);
          expect(multiple + chunk, `${module} ${name}`).toBeGreaterThan(8 * mostRecordsPerTable(p, recordBytes));
          break;
        }
        const ok = at.capacity === multiple + chunk && at.tables * capacityOf(p, g, at) >= at.capacity && at.tables >= before.tables;
        // Any other count of the step, its last one with them, has the same.
        const others = [multiple + 1, multiple + random.int(0, chunk - 1), multiple + chunk - 1].map(of);
        const same = others.every((b) => has(b) === has(at) && b.capacity === at.capacity);
        // The record that reaches the multiple says what it does to the tables.
        const kind = multiple === 0 ? undefined : nextRecord(p, recordBytes, { entries: multiple - 1, chunk, allocation: before }).kind;
        const switched = has(at) !== has(before);
        const said = multiple === 0 || (switched ? kind === (at.tables > before.tables ? "split" : "rebuild") : kind === "fits" || kind === "opens-block");
        if (!ok || !same || !said) expect.fail(`${module} ${name} at ${multiple}: ${JSON.stringify({ before, at, others, kind })}`);
        if (switched) switches++;
        if (at.tables > before.tables) splits++;
        before = at;
      }
      expect(splits, `${module} ${name}: splits`).toBe(7);
      expect(switches, `${module} ${name}: switches`).toBeGreaterThan(splits);
      expect(steps, `${module} ${name}: steps`).toBeGreaterThan(switches);
    }
  }, 60_000);

  it("an empty table is the smallest shape, and its capacity is one chunk", () => {
    expect(allocationFor(p, 98, { entries: 0, chunk: 1 })).toEqual({ tables: 1, rows: 2048, cols: 2048, capacity: 1 });
    expect(servedCols(p, 98, { tables: 1, rows: 2048, cols: 2048 }, 0)).toBe(2048);
    expect(servedCols(p, 8192, { tables: 1, rows: 2048, cols: 8192 }, 0)).toBe(4096);
  });

  it("refuses a chunk of no record, a count that is none, and a capacity no integer holds", () => {
    expect(() => allocationFor(p, 98, { entries: 5, chunk: 0 })).toThrow(RangeError);
    expect(() => allocationFor(p, 98, { entries: -1, chunk: 5 })).toThrow(RangeError);
    expect(() => allocationFor(p, 98, { entries: 5.5, chunk: 5 })).toThrow(RangeError);
    expect(() => allocationFor(p, 98, { entries: Number.MAX_SAFE_INTEGER, chunk: 10 })).toThrow(/a capacity/);
  });

  it("gives the columns a name serves: its fullest table's blocks, inside the allocation", () => {
    const allocation = { tables: 3, rows: 20_480, cols: 40_960 };
    expect(servedCols(p, 98, allocation, 50_000_000)).toBe(40_960);
    expect(servedCols(p, 98, allocation, 3 * 839_680)).toBe(2048);
    expect(servedCols(p, 98, allocation, 3 * 839_680 + 1)).toBe(4096);
    expect(() => servedCols(p, 98, allocation, 3 * 20 * 839_680 + 1)).toThrow(/do not fit/);
    expect(() => servedCols(p, 98, { tables: 1, rows: 2048, cols: 3000 }, 0)).toThrow(RangeError);
  });
});

describe("the next record, one below, at and one above each boundary", () => {
  /** What the record after `entries` does to the tables the name has at `entries`. */
  const next = (recordBytes: number, entries: number, chunk: number) =>
    nextRecord(p, recordBytes, { entries, chunk, allocation: allocationFor(p, recordBytes, { entries, chunk }) });
  const read = (entries: number, chunk = 28_000) => next(98, entries, chunk);

  it("a block's last record fits; the next opens a block; the one after fits in it", () => {
    // The step from 56,000 to 84,000 records has two blocks of 83,968.
    expect(read(83_966)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(read(83_967)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(read(83_968)).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 4096 });
    expect(read(83_969)).toEqual({ kind: "fits", table: 0, unit: 1, cols: 4096 });
    // An empty table: its first record opens block 0, inside the smallest shape.
    expect(read(0)).toEqual({ kind: "opens-block", table: 0, unit: 0, cols: 2048 });
  });

  it("a step's last record fits; the one that reaches a multiple with another allocation rebuilds, with room left in the tables", () => {
    const before = allocationFor(p, 98, { entries: 38_053, chunk: 28_000 });
    expect(before).toEqual({ tables: 1, rows: 2048, cols: 2048, capacity: 56_000 });
    expect(capacityOf(p, recordGeometry(p, 98), before)).toBe(83_968);
    expect(read(55_998)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(read(55_999)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 2048, cols: 4096, capacity: 84_000 } });
    expect(read(56_000)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
  });

  it("a multiple whose capacity has the same allocation changes nothing", () => {
    expect(read(27_999)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(read(28_000)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
  });

  it("refuses tables that are not those of the records: no server has them", () => {
    const at = (entries: number, allocation: Allocation) => () => nextRecord(p, 98, { entries, chunk: 28_000, allocation });
    expect(at(56_000, { tables: 1, rows: 2048, cols: 2048 })).toThrow(/56000 records with a chunk of 28000 have 1 tables of 2048 × 4096, not 1 of 2048 × 2048/);
    expect(at(55_999, { tables: 1, rows: 2048, cols: 4096 })).toThrow(RangeError);
    expect(at(1000, { tables: 3, rows: 2048, cols: 2048 })).toThrow(RangeError);
    expect(at(1000, { tables: 1, rows: 4096, cols: 2048 })).toThrow(RangeError);
  });

  it("the record that reaches a capacity past 2^30 cells splits the name instead", () => {
    expect(read(21_475_998)).toEqual({ kind: "fits", table: 0, unit: 31, cols: 65_536 });
    expect(read(21_475_999)).toMatchObject({ kind: "split", build: { tables: 2, capacity: 21_504_000 } });
    expect(read(21_476_000)).toMatchObject({ kind: "fits", table: 0 });
  });

  it("with N tables the boundaries are every table's: the last table's last record, then a block, a rebuild or a split", () => {
    // 50 million records are 3 tables of 20,480 rows, 839,680 records a block.
    const at = (entries: number) => read(entries, 50_000_000);
    expect(at(3 * 839_680 - 1)).toEqual({ kind: "fits", table: 2, unit: 0, cols: 2048 });
    expect(at(3 * 839_680)).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 4096 });
    expect(at(3 * 839_680 - 3)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(at(49_999_999)).toMatchObject({ kind: "split", build: { tables: 5, capacity: 100_000_000 } });
    expect(read(49_999_999, 10_000_000)).toMatchObject({ kind: "rebuild", build: { tables: 3, capacity: 60_000_000 } });
  });

  it("group records open two blocks at a time and rebuild at the multiple that takes two more", () => {
    const paths = (entries: number) => next(8192, entries, 110);
    expect(paths(2047)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 4096 });
    expect(paths(2048)).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 8192 });
    expect(paths(4068)).toEqual({ kind: "fits", table: 0, unit: 1, cols: 8192 });
    expect(paths(4069)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 2048, cols: 12_288, capacity: 4180 } });
    expect(paths(4095)).toEqual({ kind: "fits", table: 0, unit: 1, cols: 8192 });
    expect(paths(4096)).toEqual({ kind: "opens-block", table: 0, unit: 2, cols: 12_288 });
  });

  it("a group table at 8 blocks rebuilds with more rows, and splits past 32,768 rows", () => {
    const dust = (entries: number) => next(8192, entries, 38_000);
    // The Dust `paths` allocation today holds 4 × 10,240 groups.
    expect(dust(3647)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 4096 });
    expect(dust(37_998)).toEqual({ kind: "fits", table: 0, unit: 3, cols: 16_384 });
    expect(dust(37_999)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 20_480, cols: 16_384, capacity: 76_000 } });
    expect(dust(113_998)).toEqual({ kind: "fits", table: 0, unit: 3, cols: 16_384 });
    expect(dust(113_999)).toEqual({ kind: "split", build: { tables: 2, rows: 20_480, cols: 16_384, capacity: 152_000 } });
  });

  it("refuses a group allocation wider than 8 blocks; a table of records one block wide may be wider", () => {
    expect(() => servedCols(p, 8192, { tables: 1, rows: 6144, cols: 28_672 }, 3647)).toThrow(/at most 16384 columns/);
    expect(() => nextRecord(p, 8192, { entries: 3647, chunk: 38_000, allocation: { tables: 1, rows: 6144, cols: 28_672 } })).toThrow(/not 1 of 6144 × 28672/);
    expect(servedCols(p, 98, { tables: 1, rows: 16_384, cols: 30_720 }, 10_000_000)).toBe(30_720);
  });

  it("refuses a chunk of no record", () => {
    expect(() => nextRecord(p, 98, { entries: 0, chunk: 0, allocation: { tables: 1, rows: 2048, cols: 2048 } })).toThrow(/a chunk/);
  });
});

describe("the next nullifier, the next record of a table of records by position", () => {
  const nullifier = (entries: number, chunk = 28_000) => nextRecord(p, 33, { entries, chunk, allocation: allocationFor(p, 33, { entries, chunk }) });

  it("lands in the open block of its table: a block of 2,048 rows holds 245,760 records", () => {
    expect(allocationFor(p, 33, { entries: 38_053, chunk: 28_000 })).toEqual({ tables: 1, rows: 2048, cols: 2048, capacity: 56_000 });
    expect(nullifier(38_053)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(nullifier(223_998)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(nullifier(223_999)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 2048, cols: 4096, capacity: 252_000 } });
    expect(nullifier(245_759)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(nullifier(245_760)).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 4096 });
  });

  it("splits the name at the multiple whose capacity passes 62,914,560 records, the most of 2^30 cells, every record again at position mod (N + 1)", () => {
    expect(mostRecordsPerTable(p, 33)).toBe(62_914_560);
    expect(nullifier(62_887_998)).toMatchObject({ kind: "fits", table: 0, unit: 31 });
    expect(nullifier(62_887_999)).toMatchObject({ kind: "split", build: { tables: 2, capacity: 62_916_000 } });
    // With two tables, consecutive nullifiers alternate between them.
    expect([1000, 1001].map((entries) => nullifier(entries, 100_000_000))).toEqual([0, 1].map((table) => ({ kind: "fits", table, unit: 0, cols: 2048 })));
  });
});
