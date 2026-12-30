/**
 * The window of heights a follower answers: every height published since it started, up to the last `heights` (20
 * by default: the latest and the 19 before it). A height older than the window, or newer than the latest, is
 * `HeightLeft`.
 *
 * In memory, whatever the window's length: the current tables, and for each height of the window what a past answer
 * needs of it, per layout of a name:
 *
 * - **the cells each height wrote**, each with its value before (the add-on gives them when a block is prepared): a
 *   cell of a record appended replaced a zero, one rewritten in place its earlier value. For a height g, the cells
 *   written after g are merged, each once with its value after g's publication, the earliest kept;
 * - **the blocks each height replaced** (a serve hands them back): the replaced block's masks, valid from the height it
 *   was compiled at to the height before its replacement, and its compiled state (a "copy", at most 34 MB) while it is
 *   one of those that stay in memory ({@link Copies}): those the latest `loadedHeights` heights need (3 by default), and
 *   for each block of each table the `recentCopies` most recently used of the others (3 by default). A copy dropped is
 *   made again by the engine when an answer needs it, from the current cells and the cells written since. Nothing is
 *   written to disk;
 * - **the blocks served and the records held before each height**, so the shape at g is known.
 *
 * An answer at g < latest of a table that did not change since is the latest height's ({@link asThen}), and a device
 * that answers the table makes it. Otherwise: the first pass over the current cells of the blocks served at g, the
 * cells written since taken back, each block that changed since packed with its state of g, the others with the
 * current one: the answer a table built whole at g gives. After a rebuild or a split, the old layout is kept whole,
 * frozen at its last height, until that height leaves the window.
 *
 * At a publication with the window full the oldest height leaves: its cells, the replaced blocks no longer valid at
 * any height of the window (released) and an old layout whose last height left (released).
 */

import type { EnginePastBlock } from "./engine.js";

/** The heights a window holds unless told otherwise: the latest and the 19 before it. */
export const DEFAULT_WINDOW_HEIGHTS = 20;

/** The latest heights whose copies are always in memory unless told otherwise: the latest, which needs none, and the 2 before it. */
export const DEFAULT_LOADED_HEIGHTS = 3;

/** The most recently used copies of older heights kept in memory, for each block of each table, unless told otherwise. */
export const DEFAULT_RECENT_COPIES = 3;

/** A follower's window. No answer depends on `loadedHeights` or `recentCopies`: they trade memory for work. */
export interface WindowOptions {
  /** The heights answered: the latest and the ones before it. {@link DEFAULT_WINDOW_HEIGHTS} by default. */
  readonly heights?: number;
  /**
   * The latest heights whose copies are always in memory, the latest one counted: 1 keeps none, and the window's length or
   * more keeps every height's. {@link DEFAULT_LOADED_HEIGHTS} by default.
   */
  readonly loadedHeights?: number;
  /**
   * The copies of older heights kept in memory for each block of each table, the most recently used: 0 keeps none.
   * {@link DEFAULT_RECENT_COPIES} by default.
   */
  readonly recentCopies?: number;
}

/** The window of a follower that started at `first`, at `latest`: its oldest height, and its latest. */
export function windowOf(first: number, latest: number, heights: number): { readonly oldest: number; readonly latest: number } {
  return { oldest: Math.max(first, latest - heights + 1), latest };
}

/** A block a publication replaced, kept while a height of the window was served by it. */
export interface ReplacedBlock {
  readonly name: string;
  /** The number of the layout (in its name) whose table served it. */
  readonly layout: number;
  readonly table: number;
  readonly block: number;
  /** The heights it was served at: from the height it was compiled at to the height before its replacement. */
  readonly from: number;
  readonly to: number;
  readonly masks: Uint8Array;
  readonly state: EnginePastBlock;
  /** Set when it left the window: released, with the last answer that uses it. */
  left: boolean;
}

/** The cells a height wrote into one table, each with its value before: three columns. */
interface WrittenCells {
  readonly rows: number[];
  readonly cols: number[];
  readonly before: number[];
}

/** What one height changed in a layout. */
interface HeightRecord {
  readonly height: number;
  /** Blocks each table served before it, at the height before. */
  readonly servedBefore: number;
  /** Records or leaves held before it. */
  readonly countBefore: number;
  /** Per table, the cells written into blocks served before it, each with its value before. */
  readonly cells: Map<number, WrittenCells>;
  readonly replaced: ReplacedBlock[];
}

/** What an answer at a past height of a table needs. */
export interface PastPlan {
  /** Blocks served then. */
  readonly blocks: number;
  /** For each of them that changed since, the replaced block valid then, by block. */
  readonly states: ReadonlyMap<number, ReplacedBlock>;
  /** The cells written since into those blocks, each once, with its value then. */
  readonly rows: Uint32Array;
  readonly cols: Uint32Array;
  readonly before: Uint16Array;
}

/** Whether a table that serves `served` blocks now is as it was at the plan's height: none added, replaced or written. */
export function asThen(plan: PastPlan, served: number): boolean {
  return plan.blocks === served && plan.states.size === 0 && plan.cols.length === 0;
}

/** The heights of one layout of a name and what each changed, from its first height to the latest or its last. */
export class LayoutHistory {
  /** The first height the layout served (its start, or the height it was switched to). */
  readonly first: number;
  /** Set once another layout replaced it: the last height it served. */
  last: number | undefined;
  readonly #ring: number;
  readonly #records: HeightRecord[] = [];

  constructor(first: number, ring: number) {
    this.first = first;
    this.#ring = ring;
  }

  /** Starts the record of height `height`, published on the layout's blocks of `servedBefore` and `countBefore` items. */
  begin(height: number, servedBefore: number, countBefore: number): HeightRecord {
    const last = this.#records.at(-1);
    if (height <= this.first || (last !== undefined && height <= last.height)) throw new RangeError(`height ${height} is not after the layout's last`);
    const record: HeightRecord = { height, servedBefore, countBefore, cells: new Map(), replaced: [] };
    this.#records.push(record);
    return record;
  }

  /** Adds the cells a run wrote into table `table` from column `col` along `row`, with the values they replaced. */
  static written(record: HeightRecord, table: number, row: number, col: number, before: Uint16Array): void {
    let cells = record.cells.get(table);
    if (cells === undefined) record.cells.set(table, (cells = { rows: [], cols: [], before: [] }));
    for (let i = 0; i < before.length; i++) {
      cells.rows.push(row);
      cells.cols.push(col + i);
      cells.before.push(before[i]!);
    }
  }

  /** The first record after `g`, or `undefined` when g is the layout's latest height. */
  #after(g: number): HeightRecord | undefined {
    return this.#records.find((r) => r.height > g);
  }

  /** Blocks each table served at `g`; `current` when g is the layout's latest height. */
  servedAt(g: number, current: number): number {
    return this.#after(g)?.servedBefore ?? current;
  }

  /** Items held at `g`; `current` when g is the layout's latest height. */
  countAt(g: number, current: number): number {
    return this.#after(g)?.countBefore ?? current;
  }

  /** The replaced block of table `table`'s block `block` valid at `g`, if the block changed since. */
  replacedAt(table: number, block: number, g: number): ReplacedBlock | undefined {
    for (const r of this.#records) {
      if (r.height <= g) continue;
      const found = r.replaced.find((p) => p.table === table && p.block === block);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** What an answer of table `table` at `g` needs, the layout serving `current` blocks now. */
  planAt(table: number, g: number, current: number): PastPlan {
    const blocks = this.servedAt(g, current);
    const limit = blocks * this.#ring;
    const seen = new Set<number>();
    const rows: number[] = [];
    const cols: number[] = [];
    const before: number[] = [];
    const states = new Map<number, ReplacedBlock>();
    for (const r of this.#records) {
      if (r.height <= g) continue;
      const cells = r.cells.get(table);
      if (cells !== undefined) {
        for (let i = 0; i < cells.cols.length; i++) {
          const col = cells.cols[i]!;
          if (col >= limit) continue;
          // Rows are below 2^16 and columns below 2^30: the key is exact.
          const key = col * 65_536 + cells.rows[i]!;
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push(cells.rows[i]!);
          cols.push(col);
          before.push(cells.before[i]!);
        }
      }
      for (const p of r.replaced) if (p.table === table && p.block < blocks && !states.has(p.block)) states.set(p.block, p);
    }
    return { blocks, states, rows: Uint32Array.from(rows), cols: Uint32Array.from(cols), before: Uint16Array.from(before) };
  }

  /** Drops the records of heights up to `oldest` (no height of the window needs them) and returns their replaced blocks. */
  leave(oldest: number): ReplacedBlock[] {
    const left: ReplacedBlock[] = [];
    while (this.#records.length > 0 && this.#records[0]!.height <= oldest) left.push(...this.#records.shift()!.replaced);
    return left;
  }

  /** The replaced blocks of the latest record, if it is of `height`. */
  replacedAtHeight(height: number): readonly ReplacedBlock[] {
    const last = this.#records.at(-1);
    return last?.height === height ? last.replaced : [];
  }

  /** The heights kept: those after the oldest of the window that this layout served. */
  get heights(): number {
    return this.#records.length;
  }

  /** Every replaced block kept. */
  replaced(): ReplacedBlock[] {
    return this.#records.flatMap((r) => r.replaced);
  }

  /** Cells kept for the take-back, per table. */
  cellsKept(tables: number): number[] {
    const counts = new Array<number>(tables).fill(0);
    for (const r of this.#records) for (const [t, c] of r.cells) counts[t] = (counts[t] ?? 0) + c.cols.length;
    return counts;
  }
}

/** What {@link Copies} hold now, and what they cost since the follower started. */
export interface CopiesReport {
  /** Copies in memory, and their bytes. */
  readonly copies: number;
  readonly copyBytes: number;
  /** Copies made again, and the time that took, all of them together. */
  readonly copiesMade: number;
  readonly copiesMadeMs: number;
  /**
   * Times the engine refused one table's part of a call since as many copies were being made as it makes at a time: a
   * call that asks several tables may count several times, and be answered in the end.
   */
  readonly copiesRefused: number;
}

/** What {@link Copies} know of a replaced block in the window, or of one that left it while answers use it. */
interface Copy {
  /** The answers that use it now: it is released once it left the window and none does. */
  answers: number;
  /** No height of the latest `loadedHeights` needs it: it is in memory only among the most recently used. */
  aged: boolean;
  /** What `info()` said when it was last looked at. */
  made: number;
  madeMs: number;
  failed: number;
}

/**
 * Which replaced blocks' compiled states ("copies") of one follower are in memory. A copy stays while one of the latest
 * `loadedHeights` needs it. Then it is one of the others of its block, of which the `recentCopies` most recently used
 * stay: a copy is used when it leaves the latest heights, and when an answer that needed it ends, whether it was in memory
 * or was made again for it. The one dropped gives its memory back at once, or when the last answer that uses it ends.
 */
export class Copies {
  readonly loadedHeights: number;
  readonly recentCopies: number;
  readonly #tell: (error: unknown) => void;
  readonly #kept = new Map<ReplacedBlock, Copy>();
  /** By block of a table of a layout: the copies in memory that no latest height needs, the least recently used first. */
  readonly #recent = new Map<string, ReplacedBlock[]>();
  #made = 0;
  #madeMs = 0;
  #refused = 0;

  constructor(loadedHeights: number, recentCopies: number, tell: (error: unknown) => void) {
    this.loadedHeights = loadedHeights;
    this.recentCopies = recentCopies;
    this.#tell = tell;
  }

  /** Takes a block a publication replaced, its copy in memory. */
  keep(block: ReplacedBlock): void {
    if (!block.left) this.#kept.set(block, { answers: 0, aged: false, made: 0, madeMs: 0, failed: 0 });
  }

  /** After `height` is published: the copies none of the latest `loadedHeights` needs join the others. Never throws. */
  published(height: number): void {
    const from = height - this.loadedHeights + 1;
    for (const [block, copy] of this.#kept) {
      if (copy.aged || block.to >= from) continue;
      copy.aged = true;
      this.#use(block);
    }
  }

  /** Before an answer with `blocks`' copies: {@link used} is called once it ends. */
  using(blocks: Iterable<ReplacedBlock>): void {
    for (const block of blocks) {
      const copy = this.#kept.get(block);
      if (copy !== undefined) copy.answers++;
    }
  }

  /**
   * After an answer with `blocks`' copies ended, or failed with `error`: counts those made again for it, tells of one that
   * could not be made (once, however many answers waited for it), and makes each the most recently used; for an answer
   * that failed, only one that was made for it. A block that left meanwhile is released with its last answer. Never throws.
   */
  used(blocks: Iterable<ReplacedBlock>, error?: unknown): void {
    for (const block of blocks) {
      const copy = this.#kept.get(block);
      if (copy === undefined) continue;
      copy.answers--;
      try {
        const info = block.state.info();
        this.#made += info.made - copy.made;
        this.#madeMs += info.madeMs - copy.madeMs;
        if (info.failed > copy.failed) this.#tell(error ?? new Error(`the copy of ${pieceOf(block)} at height ${block.to} could not be made again`));
        copy.made = info.made;
        copy.madeMs = info.madeMs;
        copy.failed = info.failed;
        const known = this.#recent.get(pieceOf(block))?.includes(block) === true;
        if (copy.aged && info.loaded && !block.left && (error === undefined || !known)) this.#use(block);
        if (block.left && copy.answers === 0) this.#release(block);
      } catch (failure) {
        this.#tell(failure);
      }
    }
  }

  /** Counts a table's part of a call refused since as many copies were being made as the engine makes at a time. */
  refused(): void {
    this.#refused++;
  }

  /** Makes a block's copy the most recently used of its block's others, and drops those past `recentCopies`. */
  #use(block: ReplacedBlock): void {
    const piece = pieceOf(block);
    const recent = this.#recent.get(piece)?.filter((other) => other !== block) ?? [];
    recent.push(block);
    while (recent.length > this.recentCopies) {
      const dropped = recent.shift()!;
      try {
        dropped.state.letGo();
      } catch (error) {
        this.#tell(error);
      }
    }
    if (recent.length === 0) this.#recent.delete(piece);
    else this.#recent.set(piece, recent);
  }

  #release(block: ReplacedBlock): void {
    this.#kept.delete(block);
    block.state.release();
  }

  /** A replaced block that left the window: released, at once or with the last answer that uses it. */
  leave(block: ReplacedBlock): void {
    if (block.left) return;
    block.left = true;
    const piece = pieceOf(block);
    const recent = this.#recent.get(piece)?.filter((other) => other !== block);
    if (recent === undefined || recent.length === 0) this.#recent.delete(piece);
    else this.#recent.set(piece, recent);
    if ((this.#kept.get(block)?.answers ?? 0) === 0) this.#release(block);
  }

  report(): CopiesReport {
    let copies = 0;
    let copyBytes = 0;
    for (const block of this.#kept.keys()) {
      const info = block.state.info();
      if (!info.loaded) continue;
      copies++;
      copyBytes += info.bytes;
    }
    return { copies, copyBytes, copiesMade: this.#made, copiesMadeMs: this.#madeMs, copiesRefused: this.#refused };
  }
}

/** The block of a table of a layout a replaced block was. */
function pieceOf(block: Pick<ReplacedBlock, "name" | "layout" | "table" | "block">): string {
  return `${block.name}/${block.layout}/${block.table}/${block.block}`;
}
