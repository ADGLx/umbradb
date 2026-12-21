/**
 * The nullifier table's records by position, from the stored rows: the `RecordSource` the follower builds the table
 * from, and the counts of nullifiers before a height that the date map and the source give.
 *
 * - **Record i** is the i-th nullifier of the chain: `nullifierRecord(nullifier, height, transaction index)` of its row,
 *   the same row that gave entry i of the file. A record never changes, so a read at height h gives the records of the
 *   positions asked, h only bounding them.
 * - **A position** is found from the marks (`./marks.ts`): the mark at or below it is reached first (counting the rows
 *   per height forward from the mark below when the marks are far apart), then the rows are read from its height in
 *   chain order, a page at a time, the few before the position passed. Every block start passed checks the marks there
 *   and may make one.
 * - **A count** at height h, the nullifiers of every block up to h: the file's state at h when its window holds it,
 *   the entries after the last block given, or the marks with the rows' counts after them.
 * - **Reads**: inside a builder's call, with the read it is given; for the follower, which reads outside every call
 *   (a start's build, a rebuild beside the chain), one short read of its own for each statement.
 */

import type { PublicFile } from "../../private-sync/tables/files/index.js";
import type { RecordSource } from "../../private-sync/tables/follow/index.js";
import { NULLIFIER_ENTRY_BYTES, nullifierRecord } from "../../private-sync/tables/index.js";
import type { ReadSource } from "../../private-sync/tables/module/index.js";
import { type Mark, MarkError, type NullifierMarks } from "./marks.js";
import { nullifiersFrom, type Query } from "./sql.js";

/** What one start of the builder holds: its file, its marks, and the entries after the last block given. */
export interface NullifierRun {
  readonly file: Pick<PublicFile, "stateAt">;
  readonly marks: NullifierMarks;
  /** The last height given: the start's, then each block's. */
  at: number;
  /** The entries after block `at`: the count before `at + 1`. */
  tip: Mark;
}

/** The entries before block `height`: the nullifiers of every block below it. */
export async function entriesBefore(run: NullifierRun, query: Query, height: number): Promise<number> {
  if (height === run.tip.height) return run.tip.before;
  if (height > run.tip.height) throw new RangeError(`mod-shielded-nullifiers: the entries before block ${height}, which is not given yet`);
  const state = height === 0 ? undefined : run.file.stateAt(height - 1);
  if (state !== undefined) return state.size / NULLIFIER_ENTRY_BYTES;
  return run.marks.before(query, height);
}

/**
 * The records of positions [`first`, `end`) at height `height`, in chain order, a page of rows at a time. Throws when
 * the rows up to the height hold fewer, or when a block start passed disagrees with a mark.
 */
export async function* nullifierRecords(run: NullifierRun, query: Query, height: number, first: number, end: number): AsyncGenerator<Uint8Array[]> {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || first < 0 || end < first) {
    throw new RangeError(`mod-shielded-nullifiers: no records [${first}, ${end})`);
  }
  if (first === end) return;
  const marks = run.marks;
  await marks.reach(query, first, height);
  const base = marks.atPosition(first);
  let position = base.before;
  let block = -1;
  for await (const page of nullifiersFrom(query, base.height, height)) {
    const out: Uint8Array[] = [];
    for (const row of page) {
      if (row.height !== block) {
        // A block starts: a mark between the last block read and this one must count what was read.
        const mark = marks.atHeight(row.height);
        if (mark.height > block && mark.before !== position) throw new MarkError(mark.height, position, mark.before);
        marks.offer(row.height, position);
        block = row.height;
      }
      if (position >= first) out.push(nullifierRecord(row.nullifier, row.height, row.transactionIndex));
      position++;
      if (position === end) break;
    }
    if (out.length > 0) yield out;
    if (position === end) return;
  }
  throw new RangeError(`mod-shielded-nullifiers: the stored rows hold ${position} nullifiers up to height ${height}, fewer than the ${end} asked`);
}

/** The table's source: counts and records read through reads of its own, one a statement. */
export function nullifierSource(run: NullifierRun, reads: ReadSource): RecordSource {
  const query: Query = (sql, params) => reads.read((read) => read.query(sql, params));
  return {
    count: (height: number) => entriesBefore(run, query, height + 1),
    read: (height: number, first: number, end: number) => nullifierRecords(run, query, height, first, end),
  };
}
