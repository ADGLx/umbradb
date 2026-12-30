import { describe, expect, it } from "vitest";

import { type BlockPlan, type NameState, planBlock, recordsPerTable, servedAfter } from "../../../../src/private-sync/tables/follow/index.js";
import {
  blocksOfLeaves,
  IPIR_SP_1,
  NULLIFIER_RECORD,
  nullifierRecord,
  placeRecord,
  recordCells,
  recordsPerBlock,
  recordGeometry,
} from "../../../../src/private-sync/tables/index.js";
import { patched, shieldedMainnet } from "../manifests.js";
import { seeded } from "../random.js";

/**
 * The cells one chain block writes and the column blocks it changes, as the planner computes them, case by case on
 * the design's profile; and the tie to the manifest's rules: the blocks of new leaves are `blocksOfLeaves`'s.
 */

const p = IPIR_SP_1;
const random = seeded(4242);
const bytes = (length: number): Uint8Array => Uint8Array.from({ length }, () => random.int(0, 255));
const records = (n: number, size = 98): Uint8Array[] => Array.from({ length: n }, () => bytes(size));

const commitments = (count: number, over: Partial<NameState> = {}): NameState => ({
  layout: "records",
  recordBytes: 98,
  tables: 1,
  rows: 2048,
  capacity: 4,
  count,
  served: Math.max(1, Math.ceil(count / 83_968)),
  ...over,
});

const fits = (plan: ReturnType<typeof planBlock>): BlockPlan => {
  if (plan.kind !== "fits") throw new Error("the block does not fit");
  return plan;
};

/** The changed blocks of a plan as `table/block`. */
const changedOf = (plan: BlockPlan): string[] => plan.tables.flatMap((t) => t.blocks.map((b) => `${t.table}/${b.block}`));

describe("a chain block of a records name", () => {
  it("writes appended records in the open block only", () => {
    const appended = records(3);
    const plan = fits(planBlock(p, commitments(100), { appended }));
    expect(plan).toMatchObject({ count: 103, served: 1 });
    expect(changedOf(plan)).toEqual(["0/0"]);
    // Records 100 to 102 lie side by side in one row: one run.
    const runs = plan.tables[0]!.blocks[0]!.runs;
    expect(runs).toHaveLength(1);
    const place = placeRecord(p, 98, { rows: 2048, tables: 1 }, 100);
    expect(runs[0]).toMatchObject({ row: place.row, col: place.firstColumn });
    expect(runs[0]!.cells.subarray(49, 98)).toEqual(recordCells(appended[1]!));
  });

  it("changes two blocks and serves one more when its records fill the open block and start the next", () => {
    const plan = fits(planBlock(p, commitments(83_967), { appended: records(2) }));
    expect(plan).toMatchObject({ count: 83_969, served: 2 });
    expect(changedOf(plan)).toEqual(["0/0", "0/1"]);
  });

  it("gives a table that received nothing no work", () => {
    const plan = fits(planBlock(p, commitments(500), {}));
    expect(plan).toEqual({ kind: "fits", count: 500, served: 1, tables: [] });
  });

  it("writes the first record of a table that started empty", () => {
    const plan = fits(planBlock(p, commitments(0), { appended: records(1) }));
    expect(changedOf(plan)).toEqual(["0/0"]);
    expect(plan.tables[0]!.blocks[0]!.runs[0]).toMatchObject({ row: 0, col: 0 });
  });

  it("alternates records between two balanced tables, each with its own open block", () => {
    const plan = fits(planBlock(p, commitments(10, { tables: 2 }), { appended: records(4) }));
    expect(changedOf(plan)).toEqual(["0/0", "1/0"]);
    expect(plan.tables.map((t) => t.blocks[0]!.runs.reduce((n, r) => n + r.cells.length, 0))).toEqual([2 * 49, 2 * 49]);
  });

  it("serves the next block in every table when the fullest opens it, zeros in the others", () => {
    // Both tables hold 83,968 records (block 0 full): the next record, key 2 × 83,968, opens table 0's block 1.
    const plan = fits(planBlock(p, commitments(2 * 83_968, { tables: 2, served: 1 }), { appended: records(1) }));
    expect(plan.served).toBe(2);
    expect(changedOf(plan)).toEqual(["0/1", "1/1"]);
    expect(plan.tables[0]!.blocks[0]!.runs).toHaveLength(1);
    expect(plan.tables[1]!.blocks[0]!.runs).toEqual([]);
  });

  it("rewrites the last 4 bytes of an older first coin in its own block, beside an append", () => {
    const state: NameState = { layout: "records", recordBytes: 64, tables: 1, rows: 2048, capacity: 4, count: 131_072 + 10, served: 2 };
    const appended = records(1, 64);
    const spent = Uint8Array.of(1, 2, 3, 4);
    const plan = fits(planBlock(p, state, { appended, rewritten: [{ key: 7, offset: 60, bytes: spent }] }));
    expect(changedOf(plan)).toEqual(["0/0", "0/1"]);
    expect(plan.tables[0]!.blocks[0]!.runs[0]).toMatchObject({ row: 0, col: 7 * 32 + 30 });
  });

  it("writes both in one compile when the rewrite falls in the open block", () => {
    const state: NameState = { layout: "records", recordBytes: 64, tables: 1, rows: 2048, capacity: 4, count: 100, served: 1 };
    const plan = fits(planBlock(p, state, { appended: records(1, 64), rewritten: [{ key: 3, offset: 60, bytes: Uint8Array.of(9, 9, 9, 9) }] }));
    expect(changedOf(plan)).toEqual(["0/0"]);
    expect(plan.tables[0]!.blocks[0]!.runs).toHaveLength(2);
  });

  it("writes a record appended and rewritten in the same block with its rewritten bytes last", () => {
    const state: NameState = { layout: "records", recordBytes: 64, tables: 1, rows: 2048, capacity: 4, count: 63, served: 1 };
    const record = records(1, 64)[0]!;
    const plan = fits(planBlock(p, state, { appended: [record], rewritten: [{ key: 63, offset: 60, bytes: Uint8Array.of(5, 6, 7, 8) }] }));
    const runs = plan.tables[0]!.blocks[0]!.runs;
    // Record 63 is the row's last slot: its 32 cells end at column 2047; the rewrite's 2 cells are written after them.
    expect(runs.map((r) => [r.row, r.col, r.cells.length])).toEqual([
      [0, 63 * 32, 32],
      [0, 63 * 32 + 30, 2],
    ]);
    expect([...runs[1]!.cells]).toEqual([0x0605, 0x0807]);
  });

  it("refuses a rewrite of a record not held, and a record of another size", () => {
    expect(() => planBlock(p, commitments(5), { rewritten: [{ key: 5, offset: 0, bytes: bytes(2) }] })).toThrow(/past the 5/);
    expect(() => planBlock(p, commitments(5), { appended: [bytes(33)] })).toThrow(/a record is 98 bytes/);
  });

  it("says when the allocation does not hold the block's records", () => {
    const full = commitments(4 * 83_968 - 1);
    expect(recordsPerTable(p, full) - full.count).toBe(1);
    expect(fits(planBlock(p, full, { appended: records(1) })).served).toBe(4);
    expect(planBlock(p, full, { appended: records(2) })).toEqual({ kind: "full", count: 4 * 83_968 + 1 });
  });
});

/** The shielded manifest with `commitments` and `paths` at a tree of `leaves`, one table each of the shapes given. */
function shieldedAt(leaves: number, paths: { rows: number; cols: number; tables: number }) {
  const cols = Math.max(1, Math.ceil(leaves / 83_968)) * 2048;
  return patched(shieldedMainnet(), {
    names: {
      commitments: { entries: leaves, tables: 1, rows: 2048, cols: Math.min(cols, 2048 * 64) },
      paths: paths,
      nullifiers: null,
    },
  });
}

describe("a chain block of a group table", () => {
  const groups = (leaves: number, over: Partial<NameState> = {}): NameState => {
    const state: NameState = { layout: "groups", recordBytes: 8192, tables: 1, rows: 2048, capacity: 8, count: leaves, served: 2, ...over };
    return { ...state, served: servedAfter(p, { ...state, served: 0 }, leaves) };
  };

  const cases: [string, number, number, Partial<NameState>?][] = [
    ["leaves inside one half", 10, 20],
    ["leaves across the two halves of a group", 120, 140],
    ["leaves across groups", 250, 600],
    ["leaves across a row's last group into the next unit", 2048 * 256 - 3, 2048 * 256 + 5],
    ["leaves of two balanced tables", 255, 1100, { tables: 2 }],
  ];
  for (const [what, first, end, over] of cases) {
    it(`changes the blocks blocksOfLeaves names: ${what}`, () => {
      const state = groups(first, over);
      const plan = fits(planBlock(p, state, { appended: Array.from({ length: end - first }, () => bytes(32)) }));
      const manifest = shieldedAt(end, { rows: 2048, cols: plan.served * 2048, tables: state.tables });
      const named = blocksOfLeaves(manifest, "paths", [first, end]).map((m) => `${m.table}/${m.block}`);
      const opened = plan.served > state.served;
      // A unit newly served is compiled whole (both halves, in every table); blocksOfLeaves names the halves written.
      if (!opened) expect(changedOf(plan)).toEqual(named);
      else for (const block of named) expect(changedOf(plan)).toContain(block);
    });
  }

  it("rewrites a leaf of an old group in place, alone and beside new leaves", () => {
    const state = groups(5 * 256);
    const alone = fits(planBlock(p, state, { rewritten: [{ key: 300, offset: 0, bytes: bytes(32) }] }));
    expect(changedOf(alone)).toEqual(["0/0"]);
    expect(alone.tables[0]!.blocks[0]!.runs[0]).toMatchObject({ row: 1, col: (300 - 256) * 16 });
    const beside = fits(planBlock(p, state, { appended: [bytes(32)], rewritten: [{ key: 256 + 200, offset: 16, bytes: bytes(16) }] }));
    expect(changedOf(beside)).toEqual(["0/0", "0/1"]);
    expect(beside.tables[0]!.blocks[1]!.runs[0]).toMatchObject({ row: 1, col: 2048 + (200 - 128) * 16 + 8 });
  });

  it("refuses a leaf that is not 32 bytes", () => {
    expect(() => planBlock(p, groups(10), { appended: [bytes(31)] })).toThrow(/32 bytes/);
  });
});

describe("a chain block of the nullifier name, a records table", () => {
  // At 2,048 rows a row of a column block holds 120 records of 17 cells: 245,760 records a block.
  const perBlock = 2048 * 120;
  const nullifiers = (count: number, over: Partial<NameState> = {}): NameState => ({
    layout: "records",
    recordBytes: NULLIFIER_RECORD.bytes,
    tables: 1,
    rows: 2048,
    capacity: 3,
    count,
    served: Math.max(1, Math.ceil(count / perBlock)),
    ...over,
  });
  /** The records of `n` nullifiers spent at height 7, the first at transaction `first`. */
  const spent = (n: number, first = 0): Uint8Array[] => Array.from({ length: n }, (_, i) => nullifierRecord(bytes(32), 7, first + i));

  it("writes each nullifier's record at its entry's position, the next entries side by side in the open block", () => {
    const records = spent(3);
    const plan = fits(planBlock(p, nullifiers(100), { appended: records }));
    expect(plan).toMatchObject({ count: 103, served: 1 });
    expect(changedOf(plan)).toEqual(["0/0"]);
    const runs = plan.tables[0]!.blocks[0]!.runs;
    // Entries 100 to 102 are slots 100 to 102 of row 0: one run of 3 × 17 cells.
    expect(runs.map((r) => [r.row, r.col, r.cells.length])).toEqual([[0, 100 * 17, 3 * 17]]);
    expect(placeRecord(p, NULLIFIER_RECORD.bytes, { rows: 2048, tables: 1 }, 101).firstColumn).toBe(101 * 17);
    expect(runs[0]!.cells.subarray(17, 34)).toEqual(recordCells(records[1]!));
  });

  it("serves the next block when the entries reach it, and balances two tables by position", () => {
    const plan = fits(planBlock(p, nullifiers(perBlock - 1), { appended: spent(2) }));
    expect(plan).toMatchObject({ count: perBlock + 1, served: 2 });
    expect(changedOf(plan)).toEqual(["0/0", "0/1"]);
    const two = fits(planBlock(p, nullifiers(10, { tables: 2 }), { appended: spent(4) }));
    expect(changedOf(two)).toEqual(["0/0", "1/0"]);
  });

  it("says when the allocation does not hold the block's nullifiers", () => {
    const full = nullifiers(3 * perBlock - 1);
    expect(recordsPerTable(p, full) - full.count).toBe(1);
    expect(planBlock(p, full, { appended: spent(2) })).toEqual({ kind: "full", count: 3 * perBlock + 1 });
  });
});

describe("the records of one table at its allocation", () => {
  it("counts records and groups", () => {
    const g = recordGeometry(p, 98);
    expect(recordsPerTable(p, { recordBytes: 98, rows: 2048, capacity: 2 })).toBe(2 * recordsPerBlock(g, 2048));
    expect(recordsPerTable(p, { recordBytes: 8192, rows: 2048, capacity: 4 })).toBe(2 * 2048);
    expect(recordsPerTable(p, { recordBytes: 33, rows: 2048, capacity: 2 })).toBe(2 * 2048 * 120);
  });
});
