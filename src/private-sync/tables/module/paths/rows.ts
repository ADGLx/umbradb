/**
 * What a `PathsBuilder` (`./builder.ts`) reads of a tree's stored rows, through {@link TreeRows}: the tree after each block (its
 * size, the first free position, and its root) and the tree's outputs in chain order (each its block, its position and
 * the 32 bytes the position stores). The sync module that registers the builder gives the rows object over its own
 * tables; tests give one without a database.
 *
 * Rows are selected by height, so a read whose committed height is later than the height asked gives that height's
 * rows.
 *
 * **A position among the rows.** No stored value maps a tree position to its block. {@link heightHolding} finds the
 * block holding a position by halving the heights on the stored sizes, one read a step (about 22 at 3.6 million
 * heights). Rows that store a tree only where it changes give, with each size, the height it has held since
 * ({@link StoredTree.since}); a step whose size holds the position then goes on from that height, so the search moves
 * from change to change. The outputs of a height range are then read and cut to the positions wanted.
 *
 * Each function names `who`, the submodule reading, in its errors.
 */

import type { RowRead } from "../builder.js";

/** An output as stored: the block it is in, its tree position and its commitment. */
export interface StoredOutput {
  readonly height: number;
  readonly position: number;
  /** The 32 bytes the position stores (its leaf is bytes 0 to 30). */
  readonly commitment: Uint8Array;
}

/** A tree after a block, as stored. */
export interface StoredTree {
  /** Its first free position. */
  readonly size: number;
  /** Its root, 32 little-endian bytes. */
  readonly root: Uint8Array;
  /**
   * The height from which the tree has had this size and root up to the block asked, when the rows know it (rows that
   * store the tree where it changes: the change row's height).
   */
  readonly since?: number;
}

/** A tree's stored rows, as a `PathsBuilder` reads them (see the module comment). */
export interface TreeRows {
  /** The tree after block `height`; throws when no state of that height is stored. */
  tree(read: RowRead, height: number): Promise<StoredTree>;
  /** The tree's outputs of the blocks `from` to `to`, both included, in chain order. */
  outputs(read: RowRead, from: number, to: number): Promise<StoredOutput[]>;
}

/**
 * The first height in [`low`, `high`] after whose block the tree holds `position`: the block holding it. `low` is a
 * height known not to be past it. Throws when the tree at `high` does not hold the position.
 */
export async function heightHolding(rows: TreeRows, read: RowRead, position: number, low: number, high: number, who: string): Promise<number> {
  if ((await rows.tree(read, high)).size <= position) throw new RangeError(`${who}: the tree at height ${high} does not hold position ${position}`);
  let lo = low;
  let hi = high;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const tree = await rows.tree(read, mid);
    // The size is the same at every height from `since` to `mid`, so none of them is past the block holding it.
    if (tree.size > position) hi = Math.max(lo, tree.since ?? mid);
    else lo = mid + 1;
  }
  return lo;
}

/**
 * The commitments of positions [`first`, `end`) as at `height` (the tree at `height` must hold them), each checked to
 * be the next position, and the height of the block holding the last: `low` is a height known not to be past the
 * block holding `first`.
 */
export async function commitmentsOf(
  rows: TreeRows,
  read: RowRead,
  range: { readonly first: number; readonly end: number; readonly height: number; readonly low?: number },
  who: string,
): Promise<{ readonly commitments: Uint8Array[]; readonly last: number }> {
  const { first, end, height } = range;
  if (end <= first) return { commitments: [], last: range.low ?? 0 };
  const from = await heightHolding(rows, read, first, range.low ?? 0, height, who);
  const to = await heightHolding(rows, read, end - 1, from, height, who);
  const commitments: Uint8Array[] = [];
  for (const output of await rows.outputs(read, from, to)) {
    if (output.position < first || output.position >= end) continue;
    const want = first + commitments.length;
    if (output.position !== want) {
      throw new Error(`${who}: the stored outputs give position ${output.position} at height ${output.height}, where position ${want} comes next`);
    }
    commitments.push(output.commitment);
  }
  if (commitments.length !== end - first) {
    throw new Error(`${who}: the stored outputs of heights ${from} to ${to} give ${commitments.length} of positions [${first}, ${end}), not ${end - first}`);
  }
  return { commitments, last: to };
}
