import { describe, expect, it } from "vitest";

import {
  capacityOf,
  colsFor,
  exchangeBytes,
  GROUP_TABLE_MAX_BLOCKS,
  IPIR_SP_1,
  maxColsFor,
  type Profile,
  recordGeometry,
  recordsPerBlock,
  type Shape,
  shapeFor,
  smallestShape,
  unitsOf,
} from "../../../src/private-sync/tables/index.js";
import { seeded } from "./random.js";

const p = IPIR_SP_1;

describe("a record's geometry", () => {
  it("gives E, S and the records a row of a block holds", () => {
    expect(recordGeometry(p, 98)).toEqual({ recordBytes: 98, cellsPerRecord: 49, blocksPerRecord: 1, recordsPerRow: 41 });
    expect(recordGeometry(p, 33)).toEqual({ recordBytes: 33, cellsPerRecord: 17, blocksPerRecord: 1, recordsPerRow: 120 });
    expect(recordGeometry(p, 64)).toEqual({ recordBytes: 64, cellsPerRecord: 32, blocksPerRecord: 1, recordsPerRow: 64 });
    expect(recordGeometry(p, 8192)).toEqual({ recordBytes: 8192, cellsPerRecord: 4096, blocksPerRecord: 2, recordsPerRow: 1 });
    // A record of an odd byte count takes a whole last cell; one of a whole block is one a row.
    expect(recordGeometry(p, 97).cellsPerRecord).toBe(49);
    expect(recordGeometry(p, 4096)).toMatchObject({ cellsPerRecord: 2048, blocksPerRecord: 1, recordsPerRow: 1 });
    expect(recordGeometry(p, 4098)).toMatchObject({ cellsPerRecord: 2049, blocksPerRecord: 2, recordsPerRow: 1 });
  });

  it("gives P, the records of a block (of S blocks when a record spans several)", () => {
    expect(recordsPerBlock(recordGeometry(p, 98), 2048)).toBe(83_968);
    expect(recordsPerBlock(recordGeometry(p, 98), 20_480)).toBe(839_680);
    expect(recordsPerBlock(recordGeometry(p, 64), 2048)).toBe(131_072);
    expect(recordsPerBlock(recordGeometry(p, 8192), 16_384)).toBe(16_384);
  });

  it("fills a column block before the next: the columns of a record count", () => {
    const read = recordGeometry(p, 98);
    expect(colsFor(p, read, 2048, 0)).toBe(2048);
    expect(colsFor(p, read, 2048, 83_968)).toBe(2048);
    expect(colsFor(p, read, 2048, 83_969)).toBe(4096);
    const group = recordGeometry(p, 8192);
    expect(colsFor(p, group, 2048, 1)).toBe(4096);
    expect(colsFor(p, group, 2048, 2049)).toBe(8192);
    expect(unitsOf(p, group, 8192)).toBe(2);
    expect(capacityOf(p, group, { rows: 2048, cols: 8192 })).toBe(4096);
    expect(capacityOf(p, read, { rows: 2048, cols: 4096 })).toBe(2 * 83_968);
  });

  it("refuses a record size of no byte, or one larger than a table", () => {
    expect(() => recordGeometry(p, 0)).toThrow(RangeError);
    expect(() => recordGeometry(p, 1.5)).toThrow(RangeError);
    expect(() => recordGeometry(p, 2 ** 31 + 2)).toThrow(/larger than one table/);
    expect(() => colsFor(p, recordGeometry(p, 98), 2048, -1)).toThrow(RangeError);
  });
});

describe("the shape rule, column block first", () => {
  const shape = (records: number, bytes: number) => shapeFor(p, bytes, records);

  it("gives the smallest table, 2,048 × 2,048, for no record", () => {
    expect(shape(0, 98)).toEqual({ rows: 2048, cols: 2048 });
    expect(shape(0, 33)).toEqual({ rows: 2048, cols: 2048 });
    expect(smallestShape(p, 98)).toEqual({ rows: 2048, cols: 2048 });
    // A group record spans two blocks, so its smallest table is one record wide.
    expect(shape(0, 8192)).toEqual({ rows: 2048, cols: 4096 });
    expect(smallestShape(p, 8192)).toEqual({ rows: 2048, cols: 4096 });
  });

  it("gives the measured shapes at 100,000, 1 and 2 million outputs", () => {
    expect(shape(100_000, 98)).toEqual({ rows: 2048, cols: 4096 });
    expect(shape(1_000_000, 98)).toEqual({ rows: 4096, cols: 12_288 });
    expect(shape(2_000_000, 98)).toEqual({ rows: 6144, cols: 16_384 });
  });

  it("gives 16,384 × 30,720 for 10 million commitments records: 14,336 rows of 17 blocks hold 9,992,192", () => {
    expect(shape(10_000_000, 98)).toEqual({ rows: 16_384, cols: 30_720 });
    expect(capacityOf(p, recordGeometry(p, 98), { rows: 14_336, cols: 34_816 })).toBe(9_992_192);
  });

  it("gives the group tables of 256 commitments, at most 8 column blocks wide", () => {
    expect(shape(Math.ceil(1e5 / 256), 8192)).toEqual({ rows: 2048, cols: 4096 });
    expect(shape(Math.ceil(1e6 / 256), 8192)).toEqual({ rows: 2048, cols: 8192 });
    expect(shape(Math.ceil(2e6 / 256), 8192)).toEqual({ rows: 4096, cols: 8192 });
    // 39,063 groups: the same cells as 8,192 × 20,480, in 8 blocks instead of 10.
    expect(shape(Math.ceil(1e7 / 256), 8192)).toEqual({ rows: 10_240, cols: 16_384 });
    // 195,313 groups need more than 4 groups a row of 32,768 rows: no one table holds them.
    expect(shape(Math.ceil(5e7 / 256), 8192)).toBeUndefined();
  });

  it("gives the three group tables at the groups of Mainnet today and at their capacities, the first multiple of each chunk above them", () => {
    // Today: shielded `paths` 149 groups, Dust `paths` 3,647, `generation-paths` 41.
    expect(shape(149, 8192)).toEqual({ rows: 2048, cols: 4096 });
    expect(shape(3647, 8192)).toEqual({ rows: 2048, cols: 8192 });
    expect(shape(41, 8192)).toEqual({ rows: 2048, cols: 4096 });
    // Their capacities: 220, 38,000 and 420 groups.
    expect(shape(220, 8192)).toEqual({ rows: 2048, cols: 4096 });
    expect(shape(38_000, 8192)).toEqual({ rows: 10_240, cols: 16_384 });
    expect(shape(420, 8192)).toEqual({ rows: 2048, cols: 4096 });
    // Without the cap 41,647 groups would take 6,144 × 28,672 (14 blocks).
    expect(shape(259, 8192)).toEqual({ rows: 2048, cols: 4096 });
    expect(shape(41_647, 8192)).toEqual({ rows: 12_288, cols: 16_384 });
    expect(shape(461, 8192)).toEqual({ rows: 2048, cols: 4096 });
  });

  it("caps only the group records: a table of records one block wide keeps every width up to 2^30 cells", () => {
    expect(GROUP_TABLE_MAX_BLOCKS).toBe(8);
    expect(maxColsFor(p, recordGeometry(p, 8192))).toBe(16_384);
    expect(maxColsFor(p, recordGeometry(p, 98))).toBe(2 ** 30 / 2048);
    expect(maxColsFor(p, recordGeometry(p, 33))).toBe(2 ** 30 / 2048);
    expect(maxColsFor(p, recordGeometry(p, 64))).toBe(2 ** 30 / 2048);
    // A record wider than the cap would still have a table one record wide.
    expect(maxColsFor(p, recordGeometry(p, 2048 * 2 * 9))).toBe(9 * 2048);
    // `commitments` at 10 million is 15 blocks wide, wider than a group table may be.
    expect(shape(10_000_000, 98)).toEqual({ rows: 16_384, cols: 30_720 });
  });

  it("gives every record one block wide the shape of the rule with no width limit (seeded)", () => {
    // The rule with no cap, written out here: the shape of fewest request plus answer bytes, then fewest cells.
    const uncapped = (bytes: number, records: number): Shape | undefined => {
      const g = recordGeometry(p, bytes);
      let best: Shape | undefined;
      for (let rows = p.ring; rows <= p.maxRows; rows += p.ring) {
        const cols = Math.max(1, Math.ceil(records / (rows * g.recordsPerRow))) * p.ring;
        if (rows * cols > p.maxCells) continue;
        const cost = exchangeBytes(p, { rows, cols });
        const bestCost = best === undefined ? Infinity : exchangeBytes(p, best);
        if (best === undefined || cost < bestCost || (cost === bestCost && rows * cols < best.rows * best.cols)) best = { rows, cols };
      }
      return best;
    };
    const rng = seeded(0xb10c);
    for (let i = 0; i < 600; i++) {
      const bytes = [98, 33, 64, rng.int(1, 4096)][i % 4]!;
      const records = rng.int(0, 40_000_000);
      expect(shape(records, bytes)).toEqual(uncapped(bytes, records));
    }
  });

  it("gives the first-coin tables", () => {
    expect(shape(10_410, 64)).toEqual({ rows: 2048, cols: 2048 });
    expect(shape(1_000_000, 64)).toEqual({ rows: 4096, cols: 8192 });
    expect(shape(10_000_000, 64)).toEqual({ rows: 12_288, cols: 26_624 });
  });

  it("gives no shape past 2^30 cells, and the last record count one table holds", () => {
    // 41 records a row of each block: at most 2^30 / 2,048 = 2^19 rows of blocks, 2^19 × 41 records.
    expect(shape(21_495_808, 98)).toEqual({ rows: 16_384, cols: 65_536 });
    expect(shape(21_495_809, 98)).toBeUndefined();
    expect(shape(50_000_000, 98)).toBeUndefined();
  });

  it("gives no group table past 32,768 rows of 4 groups: 131,072 groups, 33,554,432 leaves", () => {
    expect(shape(131_072, 8192)).toEqual({ rows: 32_768, cols: 16_384 });
    expect(shape(131_073, 8192)).toBeUndefined();
    // Half the cells would allow 262,144 groups at 16,384 × 65,536, 32 blocks wide.
    expect(shape(262_144, 8192)).toBeUndefined();
  });

  it("breaks a tie of bytes by fewer cells, then by fewer rows", () => {
    // A profile whose requests and answers cost nothing a row or a column: every shape that holds the records ties.
    // 2,048 × 8,192, 4,096 × 4,096 and 8,192 × 2,048 hold 4 blocks' worth in as many cells: the fewest rows wins.
    const flat: Profile = { ...p, queryBits: 0, answerBits: 0 };
    expect(shapeFor(flat, 98, 83_968 * 4)).toEqual({ rows: 2048, cols: 8192 });
  });
});

describe("the nullifier table, a table of records by the entry's position", () => {
  const nullifiers = (records: number) => shapeFor(p, 33, records);

  it("holds 120 records of 33 bytes a row of a column block", () => {
    const g = recordGeometry(p, 33);
    expect(recordsPerBlock(g, 2048)).toBe(245_760);
    expect(capacityOf(p, g, { rows: 2048, cols: 2048 })).toBe(245_760);
  });

  it("gives its shapes by the rule, as any table of records", () => {
    expect(nullifiers(0)).toEqual({ rows: 2048, cols: 2048 });
    // Mainnet today, and at a start with its six-month chunk.
    expect(nullifiers(38_053)).toEqual({ rows: 2048, cols: 2048 });
    expect(nullifiers(66_053)).toEqual({ rows: 2048, cols: 2048 });
    expect(nullifiers(1_000_000)).toEqual({ rows: 2048, cols: 10_240 });
    expect(nullifiers(2_000_000)).toEqual({ rows: 4096, cols: 10_240 });
    expect(nullifiers(10_000_000)).toEqual({ rows: 8192, cols: 22_528 });
    expect(nullifiers(50_000_000)).toEqual({ rows: 18_432, cols: 47_104 });
  });

  it("gives no shape past the records of 2^30 cells: 2^19 rows of blocks of 120", () => {
    expect(nullifiers(62_914_560)).toEqual({ rows: 16_384, cols: 65_536 });
    expect(nullifiers(62_914_561)).toBeUndefined();
  });
});
