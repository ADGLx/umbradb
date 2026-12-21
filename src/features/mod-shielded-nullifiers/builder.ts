/**
 * The builder `mod-shielded-nullifiers` registers with `mod-shielded`: the public file `nullifiers`, 7 bytes a shielded
 * nullifier (its bytes 0 to 6), one entry per nullifier in chain order, written from the stored `zswap-input` rows
 * (`./sql.ts`).
 *
 * - **A start** opens the file in the submodule's folder and checks it against the chain: whole entries, and, when a
 *   block changed it, its last entries are the nullifiers of the block at its height (one read by height; nothing
 *   stored counts the nullifiers to compare its size with). Where that block spent none, the file holds every
 *   nullifier to it instead, counted from the rows. A file that fails the check, or whose bytes do not hash to its
 *   record, fails the start: the submodule is then absent, with `nullifiers` and `date-map`. It then brings the file
 *   to the start's height from the rows after the file's height, in chain order, in pieces: the entries of several
 *   blocks in one append at the height of the piece's last block, each piece ending at a block's end and of at most
 *   {@link PIECE_BYTES}, the last one at the last block read; then an append of nothing at the start's height. The
 *   file's record, which keeps the last height that added bytes, so lies at a block with nullifiers.
 * - **A block** reads its rows in order and appends 7 bytes a row, an empty append when it has none; it gives the
 *   bytes it appended for the `generations` topic. A block the file holds already (given again after a publication
 *   failed) appends nothing and gives the same bytes, from the rows.
 * - **The date map's second column** is this file's entries before a day's first block (`entriesBefore`): from the
 *   file's states of the window, or from the marks (`./marks.ts`) and the rows' counts after them.
 * - **The table, read by position**: record i of `nullifiers` is entry i's, 33 bytes (`nullifierRecord`: the
 *   nullifier's bytes 7 to 31, the height, the transaction's index). A block gives its records as `appended`, made
 *   from the same rows as its entries in the same call, so entry i and record i cannot part; the start gives the
 *   table's source (`./source.ts`).
 *
 * A builder reads only with the read it is given, inside the call; it keeps none.
 */

import { AppendOnlyFile } from "../../private-sync/tables/files/index.js";
import { NULLIFIER_ENTRY_BYTES, nullifierEntry, nullifierRecord } from "../../private-sync/tables/index.js";
import type {
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  RowRead,
  SubmoduleBuilder,
} from "../../private-sync/tables/module/index.js";
import { NullifierMarks } from "./marks.js";
import { type NullifierRow, nullifiersFrom, nullifiersOf, type Query } from "./sql.js";
import { entriesBefore, type NullifierRun, nullifierSource } from "./source.js";

/** The name whose file this builder writes. */
export const NULLIFIERS = "nullifiers";

/** The most bytes one append of a start's catch-up writes, ending at a block's end (a block's own bytes can pass it). */
export const PIECE_BYTES = 4 * 1024 * 1024;

/** The entries of `rows`, in their order. */
function entriesOf(rows: readonly NullifierRow[]): Uint8Array {
  const bytes = new Uint8Array(rows.length * NULLIFIER_ENTRY_BYTES);
  rows.forEach((row, i) => bytes.set(nullifierEntry(row.nullifier), i * NULLIFIER_ENTRY_BYTES));
  return bytes;
}

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** What one start holds. */
interface Run extends NullifierRun {
  readonly file: AppendOnlyFile;
}

/** The builder (see the module comment). */
export class NullifierBuilder implements SubmoduleBuilder {
  readonly #pieceBytes: number;
  #run: Run | undefined;

  /** `pieceBytes`: {@link PIECE_BYTES} but in tests. */
  constructor(options: { readonly pieceBytes?: number } = {}) {
    this.#pieceBytes = options.pieceBytes ?? PIECE_BYTES;
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    await this.close();
    const file = await AppendOnlyFile.open(start.folder, NULLIFIERS, { windowHeights: start.windowHeights });
    try {
      const query: Query = (sql, params) => start.read.query(sql, params);
      const marks = new NullifierMarks();
      const entries = await checked(file, query, start.height, marks);
      const count = await catchUp(file, query, start.height, entries, marks, this.#pieceBytes);
      const run: Run = { file, marks, at: start.height, tip: { height: start.height + 1, before: count } };
      this.#run = run;
      return {
        files: { [NULLIFIERS]: file },
        sources: { [NULLIFIERS]: nullifierSource(run, start.reads) },
        entriesBefore: async (name: string, height: number, read: RowRead): Promise<number> => {
          if (name !== NULLIFIERS) throw new RangeError(`mod-shielded-nullifiers has no file ${name}`);
          return entriesBefore(run, (sql, params) => read.query(sql, params), height);
        },
      };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const run = this.#run;
    if (run === undefined) throw new Error("mod-shielded-nullifiers: a block before its start");
    const { height } = block;
    if (height > run.at + 1) throw new Error(`mod-shielded-nullifiers: block ${height} after ${run.at}, the blocks between not given`);
    const rows = await nullifiersOf((sql, params) => block.read.query(sql, params), height);
    const added = entriesOf(rows);
    if (height <= run.at) {
      // Given again: the file holds it already.
      const state = run.file.stateAt(height);
      if (state === undefined) throw new Error(`mod-shielded-nullifiers: block ${height} given again, and the file keeps no state of it`);
      if (state.size < added.length) throw new Error(`mod-shielded-nullifiers: the file at height ${height} holds fewer entries than the block's`);
    } else {
      const before = run.tip.before;
      await run.file.append(height, added);
      run.marks.offer(height, before);
      run.at = height;
      run.tip = { height: height + 1, before: before + rows.length };
    }
    const appended = rows.map((row) => nullifierRecord(row.nullifier, row.height, row.transactionIndex));
    return { changes: appended.length === 0 ? {} : { [NULLIFIERS]: { appended } }, message: { [NULLIFIERS]: added } };
  }

  async close(): Promise<void> {
    const run = this.#run;
    this.#run = undefined;
    await run?.file.close();
  }
}

/**
 * Checks `file` against the chain at a start (see the module comment) and gives its entries. A file no block changed
 * is empty; a file above the start's height is another chain's state.
 */
async function checked(file: AppendOnlyFile, query: Query, height: number, marks: NullifierMarks): Promise<number> {
  if (file.size % NULLIFIER_ENTRY_BYTES !== 0) {
    throw new Error(`mod-shielded-nullifiers: the nullifier file has ${file.size} bytes, not whole entries of ${NULLIFIER_ENTRY_BYTES}`);
  }
  const entries = file.size / NULLIFIER_ENTRY_BYTES;
  const at = file.height;
  if (at === undefined) return entries;
  if (at > height) throw new Error(`mod-shielded-nullifiers: the nullifier file is at height ${at}, above the start's ${height}`);
  const last = entriesOf(await nullifiersOf(query, at));
  if (last.length === 0) {
    // A block without nullifiers (a file whose catch-up's last entries were written at the start's height): the
    // file is the chain's when it holds every nullifier to that block, counted from the rows.
    const count = await marks.before(query, at + 1);
    if (count !== entries) {
      throw new Error(`mod-shielded-nullifiers: the nullifier file holds ${entries} entries at height ${at}, a block without nullifiers, where the chain has ${count}`);
    }
  } else if (last.length > file.size || !equal(await file.read(file.size - last.length, file.size), last)) {
    throw new Error(`mod-shielded-nullifiers: the nullifier file's last entries are not the nullifiers of block ${at}, its height`);
  }
  marks.add(at, entries - last.length / NULLIFIER_ENTRY_BYTES);
  marks.add(at + 1, entries);
  return entries;
}

/**
 * Brings `file` from its height to `height`, from the rows after it, in pieces (see the module comment), and gives its
 * entries then.
 */
async function catchUp(file: AppendOnlyFile, query: Query, height: number, entries: number, marks: NullifierMarks, pieceBytes: number): Promise<number> {
  const from = (file.height ?? -1) + 1;
  let count = entries;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let block = -1;
  for await (const page of nullifiersFrom(query, from, height)) {
    for (const row of page) {
      if (row.height !== block) {
        // Block `block` ended: a piece that reached its size is appended at it.
        if (pendingBytes >= pieceBytes) {
          await file.append(block, concat(pending));
          pending = [];
          pendingBytes = 0;
        }
        marks.offer(row.height, count);
        block = row.height;
      }
      const entry = nullifierEntry(row.nullifier);
      pending.push(entry);
      pendingBytes += entry.length;
      count++;
    }
  }
  // The rest at the last block read; then the start's height, adding nothing, when the file is not there yet.
  if (pending.length > 0) await file.append(block, concat(pending));
  if (file.height !== height) await file.append(height, new Uint8Array(0));
  return count;
}
