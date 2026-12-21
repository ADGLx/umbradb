/**
 * Where a nullifier's position lies among the stored rows. Position i is the i-th nullifier of the chain; the rows are
 * keyed by height and nothing stored counts the nullifiers before a height. So the submodule keeps marks in memory: a
 * block's start height with the count of nullifiers before it, about one every {@link MARK_SPACING} nullifiers, each
 * exact. They are made as anything reads the rows forward (a start's catch-up, a source's read, a count), and the
 * file gives one at a start: its entries after the block at its height. A count at a height is the mark at or below it
 * plus the rows after the mark, counted per height ({@link nullifierCounts}); a position is read from the mark at or
 * below it. The marks are not kept on disk: a restart makes them again from the file's end and from the reads that
 * follow.
 *
 * A mark that disagrees with one already made (a count that differs at a height, or counts out of order) throws: the
 * file and the stored rows differ.
 */

import { nullifierCounts, type Query } from "./sql.js";

/** About how many nullifiers apart the marks are. */
export const MARK_SPACING = 4096;

/** The count of nullifiers before block `height`. */
export interface Mark {
  readonly height: number;
  readonly before: number;
}

/** The marks of one start (see the module comment), with (0, 0) always among them. */
export class NullifierMarks {
  readonly spacing: number;
  readonly #heights: number[] = [0];
  readonly #befores: number[] = [0];

  constructor(spacing = MARK_SPACING) {
    this.spacing = spacing;
  }

  get size(): number {
    return this.#heights.length;
  }

  /** Index of the last mark at or below `height`. */
  #below(height: number): number {
    let lo = 0;
    let hi = this.#heights.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.#heights[mid]! <= height) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  #at(i: number): Mark {
    return { height: this.#heights[i]!, before: this.#befores[i]! };
  }

  /** The mark at or below `height`. */
  atHeight(height: number): Mark {
    return this.#at(this.#below(height));
  }

  /** The highest mark whose count is at or below `position`: the rows from its height hold the position. */
  atPosition(position: number): Mark {
    let lo = 0;
    let hi = this.#befores.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.#befores[mid]! <= position) lo = mid;
      else hi = mid - 1;
    }
    return this.#at(lo);
  }

  /** The first mark above `height`, if any. */
  after(height: number): Mark | undefined {
    const i = this.#below(height) + 1;
    return i < this.#heights.length ? this.#at(i) : undefined;
  }

  /** Adds an exact count; throws when it disagrees with the marks already made. */
  add(height: number, before: number): void {
    const i = this.#below(height);
    if (this.#heights[i] === height) {
      if (this.#befores[i] !== before) throw new MarkError(height, before, this.#befores[i]!);
      return;
    }
    const next = i + 1 < this.#heights.length ? this.#befores[i + 1]! : Number.POSITIVE_INFINITY;
    if (before < this.#befores[i]! || before > next) throw new MarkError(height, before, before < this.#befores[i]! ? this.#befores[i]! : next);
    this.#heights.splice(i + 1, 0, height);
    this.#befores.splice(i + 1, 0, before);
  }

  /** Adds a mark at a block's start when it is far enough from the mark below it. */
  offer(height: number, before: number): void {
    if (before - this.atHeight(height).before >= this.spacing) this.add(height, before);
  }

  /**
   * The count of nullifiers before block `height`: the mark at or below it, plus the stored rows of the heights from
   * that mark to `height`, counted per height, with marks made on the way.
   */
  async before(query: Query, height: number): Promise<number> {
    const base = this.atHeight(height);
    if (base.height === height) return base.before;
    let before = base.before;
    for await (const [h, count] of nullifierCounts(query, base.height, height)) {
      this.offer(h, before);
      before += count;
    }
    return before;
  }

  /**
   * Makes marks until one lies within {@link spacing} nullifiers (and one block) below `position`, counting forward
   * from the mark below it, at heights up to `last`. A read of the rows from {@link atPosition} then passes few rows
   * before the position.
   */
  async reach(query: Query, position: number, last: number): Promise<void> {
    const base = this.atPosition(position);
    if (position - base.before < this.spacing) return;
    const bound = this.after(base.height);
    const to = Math.min(last + 1, bound?.height ?? last + 1);
    let before = base.before;
    for await (const [h, count] of nullifierCounts(query, base.height, to)) {
      this.offer(h, before);
      before += count;
      if (before > position) return;
    }
    // Counted up to the next mark without passing the position: the count there must be the mark's.
    if (bound !== undefined && bound.height === to) this.add(bound.height, before);
  }
}

/** A mark that disagrees with the marks already made: the nullifier file and the stored rows differ. */
export class MarkError extends Error {
  override readonly name = "MarkError";

  constructor(height: number, before: number, known: number) {
    super(`mod-shielded-nullifiers: ${before} nullifiers before height ${height} disagrees with ${known} already counted: the nullifier file and the stored rows differ`);
  }
}
