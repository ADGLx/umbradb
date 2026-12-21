/**
 * The builder `mod-shielded-commitments` registers with `mod-shielded`: it writes `file/commitments`, one 36-byte entry
 * per shielded output in tree order (`commitmentEntry`, `docs/private-sync/shielded/commitments-file.md`), and gives the
 * date map the file's entries before a block.
 *
 * - **A start at height c**: the file is opened from its record (a crash's tail cut back), then checked against the
 *   chain: its size is whole entries, its height (the last block that changed it) is not above c, and its entries are
 *   the tree's size after that height. A file that fails is refused with the reason, and the sync module leaves the
 *   name out. Then the outputs of the blocks after the file's height are read in ranges of {@link RANGE_HEIGHTS} heights,
 *   each output's position checked to be the next entry, and appended in pieces of at most {@link PIECE_BYTES} bytes,
 *   each at the height of its last block, so a crash leaves a file that ends at a block's end. No height before c is
 *   served, so the file needs no state of each. The file is then given c (with no bytes when c added none) and its
 *   entries checked against the tree's size after c. A start refused by that last check leaves the pieces it wrote:
 *   whole blocks of the chain's outputs, each position checked, which the next start goes on from.
 * - **Block h**: its outputs, each at the next position, and the tree's size after h equal to the entries after them;
 *   then one append at h (no bytes for a block with no output, which writes nothing to disk). Its message for the
 *   `generations` topic is the bytes appended. A block the file holds already (given again after a publication
 *   failed) writes nothing and gives the same bytes, read from the stored rows. A gap, an output out of order or a
 *   count that is not the tree's throws: the sync module drops the submodule and the names that depend on it.
 * - **Reads**: only the read each call is given, inside the call; no read is kept.
 */

import { AppendOnlyFile } from "../../private-sync/tables/files/index.js";
import { COMMITMENT_ENTRY_BYTES } from "../../private-sync/tables/index.js";
import type {
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  RowRead,
  SubmoduleBuilder,
} from "../../private-sync/tables/module/index.js";
import { outputsBefore, outputsBetween, type StoredOutput, treeSizeAfter } from "./sql.js";

/** The name whose file this builder writes. */
export const COMMITMENTS_NAME = "commitments";

/** The most bytes a start appends at once: about 116,000 entries. */
export const PIECE_BYTES = 4 * 1024 * 1024;

/** How many heights a start reads the outputs of at once. */
export const RANGE_HEIGHTS = 10_000;

/** The sizes a start works in; constants of the module, given another value by the tests only. */
export interface CommitmentsBuilderOptions {
  readonly pieceBytes?: number;
  readonly rangeHeights?: number;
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

/** Checks that `outputs` take the positions from `next` on, one after another; returns the position after them. */
function checkPositions(outputs: readonly StoredOutput[], next: number): number {
  let expected = next;
  for (const output of outputs) {
    if (output.position !== expected) {
      throw new Error(`the shielded output at height ${output.height} has tree position ${output.position}, where the file's next entry is ${expected}`);
    }
    expected++;
  }
  return expected;
}

/** `mod-shielded-commitments`' builder (see the module comment). */
export class CommitmentsBuilder implements SubmoduleBuilder {
  readonly #pieceBytes: number;
  readonly #rangeHeights: number;
  #file: AppendOnlyFile | undefined;

  constructor(options: CommitmentsBuilderOptions = {}) {
    this.#pieceBytes = positive(options.pieceBytes ?? PIECE_BYTES, "a piece's bytes");
    this.#rangeHeights = positive(options.rangeHeights ?? RANGE_HEIGHTS, "a range's heights");
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    if (this.#file !== undefined) throw new Error("mod-shielded-commitments is started already");
    const file = await AppendOnlyFile.open(start.folder, COMMITMENTS_NAME, { windowHeights: start.windowHeights });
    try {
      await this.#bringTo(file, start.height, start.read);
    } catch (error) {
      await file.close();
      throw error;
    }
    this.#file = file;
    return {
      files: { [COMMITMENTS_NAME]: file },
      entriesBefore: (name: string, height: number, read: RowRead) => {
        if (name !== COMMITMENTS_NAME) throw new Error(`mod-shielded-commitments gives no file ${name}`);
        return outputsBefore(read, height);
      },
    };
  }

  /** Checks `file` against the chain, then brings it to `height` (see the module comment). */
  async #bringTo(file: AppendOnlyFile, height: number, read: RowRead): Promise<void> {
    if (file.size % COMMITMENT_ENTRY_BYTES !== 0) {
      throw new Error(`file/commitments holds ${file.size} bytes, not whole entries of ${COMMITMENT_ENTRY_BYTES}`);
    }
    const at = file.height;
    if (at !== undefined && at > height) throw new Error(`file/commitments holds height ${at}, above the start's height ${height}`);
    let next = file.size / COMMITMENT_ENTRY_BYTES;
    const held = at === undefined ? 0 : await treeSizeAfter(read, at);
    if (next !== held) throw new Error(`file/commitments holds ${next} entries at height ${at}, and the chain's tree holds ${held} there`);
    let piece: Uint8Array[] = [];
    let pieceBytes = 0;
    let pieceEnd = 0;
    const flush = async (): Promise<void> => {
      if (pieceBytes === 0) return;
      await file.append(pieceEnd, concat(piece));
      piece = [];
      pieceBytes = 0;
    };
    for (let from = at === undefined ? 0 : at + 1; from <= height; from += this.#rangeHeights) {
      const outputs = await outputsBetween(read, from, Math.min(height, from + this.#rangeHeights - 1));
      for (let i = 0; i < outputs.length; ) {
        // One block's outputs: a piece ends at a block's end.
        const blockHeight = outputs[i]!.height;
        let end = i;
        while (end < outputs.length && outputs[end]!.height === blockHeight) end++;
        const block = outputs.slice(i, end);
        i = end;
        next = checkPositions(block, next);
        const bytes = block.length * COMMITMENT_ENTRY_BYTES;
        if (pieceBytes > 0 && pieceBytes + bytes > this.#pieceBytes) await flush();
        for (const output of block) piece.push(output.entry);
        pieceBytes += bytes;
        pieceEnd = blockHeight;
      }
    }
    await flush();
    if (file.height === undefined || file.height < height) await file.append(height, new Uint8Array(0));
    const size = await treeSizeAfter(read, height);
    if (next !== size) throw new Error(`file/commitments holds ${next} entries at height ${height}, and the chain's tree holds ${size} there`);
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const file = this.#file;
    if (file === undefined) throw new Error("mod-shielded-commitments is not started");
    const { height, read } = block;
    const outputs = await outputsBetween(read, height, height);
    const bytes = concat(outputs.map((output) => output.entry));
    if (file.height !== undefined && file.height >= height) return { message: { [COMMITMENTS_NAME]: bytes } };
    const next = checkPositions(outputs, file.size / COMMITMENT_ENTRY_BYTES);
    const size = await treeSizeAfter(read, height);
    if (next !== size) throw new Error(`block ${height} brings file/commitments to ${next} entries, and the chain's tree holds ${size} after it`);
    await file.append(height, bytes);
    return { message: { [COMMITMENTS_NAME]: bytes } };
  }

  async close(): Promise<void> {
    const file = this.#file;
    this.#file = undefined;
    await file?.close();
  }
}

function positive(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${what} is a whole number of 1 or more, got ${value}`);
  return value;
}
