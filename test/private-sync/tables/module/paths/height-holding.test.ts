import { describe, expect, it } from "vitest";
import { TREE_AT_SQL } from "../../../../../src/backbone/core-ledger-state/sql.js";
import { heightHolding as outputsHeightHolding } from "../../../../../src/features/mod-shielded-outputs/rows.js";
import type { RowRead } from "../../../../../src/private-sync/tables/module/index.js";
import { heightHolding, type StoredTree, type TreeRows } from "../../../../../src/private-sync/tables/module/paths/rows.js";

/**
 * The searches for the block holding a tree position over rows stored only where the tree changes
 * (`src/private-sync/tables/module/paths/rows.ts`, `src/features/mod-shielded-outputs/rows.ts`): each gives the first
 * height after which the tree holds the position, and a step whose change row already holds it goes on from that row's
 * height, so a search over a long range with few changes reads few rows.
 */

/** A tree that grows by `size` at each of `changes` (height → size after it), from size 0 at height 0. */
function changeRows(changes: readonly [number, number][]): (height: number) => { since: number; size: number } {
  const rows: [number, number][] = [[0, 0], ...changes];
  return (height) => {
    const [since, size] = rows.filter(([h]) => h <= height).at(-1) as [number, number];
    return { since, size };
  };
}

/** The answer a search must give: the first height after which the tree holds `position`. */
const holding = (at: (h: number) => { size: number }, position: number, high: number): number => {
  for (let h = 0; h <= high; h++) if (at(h).size > position) return h;
  throw new Error("not held");
};

/** A read answering the Zswap tree's `treeAt` statement from `at`, counting the statements. */
function treeRead(at: (height: number) => { since: number; size: number }, high: number): RowRead & { reads: number } {
  const read = {
    height: BigInt(high),
    reads: 0,
    async query(sql: string, params: unknown[] = []) {
      if (sql !== TREE_AT_SQL.zswap) throw new Error(`no answer for ${sql}`);
      read.reads += 1;
      const { since, size } = at(Number(params[0]));
      return [{ covered: true, height: BigInt(since), first_free: BigInt(size), root: new Uint8Array(1) }];
    },
  };
  return read;
}

/** The same tree as a builder's rows, counting the reads. */
function treeRows(at: (height: number) => { since: number; size: number }): TreeRows & { reads: number } {
  const rows = {
    reads: 0,
    async tree(_read: RowRead, height: number): Promise<StoredTree> {
      rows.reads += 1;
      const { since, size } = at(height);
      return { size, root: new Uint8Array(32), since };
    },
    async outputs() {
      return [];
    },
  };
  return rows;
}

const HIGH = 1_000_000;
/** Three changes over a million heights: 4 positions at 10, 6 more at 500,001, 1 more at 999,999. */
const AT = changeRows([[10, 4], [500_001, 10], [999_999, 11]]);

describe("the search for the block holding a position, over change rows", () => {
  it("gives the first height after which the tree holds each position, for any low bound not past it", async () => {
    for (const position of [0, 3, 4, 9, 10]) {
      const want = holding(AT, position, HIGH);
      for (const low of [0, Math.max(0, want - 1), want]) {
        expect(await heightHolding(treeRows(AT), {} as RowRead, position, low, HIGH, "test"), `${position} from ${low}`).toBe(want);
        expect(await outputsHeightHolding(treeRead(AT, HIGH), position, low, HIGH), `${position} from ${low}`).toBe(want);
      }
    }
  });

  it("goes on from the change row's height: a position held since an early change takes a handful of reads, not one per halving", async () => {
    // A plain halving of a million heights reads 20 rows; the change at 10 ends it after the first step's row.
    const rows = treeRows(AT);
    expect(await heightHolding(rows, {} as RowRead, 2, 0, HIGH, "test")).toBe(10);
    expect(rows.reads).toBeLessThanOrEqual(6);
    const read = treeRead(AT, HIGH);
    expect(await outputsHeightHolding(read, 2, 0, HIGH)).toBe(10);
    expect(read.reads).toBeLessThanOrEqual(6);
  });
});
