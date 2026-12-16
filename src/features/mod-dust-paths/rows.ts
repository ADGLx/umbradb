/**
 * What `mod-dust-paths` reads of the stored chain: the Dust commitment tree after each block (the last
 * `core_ledger_state.dust_commitment_tree` row at or below it, through `treeAt`: `first_free`, its size, and `root`,
 * its root) and the commitments it holds, from two tables: each first coin's (`core_dust_generations.first_coins`) and each Dust spend's
 * new coin's (`core_dust_spends.spends`), both with `commitment`, the 32 bytes the position stores, and
 * `commitment_index`, the position. A block's commitments are the rows of both tables at its height, in position order.
 *
 * They are given to the module library's path builder as its {@link TreeRows}, which finds a position's block by the
 * stored sizes, from the ledger era's first block, from change row to change row; the tree is read by primary key and
 * the commitments of a height range by each table's primary key. `treeAt` refuses a height above the committed one or
 * outside the heights `core-ledger-state` stored. A position held by two rows is thrown; a missing one the builder finds (the next
 * position is not the one the rows give).
 */

import { treeAt } from "../../backbone/core-ledger-state/sql.js";
import { rootFromStored } from "../../private-sync/merkle/index.js";
import type { RowRead, StoredOutput, StoredTree, TreeRows } from "../../private-sync/tables/module/index.js";

const COMMITMENTS_SQL =
  "SELECT height, commitment_index, commitment FROM core_dust_generations.first_coins WHERE height >= $1::bigint AND height <= $2::bigint " +
  "UNION ALL " +
  "SELECT height, commitment_index, commitment FROM core_dust_spends.spends WHERE height >= $1::bigint AND height <= $2::bigint " +
  "ORDER BY height, commitment_index";

/** A `bigint` column as a number: the drivers give a string, a `bigint` or a number. */
function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`mod-dust-paths: ${what} is ${String(value)}, not a whole number`);
  return n;
}

/** A `bytea` column as its own bytes. */
function bytes(value: unknown, what: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError(`mod-dust-paths: ${what} is not bytes`);
  return Uint8Array.from(value);
}

/** The Dust commitment tree's rows as `core-ledger-state`, `core-dust-generations` and `core-dust-spends` store them. */
export const STORED_DUST_COMMITMENT_ROWS: TreeRows = Object.freeze({
  async tree(read: RowRead, height: number): Promise<StoredTree> {
    const tree = await treeAt(read, "dust-commitment", BigInt(height));
    return {
      size: whole(tree.firstFree, `the Dust commitment tree's size at ${height}`),
      root: rootFromStored(bytes(tree.root, `the Dust commitment tree's root at ${height}`)),
      since: whole(tree.since, `a Dust commitment tree row's height`),
    };
  },
  async outputs(read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
    if (to < from) return [];
    const rows = await read.query(COMMITMENTS_SQL, [from, to]);
    const held = new Map<number, number>();
    return rows.map((row) => {
      const height = whole(row.height, "a Dust commitment's height");
      const position = whole(row.commitment_index, `a Dust commitment's position at ${height}`);
      const commitment = bytes(row.commitment, `a Dust commitment at ${height}`);
      if (commitment.length !== 32) throw new RangeError(`mod-dust-paths: a Dust commitment at ${height} has ${commitment.length} bytes, not 32`);
      const other = held.get(position);
      if (other !== undefined) throw new Error(`mod-dust-paths: position ${position} is held by two stored rows, at heights ${other} and ${height}`);
      held.set(position, height);
      return { height, position, commitment };
    });
  },
});
