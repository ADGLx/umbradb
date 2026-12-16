/**
 * The first-coin table's records from the stored rows: the `RecordSource` the follower builds `first-coins` from.
 *
 * - **`count(h)`** is the generation tree's size after block h (the `first_free` of its last
 *   `core_ledger_state.dust_generation_tree` row at or below h): the era's first coins up to h, the map's entries at h.
 * - **`read(h, first, end)`** gives the records of indexes [first, end) as they were at h, in index order, in pieces:
 *   each first coin of the era with the spent time of its latest generation update at or below h (unspent when none).
 *   Both reads are bounded below by the era's first block. A missing index, an index out of order, and a value the
 *   record cannot hold are thrown.
 * - **Reads**: the follower reads outside every block of the sync module (a start's build, a rebuild beside the
 *   chain), so each statement is one short read of its own.
 */

import type { RecordSource } from "../../private-sync/tables/follow/index.js";
import { FirstCoinRangeError, type FirstCoinValues, firstCoinRecord } from "../../private-sync/tables/index.js";
import type { ReadSource } from "../../private-sync/tables/module/index.js";
import type { FirstCoinRows, Query } from "./rows.js";

/** How many records a piece of the source reads at once. */
export const SOURCE_PIECE_RECORDS = 16_384;

/** The record of first coin `index`, its values checked: a value the record cannot hold is thrown naming the index. */
export function recordOf(index: number, values: FirstCoinValues): Uint8Array {
  try {
    return firstCoinRecord(values);
  } catch (error) {
    if (error instanceof RangeError) throw new FirstCoinRangeError(`first coin ${index}: ${error.message}`);
    throw error;
  }
}

/** The records of [`first`, `end`) at `height`, from the era's first block `era`, a piece at a time. */
export async function* firstCoinRecords(
  rows: FirstCoinRows,
  query: Query,
  at: { readonly era: number; readonly height: number; readonly first: number; readonly end: number; readonly piece?: number },
): AsyncGenerator<Uint8Array[]> {
  const { era, height, first, end } = at;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || first < 0 || end < first) {
    throw new RangeError(`mod-dust-first-coins: no records [${first}, ${end})`);
  }
  if (height < era) throw new RangeError(`mod-dust-first-coins: height ${height} is below the era's first block ${era}`);
  const piece = at.piece ?? SOURCE_PIECE_RECORDS;
  for (let from = first; from < end; from += piece) {
    const to = Math.min(end, from + piece);
    const found = await rows.records(query, era, height, from, to);
    const out: Uint8Array[] = [];
    let next = from;
    for (const record of found) {
      if (record.index !== next) {
        throw new Error(`mod-dust-first-coins: the stored first coins up to height ${height} give index ${record.index} where ${next} is next`);
      }
      out.push(recordOf(record.index, record.values));
      next++;
    }
    if (next !== to) throw new Error(`mod-dust-first-coins: no first coin of index ${next} is stored up to height ${height}`);
    yield out;
  }
}

/** The table's source over `reads`, for the era that begins at `era`. */
export function firstCoinSource(rows: FirstCoinRows, reads: ReadSource, era: number, piece?: number): RecordSource {
  const query: Query = (sql, params) => reads.read((read) => read.query(sql, params));
  return {
    count: async (height: number) => {
      if (height < era) throw new RangeError(`mod-dust-first-coins: height ${height} is below the era's first block ${era}`);
      return reads.read((read) => rows.treeSize(read, height));
    },
    read: (height: number, first: number, end: number) => firstCoinRecords(rows, query, { era, height, first, end, ...(piece === undefined ? {} : { piece }) }),
  };
}
