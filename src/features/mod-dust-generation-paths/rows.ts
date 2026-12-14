/**
 * What `mod-dust-generation-paths` reads of the stored chain: the Dust generation tree after each block (the last
 * `core_ledger_state.dust_generation_tree` row at or below it, through `treeAt`, which refuses a height above the
 * committed one or outside the heights `core-ledger-state` stored: `first_free`, its size, and `root`, its root) and its
 * leaves, from `core-dust-generations`: each first coin's (`core_dust_generations.first_coins`, appended at its
 * `generation_index`) and each generation update's (`core_dust_generations.updates`, a Night spent: the leaf at its
 * `generation_index` rewritten), both as `generation_leaf`, the 32 bytes the position stores.
 *
 * They are given to the module library's in-place path builder as its {@link InPlaceTreeRows}. The tree is read by
 * primary key; a block range's first coins and updates by each table's primary key, in chain order; the leaves of a
 * range of indexes as at a height by the index on `(generation_index, height)` of both tables, each first coin's leaf
 * replaced by its latest update's at or below the height. Every read is bounded below by the ledger era's first block
 * (generation indexes start again at 0 in each era).
 */

import { FIRST_COINS_TABLE, UPDATES_TABLE } from "../../backbone/core-dust-generations/sql.js";
import { treeAt } from "../../backbone/core-ledger-state/sql.js";
import { rootFromStored } from "../../private-sync/merkle/index.js";
import type { InPlaceTreeRows, PositionRange, PositionValue, RowRead, StoredLeaf, StoredTree } from "../../private-sync/tables/module/index.js";

const APPENDED_SQL = `SELECT height, generation_index, generation_leaf FROM ${FIRST_COINS_TABLE}
  WHERE height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

const REWRITTEN_SQL = `SELECT height, generation_index, generation_leaf FROM ${UPDATES_TABLE}
  WHERE height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

/** The leaves of indexes [$3, $4) as at height $2, from the era's first block $1. */
const VALUES_SQL = `SELECT f.generation_index,
    COALESCE((SELECT u.generation_leaf FROM ${UPDATES_TABLE} u
      WHERE u.generation_index = f.generation_index AND u.height >= $1::bigint AND u.height <= $2::bigint
      ORDER BY u.height DESC, u.tx_index DESC, u.event_index DESC LIMIT 1), f.generation_leaf) AS leaf
  FROM ${FIRST_COINS_TABLE} f
  WHERE f.generation_index >= $3::bigint AND f.generation_index < $4::bigint AND f.height >= $1::bigint AND f.height <= $2::bigint
  ORDER BY f.generation_index`;

/** A `bigint` column as a number: the drivers give a string, a `bigint` or a number. */
function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`mod-dust-generation-paths: ${what} is ${String(value)}, not a whole number`);
  return n;
}

/** A `bytea` column as its own bytes. */
function bytes(value: unknown, what: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError(`mod-dust-generation-paths: ${what} is not bytes`);
  return Uint8Array.from(value);
}

const leavesOf = (rows: readonly Record<string, unknown>[]): StoredLeaf[] =>
  rows.map((row) => {
    const height = whole(row.height, "a generation leaf's height");
    return { height, position: whole(row.generation_index, `a generation index at ${height}`), value: bytes(row.generation_leaf, `a generation leaf at ${height}`) };
  });

/** The Dust generation tree's rows as `core-ledger-state` and `core-dust-generations` store them. */
export const STORED_GENERATION_ROWS: InPlaceTreeRows = Object.freeze({
  async tree(read: RowRead, height: number): Promise<StoredTree> {
    const tree = await treeAt(read, "dust-generation", BigInt(height));
    return {
      size: whole(tree.firstFree, `the Dust generation tree's size at ${height}`),
      root: rootFromStored(bytes(tree.root, `the Dust generation tree's root at ${height}`)),
      since: whole(tree.since, `a Dust generation tree row's height`),
    };
  },
  async appended(read: RowRead, from: number, to: number): Promise<StoredLeaf[]> {
    return to < from ? [] : leavesOf(await read.query(APPENDED_SQL, [from, to]));
  },
  async rewritten(read: RowRead, from: number, to: number): Promise<StoredLeaf[]> {
    return to < from ? [] : leavesOf(await read.query(REWRITTEN_SQL, [from, to]));
  },
  async values(read: RowRead, range: PositionRange): Promise<PositionValue[]> {
    if (range.end <= range.first) return [];
    const rows = await read.query(VALUES_SQL, [range.low, range.height, range.first, range.end]);
    return rows.map((row) => ({
      position: whole(row.generation_index, `a generation index as at ${range.height}`),
      value: bytes(row.leaf, `a generation leaf as at ${range.height}`),
    }));
  },
});
