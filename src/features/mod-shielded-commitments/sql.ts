/**
 * What `mod-shielded-commitments` reads of the core: the stored shielded outputs (`core_ledger_state.zswap_outputs`,
 * the item `ledger-events`) and the Zswap tree's size after a block (`first_free` of the last
 * `core_ledger_state.zswap_tree` row at or below it, the item `ledger-state`, through `treeAt`, which refuses a height
 * above the committed one or outside the heights `core-ledger-state` stored). Every read selects rows by height, so a
 * read whose committed height is later gives the heights asked.
 */

import { treeAt, ZSWAP_OUTPUTS_TABLE } from "../../backbone/core-ledger-state/sql.js";
import { COMMITMENT_ENTRY_BYTES } from "../../private-sync/tables/index.js";
import type { RowRead } from "../../private-sync/tables/module/index.js";

/**
 * The outputs of the blocks `$1` to `$2`, in chain order, with the first 36 bytes of each ciphertext (all an entry
 * takes of it). The table's primary key starts with the height.
 */
const OUTPUTS_SQL = `SELECT height, tree_index, evidence, substring(ciphertext FROM 1 FOR ${COMMITMENT_ENTRY_BYTES}) AS head
  FROM ${ZSWAP_OUTPUTS_TABLE}
  WHERE height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

/** A stored shielded output, as the file takes it. */
export interface StoredOutput {
  readonly height: number;
  /** Its tree position. */
  readonly position: number;
  /** Its entry of `file/commitments`. */
  readonly entry: Uint8Array;
}

/**
 * The entry of a stored output: the first 36 bytes of its ciphertext, or 36 zero bytes when its evidence is not a
 * ciphertext (`none`, `public`). It is `commitmentEntry` of the stored ciphertext, read as the 36 bytes the entry keeps.
 */
function entryOf(evidence: unknown, head: unknown, at: string): Uint8Array {
  if (evidence !== "ciphertext") return new Uint8Array(COMMITMENT_ENTRY_BYTES);
  if (!(head instanceof Uint8Array) || head.length !== COMMITMENT_ENTRY_BYTES) {
    throw new Error(`the stored output ${at} has ciphertext evidence and no ciphertext of 224 bytes`);
  }
  return Uint8Array.from(head);
}

/** The stored outputs of the blocks `from` to `to`, in chain order. */
export async function outputsBetween(read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
  const rows = await read.query(OUTPUTS_SQL, [from, to]);
  return rows.map((row) => {
    const height = Number(row.height);
    const position = Number(row.tree_index);
    return { height, position, entry: entryOf(row.evidence, row.head, `at height ${height}, position ${position}`) };
  });
}

/** The Zswap tree's size after block `height` (the tree position of the next output); throws where `treeAt` refuses. */
export async function treeSizeAfter(read: RowRead, height: number): Promise<number> {
  return Number((await treeAt(read, "zswap", BigInt(height))).firstFree);
}

/** The outputs before block `height`: the tree's size after the block before it, 0 for the genesis block. */
export async function outputsBefore(read: RowRead, height: number): Promise<number> {
  return height === 0 ? 0 : treeSizeAfter(read, height - 1);
}
