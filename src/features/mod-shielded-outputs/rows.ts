/**
 * What `mod-shielded-outputs` reads of the core: the stored shielded outputs (`core_ledger_state.zswap_outputs`, the
 * item `ledger-events`: commitment, tree position, evidence and ciphertext) and the Zswap tree's size after a block
 * (`first_free` of the last `core_ledger_state.zswap_tree` row at or below it, the item `ledger-state`, through
 * `treeAt`, which refuses a height above the committed one or outside the heights `core-ledger-state` stored). Every
 * read selects rows by height, so a read whose committed height is later than the height asked gives that height's rows.
 *
 * **A position among the rows.** No stored value maps a tree position to its block, and the outputs table has no index
 * on `tree_index`. {@link heightHolding} finds the block holding a position by a search over the tree's change rows: a
 * halving of the heights in which each step reads the change row at or below the middle by primary key, and a step
 * whose row already holds the position goes on from that row's height, where the size last changed. The outputs of a
 * height range are then read by the outputs' primary key, which starts with the height, and cut to the positions
 * wanted.
 */

import { treeAt, ZSWAP_OUTPUTS_TABLE } from "../../backbone/core-ledger-state/sql.js";
import { OUTPUT_CIPHERTEXT_BYTES, OUTPUT_COMMITMENT_BYTES } from "../../private-sync/tables/index.js";
import type { RowRead } from "../../private-sync/tables/module/index.js";

/** The outputs of the blocks `$1` to `$2`, in chain order: what a read record takes of each. */
const OUTPUTS_SQL = `SELECT height, tree_index, commitment, evidence, ciphertext FROM ${ZSWAP_OUTPUTS_TABLE}
  WHERE height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

/** A stored shielded output, as its read record takes it. */
export interface StoredOutput {
  readonly height: number;
  /** Its tree position. */
  readonly position: number;
  /** Its 32-byte commitment. */
  readonly commitment: Uint8Array;
  /** Its 224-byte ciphertext; null when its evidence is not a ciphertext (`none`, `public`). */
  readonly ciphertext: Uint8Array | null;
}

/** A `bigint` column as a number: the drivers give a string, a `bigint` or a number. */
function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`mod-shielded-outputs: ${what} is ${String(value)}, not a whole number`);
  return n;
}

/** A `bytea` column of `length` bytes, as its own bytes. */
function bytesOf(value: unknown, length: number, what: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new TypeError(`mod-shielded-outputs: ${what} is not ${length} bytes`);
  }
  return Uint8Array.from(value);
}

/** The stored outputs of the blocks `from` to `to`, both included, in chain order. */
export async function outputsBetween(read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
  if (to < from) return [];
  const rows = await read.query(OUTPUTS_SQL, [from, to]);
  return rows.map((row) => {
    const height = whole(row.height, "a shielded output's height");
    const position = whole(row.tree_index, `a shielded output's tree position at height ${height}`);
    const at = `the shielded output at height ${height}, position ${position}`;
    return {
      height,
      position,
      commitment: bytesOf(row.commitment, OUTPUT_COMMITMENT_BYTES, `the commitment of ${at}`),
      ciphertext: row.evidence === "ciphertext" ? bytesOf(row.ciphertext, OUTPUT_CIPHERTEXT_BYTES, `the ciphertext of ${at}`) : null,
    };
  });
}

/**
 * The Zswap tree's size after block `height` and the height of the change row that gives it (the tree has had that
 * size since); throws where `treeAt` refuses.
 */
async function sizeAfter(read: RowRead, height: number): Promise<{ readonly size: number; readonly since: number }> {
  const tree = await treeAt(read, "zswap", BigInt(height));
  return { size: whole(tree.firstFree, `the Zswap tree's size at height ${height}`), since: whole(tree.since, `a Zswap tree row's height`) };
}

/** The Zswap tree's size after block `height`; throws where `treeAt` refuses. */
export async function treeSizeAfter(read: RowRead, height: number): Promise<number> {
  return (await sizeAfter(read, height)).size;
}

/** The outputs before block `height`: the tree's size after the block before it, 0 for the genesis block. */
export async function outputsBefore(read: RowRead, height: number): Promise<number> {
  return height === 0 ? 0 : treeSizeAfter(read, height - 1);
}

/**
 * The block holding tree position `position`: the first height in [`low`, `high`] after which the tree holds it. `low`
 * is a height known not to be past that block, and the tree after `high` must hold the position. A step whose change
 * row holds the position goes on from that row's height: the size is the same at every height from it to the middle.
 */
export async function heightHolding(read: RowRead, position: number, low: number, high: number): Promise<number> {
  let lo = low;
  let hi = high;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const { size, since } = await sizeAfter(read, mid);
    if (size > position) hi = Math.max(lo, since);
    else lo = mid + 1;
  }
  return lo;
}
