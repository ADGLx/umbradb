/**
 * The builder `mod-dust-spends` registers with `mod-dust`: it writes `file/spends`, every Dust spend of the ledger era
 * as an entry, in chunks of 4,096 (`docs/private-sync/dust/spend-file.md`), and its index `file/spends-chunks`, and
 * gives the date map the file's entries before a block.
 *
 * - **The two files.** `spends` is a `RewrittenTailFile`: its full chunks are the stable part, up to the mark, and the
 *   chunk still filling is the tail, encoded again whole at each block that adds to it. `spends-chunks` is an
 *   `AppendOnlyFile` of 8 bytes a chunk: where it starts in `spends`, written when the chunk opens. `spends` is always
 *   written first, so after a stop between the two the index can only be behind.
 * - **A start at height c** (the era's first block E given as `first`): both files are opened from their records,
 *   then checked against the chain: n, the era's spends after the file's height (0 for a file no block changed),
 *   gives ⌊n / 4,096⌋ full chunks ending at the mark and a tail that decodes to one chunk whose first entry is
 *   4,096 ⌊n / 4,096⌋ and whose count is n mod 4,096 (no tail when that is 0). The chunks from the last start the
 *   index holds are walked to the mark (a chunk gives its own length), and the starts the index lacks are appended. An
 *   index longer than the file's chunks, or above the file's height, fails the start. Then the spends of the blocks
 *   after the file's height (never below E) are read in ranges of {@link RANGE_HEIGHTS} heights and written in pieces
 *   that end at a block's end, each closing at least {@link PIECE_BYTES} bytes of full chunks or ending at c: one
 *   `rewriteTail` and one `append` a piece, at the height of its last block, its count checked against the chain's.
 *   No height before c is served, so the files need no state of each. A file that fails fails the start, with the
 *   reason, and the sync module leaves `spends`, `spends-chunks` and the date map out.
 * - **Block h**: its spends in chain order are added to the chunk still filling; each chunk the block fills is
 *   encoded, and the chunk then filling; one `rewriteTail(h, bytes, mark)` whose mark is the end of the last full
 *   chunk, then one `append` to the index with the start of each chunk the block opened (no bytes otherwise). A block
 *   without a spend gives the same tail and no index bytes, and writes nothing to disk. The era's spends after h must
 *   be the entries then. It gives the manifest `spends.entries` and the `generations` topic the block's entries alone
 *   as a chunk (`firstHeight` h, its first entry's number the first spend's place in the file; a block of more than
 *   4,096 spends gives several, one after another), nothing for a block without a spend. A block the files hold
 *   already (given again after a publication failed) writes nothing and gives the same values, from the stored rows.
 *   A position that does not rise, a value outside its range or a count that is not the chain's throws: the sync
 *   module drops the submodule and the names that depend on it.
 * - **Reads**: only the read each call is given, inside the call; no read is kept, and every query is bounded by
 *   height, from the era's first block.
 */

import { AppendOnlyFile, RewrittenTailFile } from "../../private-sync/tables/files/index.js";
import {
  decodeSpendChunk,
  encodeSpendChunk,
  SPEND_CHUNK_ENTRIES,
  spendChunkEnd,
  spendChunkEntry,
  type SpendFileEntry,
  spendIndexEntry,
  spendIndexStarts,
} from "../../private-sync/tables/index.js";
import type {
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  RowRead,
  SubmoduleBuilder,
} from "../../private-sync/tables/module/index.js";
import { type StoredSpend, spendsAfter, spendsBefore, spendsBetween } from "./sql.js";

/** The name whose file this builder writes. */
export const SPENDS_NAME = "spends";

/** The file that comes with it: the index. */
export const SPENDS_INDEX_NAME = "spends-chunks";

/** A start's piece ends at the first block's end after this many bytes of full chunks: about 450,000 entries. */
export const PIECE_BYTES = 4 * 1024 * 1024;

/** How many heights a start reads the spends of at once. */
export const RANGE_HEIGHTS = 10_000;

/** The sizes a start works in; constants of the module, given another value by the tests only. */
export interface SpendsBuilderOptions {
  readonly pieceBytes?: number;
  readonly rangeHeights?: number;
}

const EMPTY = new Uint8Array(0);

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** The chunk still filling: its first entry's number and height, and its entries. */
interface OpenChunk {
  readonly first: number;
  readonly firstHeight: number;
  readonly entries: readonly SpendFileEntry[];
}

/** What the files hold, kept in memory between blocks. */
interface FileState {
  /** Entries in the file. */
  readonly count: number;
  /** The chunk still filling; undefined when every chunk is full. */
  readonly open: OpenChunk | undefined;
  /** The open chunk's bytes: the file's tail. */
  readonly tail: Uint8Array;
  /** The last entry's position; undefined for an empty file. */
  readonly last: number | undefined;
  /** The index's entries: ⌈count / 4,096⌉. */
  readonly chunks: number;
}

/**
 * Spends added to the files' state, not yet written: the full chunks they close, encoded as they close, the starts of
 * the chunks they open, and the chunk then filling.
 */
class Pending {
  readonly #from: FileState;
  readonly #mark: number;
  #count: number;
  #open: { first: number; firstHeight: number; entries: SpendFileEntry[] } | undefined;
  #last: number | undefined;
  readonly #closed: Uint8Array[] = [];
  #closedBytes = 0;
  readonly #starts: number[] = [];

  constructor(from: FileState, mark: number) {
    this.#from = from;
    this.#mark = mark;
    this.#count = from.count;
    this.#open = from.open === undefined ? undefined : { ...from.open, entries: [...from.open.entries] };
    this.#last = from.last;
  }

  get closedBytes(): number {
    return this.#closedBytes;
  }

  get count(): number {
    return this.#count;
  }

  add(spend: StoredSpend): void {
    const { height, entry } = spend;
    if (this.#last !== undefined && entry.position <= this.#last) {
      throw new Error(`the Dust spend at height ${height} has position ${entry.position}, not above the file's last, ${this.#last}`);
    }
    if (this.#open === undefined) {
      this.#open = { first: this.#count, firstHeight: height, entries: [] };
      this.#starts.push(this.#mark + this.#closedBytes);
    }
    this.#open.entries.push(entry);
    this.#count++;
    this.#last = entry.position;
    if (this.#open.entries.length === SPEND_CHUNK_ENTRIES) {
      const bytes = encodeSpendChunk(this.#open.first, this.#open.firstHeight, this.#open.entries);
      this.#closed.push(bytes);
      this.#closedBytes += bytes.length;
      this.#open = undefined;
    }
  }

  /** The bytes from the file's mark to its new end, the new mark, the index's new bytes, and the state after them. */
  finish(): { readonly bytes: Uint8Array; readonly mark: number; readonly index: Uint8Array; readonly state: FileState } {
    const open = this.#open;
    const unchanged = this.#count === this.#from.count;
    const tail = unchanged ? this.#from.tail : open === undefined ? EMPTY : encodeSpendChunk(open.first, open.firstHeight, open.entries);
    const state: FileState = {
      count: this.#count,
      open: open === undefined ? undefined : { first: open.first, firstHeight: open.firstHeight, entries: Object.freeze([...open.entries]) },
      tail,
      last: this.#last,
      chunks: this.#from.chunks + this.#starts.length,
    };
    return { bytes: concat([...this.#closed, tail]), mark: this.#mark + this.#closedBytes, index: concat(this.#starts.map(spendIndexEntry)), state };
  }
}

/** The block's entries alone, for the `generations` topic: one chunk, or several of up to 4,096 for a larger block. */
export function spendsMessage(before: number, height: number, entries: readonly SpendFileEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (let at = 0; at < entries.length; at += SPEND_CHUNK_ENTRIES) {
    parts.push(encodeSpendChunk(before + at, height, entries.slice(at, at + SPEND_CHUNK_ENTRIES)));
  }
  return concat(parts);
}

/** `mod-dust-spends`' builder (see the module comment). */
export class SpendsBuilder implements SubmoduleBuilder {
  readonly #pieceBytes: number;
  readonly #rangeHeights: number;
  #spends: RewrittenTailFile | undefined;
  #index: AppendOnlyFile | undefined;
  #first = 0;
  #state: FileState | undefined;

  constructor(options: SpendsBuilderOptions = {}) {
    this.#pieceBytes = positive(options.pieceBytes ?? PIECE_BYTES, "a piece's bytes");
    this.#rangeHeights = positive(options.rangeHeights ?? RANGE_HEIGHTS, "a range's heights");
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    if (this.#spends !== undefined) throw new Error("mod-dust-spends is started already");
    const options = { windowHeights: start.windowHeights };
    const spends = await RewrittenTailFile.open(start.folder, SPENDS_NAME, options);
    let index: AppendOnlyFile | undefined;
    try {
      index = await AppendOnlyFile.open(start.folder, SPENDS_INDEX_NAME, options);
      this.#first = start.first;
      const state = await this.#check(spends, index, start.height, start.read);
      this.#state = await this.#bringTo(spends, index, state, start.height, start.read);
    } catch (error) {
      await spends.close();
      await index?.close();
      throw error;
    }
    this.#spends = spends;
    this.#index = index;
    const first = this.#first;
    return {
      files: { [SPENDS_NAME]: spends, [SPENDS_INDEX_NAME]: index },
      fields: { [SPENDS_NAME]: { entries: this.#state.count } },
      entriesBefore: (name: string, height: number, read: RowRead) => {
        if (name !== SPENDS_NAME) throw new Error(`mod-dust-spends gives no file ${name}`);
        return spendsBefore(read, first, height);
      },
    };
  }

  /** Checks both files against the chain and gives what they hold (see the module comment). */
  async #check(spends: RewrittenTailFile, index: AppendOnlyFile, height: number, read: RowRead): Promise<FileState> {
    const first = this.#first;
    const at = spends.height;
    if (at !== undefined && (at > height || at < first)) throw new Error(`file/spends holds height ${at}, outside the era's ${first} to the start's ${height}`);
    if (index.height !== undefined && (at === undefined || index.height > at)) {
      throw new Error(`file/spends-chunks holds height ${index.height}, above file/spends' ${at ?? "none"}`);
    }
    const n = at === undefined ? 0 : await spendsAfter(read, first, at);
    const full = Math.floor(n / SPEND_CHUNK_ENTRIES);
    const openCount = n % SPEND_CHUNK_ENTRIES;
    const chunks = Math.ceil(n / SPEND_CHUNK_ENTRIES);
    const mark = spends.mark;
    const held = spendIndexStarts(await index.read(0, index.size));
    if (held.length > chunks) throw new Error(`file/spends-chunks holds ${held.length} chunk starts, and file/spends holds ${chunks} chunks of the chain's ${n} spends at height ${at}`);
    // Every chunk's start, from the last one the index holds before the open chunk: the full chunks are walked to the mark.
    const starts = [...held];
    let last: number | undefined;
    if (full === 0) {
      if (mark !== 0) throw new Error(`file/spends has ${mark} bytes of full chunks, and the chain's ${n} spends at height ${at} fill none`);
    } else {
      const k0 = Math.min(held.length, full) - 1;
      const from = k0 < 0 ? 0 : held[k0]!;
      const bytes = await spends.read(from, mark);
      let pos = 0;
      for (let k = Math.max(k0, 0); k < full; k++) {
        if (starts[k] !== undefined && starts[k] !== from + pos) throw new Error(`file/spends-chunks gives chunk ${k} the start ${starts[k]}, and it starts at ${from + pos}`);
        starts[k] = from + pos;
        const { end } = spendChunkEnd(bytes, pos);
        const chunk = decodeSpendChunk(bytes.subarray(pos, end));
        if (chunk.first !== k * SPEND_CHUNK_ENTRIES || chunk.count !== SPEND_CHUNK_ENTRIES) {
          throw new Error(`file/spends' chunk ${k} holds entries ${chunk.first} to ${chunk.first + chunk.count - 1}, not a full chunk from ${k * SPEND_CHUNK_ENTRIES}`);
        }
        last = chunk.positions[chunk.count - 1];
        pos = end;
      }
      if (from + pos !== mark) throw new Error(`file/spends' ${full} full chunks end at byte ${from + pos}, and its mark is ${mark}`);
    }
    let open: OpenChunk | undefined;
    const tail = await spends.read(mark, spends.size);
    if (openCount === 0) {
      if (tail.length !== 0) throw new Error(`file/spends has a tail of ${tail.length} bytes, and the chain's ${n} spends at height ${at} fill its chunks`);
    } else {
      let chunk;
      try {
        chunk = decodeSpendChunk(tail);
      } catch (error) {
        throw new Error(`file/spends' tail is not one chunk: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      if (chunk.first !== full * SPEND_CHUNK_ENTRIES || chunk.count !== openCount) {
        throw new Error(`file/spends' tail holds entries ${chunk.first} to ${chunk.first + chunk.count - 1}, and the chain's ${n} spends at height ${at} leave ${openCount} from ${full * SPEND_CHUNK_ENTRIES}`);
      }
      if (last !== undefined && chunk.positions[0]! <= last) throw new Error("file/spends' tail does not continue the positions of its full chunks");
      if (starts[full] !== undefined && starts[full] !== mark) throw new Error(`file/spends-chunks gives the chunk still filling the start ${starts[full]}, and it starts at ${mark}`);
      starts[full] = mark;
      open = { first: chunk.first, firstHeight: chunk.firstHeight, entries: Array.from({ length: chunk.count }, (_, i) => spendChunkEntry(chunk, i)) };
      last = chunk.positions[chunk.count - 1];
    }
    // The starts the index lacks (a stop between the two files' writes), at the spend file's height.
    if (starts.length > held.length) {
      if (index.height !== undefined && index.height >= at!) throw new Error(`file/spends-chunks holds height ${index.height} and lacks ${starts.length - held.length} chunk starts`);
      await index.append(at!, concat(starts.slice(held.length).map(spendIndexEntry)));
    }
    return { count: n, open, tail, last, chunks };
  }

  /** Writes the spends of the blocks after the files' height up to `height`, in pieces (see the module comment). */
  async #bringTo(spends: RewrittenTailFile, index: AppendOnlyFile, state: FileState, height: number, read: RowRead): Promise<FileState> {
    const first = this.#first;
    let current = state;
    let pending = new Pending(current, spends.mark);
    let pieceEnd: number | undefined;
    const flush = async (end: number): Promise<void> => {
      const { bytes, mark, index: added, state: after } = pending.finish();
      const chain = await spendsAfter(read, first, end);
      if (after.count !== chain) throw new Error(`the stored spends up to height ${end} are ${after.count} entries, and the chain's Dust trees give ${chain}`);
      await spends.rewriteTail(end, bytes, mark);
      await index.append(end, added);
      current = after;
      pending = new Pending(current, spends.mark);
      pieceEnd = undefined;
    };
    const from = spends.height === undefined ? first : Math.max(first, spends.height + 1);
    for (let lo = from; lo <= height; lo += this.#rangeHeights) {
      const rows = await spendsBetween(read, lo, Math.min(height, lo + this.#rangeHeights - 1));
      for (let i = 0; i < rows.length; ) {
        const blockHeight = rows[i]!.height;
        // One block's spends: a piece ends at a block's end.
        for (; i < rows.length && rows[i]!.height === blockHeight; i++) pending.add(rows[i]!);
        pieceEnd = blockHeight;
        if (pending.closedBytes >= this.#pieceBytes) await flush(blockHeight);
      }
    }
    if (pieceEnd !== undefined) await flush(pieceEnd);
    // The start's height, with no bytes when its blocks added none since the last piece.
    if (spends.height === undefined || spends.height < height) await spends.rewriteTail(height, current.tail, spends.mark);
    if (index.height === undefined || index.height < height) await index.append(height, EMPTY);
    const chain = await spendsAfter(read, first, height);
    if (current.count !== chain) throw new Error(`file/spends holds ${current.count} entries at height ${height}, and the chain's Dust trees give ${chain} spends`);
    return current;
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const spends = this.#spends;
    const index = this.#index;
    const state = this.#state;
    if (spends === undefined || index === undefined || state === undefined) throw new Error("mod-dust-spends is not started");
    const { height, read } = block;
    const rows = await spendsBetween(read, height, height);
    const entries = rows.map((row) => row.entry);
    if (spends.height !== undefined && spends.height >= height) {
      // Given again: the files hold it already; the same values, from the stored rows.
      const after = await spendsAfter(read, this.#first, height);
      return this.#result(after, spendsMessage(after - entries.length, height, entries));
    }
    const pending = new Pending(state, spends.mark);
    for (const row of rows) pending.add(row);
    const { bytes, mark, index: added, state: next } = pending.finish();
    const chain = await spendsAfter(read, this.#first, height);
    if (next.count !== chain) throw new Error(`block ${height} brings file/spends to ${next.count} entries, and the chain's Dust trees give ${chain} spends after it`);
    await spends.rewriteTail(height, bytes, mark);
    await index.append(height, added);
    this.#state = next;
    return this.#result(next.count, spendsMessage(state.count, height, entries));
  }

  #result(entries: number, message: Uint8Array): BuilderBlockResult {
    return { fields: { [SPENDS_NAME]: { entries } }, message: { [SPENDS_NAME]: message } };
  }

  async close(): Promise<void> {
    const spends = this.#spends;
    const index = this.#index;
    this.#spends = undefined;
    this.#index = undefined;
    this.#state = undefined;
    await spends?.close();
    await index?.close();
  }
}

function positive(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${what} is a whole number of 1 or more, got ${value}`);
  return value;
}
