/**
 * The records of the table of `commitments` by tree position, from the stored rows: the `RecordSource` the follower
 * builds the table from at a start, a capacity step and a split, and the records one block appends.
 *
 * - **Record p** is `readRecord(commitment, ciphertext)` of the output at tree position p. A record never changes, so a
 *   read at height h gives the records of the positions asked, h only bounding them: a range past the tree's size
 *   after h is refused.
 * - **A range** is read in pieces of at most {@link PIECE_POSITIONS} positions, each in one short read of its own: the
 *   blocks holding the piece's first and last positions found by a search over the Zswap tree's change rows
 *   (`heightHolding`), then the outputs of those blocks read in chain order and cut to the piece. Each output must be
 *   the position that comes next; a gap or a missing output is thrown.
 * - **A count** at height h is the Zswap tree's size after h: its last change row at or below h, one read by primary
 *   key.
 * - **Reads**: the follower reads a source outside every callback (the core builds the tables after its own read ended,
 *   and a rebuild runs beside the chain), so the source opens its own reads through the core's `db` item, each short,
 *   and keeps none. It is given heights and ranges by the follower, never by a request.
 */

import type { RecordSource, SourcePiece } from "../../private-sync/tables/follow/index.js";
import { readRecord } from "../../private-sync/tables/index.js";
import type { ReadSource, RowRead } from "../../private-sync/tables/module/index.js";
import { heightHolding, outputsBetween, type StoredOutput, treeSizeAfter } from "./rows.js";

/** The most positions one piece of a range holds: one short read, about 15 MB of rows. */
export const PIECE_POSITIONS = 65_536;

/** How the source reads; a constant of the module, given another value by the tests only. */
export interface OutputSourceOptions {
  readonly piecePositions?: number;
}

/** The records of `outputs`, which must be positions `first` onward, one after another. */
export function recordsOf(outputs: readonly StoredOutput[], first: number): Uint8Array[] {
  return outputs.map((output, i) => {
    if (output.position !== first + i) {
      throw new Error(`mod-shielded-outputs: the stored output at height ${output.height} has tree position ${output.position}, where ${first + i} comes next`);
    }
    return readRecord(output.commitment, output.ciphertext);
  });
}

/**
 * The records of positions [`first`, `end`) from `read`, the tree after `height` holding them, and the height of the
 * block holding the last: `low` is a height known not to be past the block holding `first`.
 */
export async function recordsBetween(
  read: RowRead,
  range: { readonly first: number; readonly end: number; readonly height: number; readonly low: number },
): Promise<{ readonly records: Uint8Array[]; readonly last: number }> {
  const { first, end, height, low } = range;
  const from = await heightHolding(read, first, low, height);
  const to = await heightHolding(read, end - 1, from, height);
  const outputs = (await outputsBetween(read, from, to)).filter((o) => o.position >= first && o.position < end);
  const records = recordsOf(outputs, first);
  if (records.length !== end - first) {
    throw new Error(`mod-shielded-outputs: the stored outputs of heights ${from} to ${to} give ${records.length} of positions [${first}, ${end}), not ${end - first}`);
  }
  return { records, last: to };
}

/** The table's source over `reads` (see the module comment). */
export function outputSource(reads: ReadSource, options: OutputSourceOptions = {}): RecordSource {
  const piece = options.piecePositions ?? PIECE_POSITIONS;
  if (!Number.isSafeInteger(piece) || piece < 1) throw new RangeError(`a piece's positions is a whole number of 1 or more, got ${piece}`);
  return {
    count: (height: number) => reads.read((read) => treeSizeAfter(read, height)),
    async *read(height: number, first: number, end: number): AsyncGenerator<SourcePiece> {
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || first < 0 || end < first) {
        throw new RangeError(`mod-shielded-outputs: no records [${first}, ${end})`);
      }
      if (first === end) return;
      const size = await reads.read((read) => treeSizeAfter(read, height));
      if (end > size) throw new RangeError(`mod-shielded-outputs: the tree after height ${height} holds ${size} positions, not ${end}`);
      let low = 0;
      for (let at = first; at < end; at += piece) {
        const { records, last } = await reads.read((read) => recordsBetween(read, { first: at, end: Math.min(end, at + piece), height, low }));
        low = last;
        yield records;
      }
    },
  };
}
