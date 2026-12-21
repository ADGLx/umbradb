/**
 * What `mod-shielded-paths` reads of the stored chain: the Zswap tree after each block (the last
 * `core_ledger_state.zswap_tree` row at or below it, through `treeAt`: `first_free`, its size, and `root`, its root)
 * and the shielded outputs in chain order (`core_ledger_state.zswap_outputs`: `commitment`, the 32 bytes a tree
 * position stores, and `tree_index`, the position). Both are `core-ledger-state`'s tables, its items `ledger-state` and
 * `ledger-events`.
 *
 * They are given to the module library's path builder as its {@link TreeRows}, which finds a position's block by the
 * stored sizes, from change row to change row; the tree is read by primary key and the outputs of a height range by the
 * outputs' primary key. `treeAt` refuses a height above the committed one or outside the heights `core-ledger-state`
 * stored.
 */

import { treeAt, ZSWAP_OUTPUTS_TABLE } from "../../backbone/core-ledger-state/sql.js";
import { rootFromStored } from "../../private-sync/merkle/index.js";
import type { RowRead, StoredOutput, StoredTree, TreeRows } from "../../private-sync/tables/module/index.js";

const OUTPUTS_SQL =
  `SELECT height, tree_index, commitment FROM ${ZSWAP_OUTPUTS_TABLE} ` +
  "WHERE height >= $1::bigint AND height <= $2::bigint ORDER BY height, tx_index, event_index";

/** A `bigint` column as a number: the drivers give a string, a `bigint` or a number. */
function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`mod-shielded-paths: ${what} is ${String(value)}, not a whole number`);
  return n;
}

/** A `bytea` column as its own bytes. */
function bytes(value: unknown, what: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError(`mod-shielded-paths: ${what} is not bytes`);
  return Uint8Array.from(value);
}

/** The Zswap tree's rows as `core-ledger-state` stores them. */
export const STORED_ZSWAP_ROWS: TreeRows = Object.freeze({
  async tree(read: RowRead, height: number): Promise<StoredTree> {
    const tree = await treeAt(read, "zswap", BigInt(height));
    return {
      size: whole(tree.firstFree, `the Zswap tree's size at ${height}`),
      root: rootFromStored(bytes(tree.root, `the Zswap tree's root at ${height}`)),
      since: whole(tree.since, `a Zswap tree row's height`),
    };
  },
  async outputs(read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
    if (to < from) return [];
    const rows = await read.query(OUTPUTS_SQL, [from, to]);
    return rows.map((row) => {
      const height = whole(row.height, "a zswap output's height");
      const commitment = bytes(row.commitment, `a zswap output's commitment at ${height}`);
      if (commitment.length !== 32) throw new RangeError(`mod-shielded-paths: a zswap output's commitment at ${height} has ${commitment.length} bytes, not 32`);
      return { height, position: whole(row.tree_index, `a zswap output's tree index at ${height}`), commitment };
    });
  },
});
