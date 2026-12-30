/**
 * One followed name: the N balanced tables of one name of a sync module (`commitments`, `paths`, …), following the
 * chain a block at a time.
 *
 * - **The shape** is a function of the name's records and its chunk (`allocationFor`): the records fall in a step of
 *   `chunk` records, and every count of a step has one allocation. At every height served, the name has the allocation
 *   of its records at that height, whatever height it started at and however long its builds take.
 * - **A start** reads the name's records at a height from its {@link RecordSource} and builds each table of their
 *   allocation whole, a unit of blocks at a time. The nullifier name is a name of records like any other: a
 *   nullifier's record at its entry's position.
 * - **A chain block** is prepared: its changes become runs of cells (`./plan.ts`), and every changed block of every
 *   table is compiled aside, off the JavaScript thread. Nothing served changes. A table that received nothing does no
 *   work and keeps its masks.
 * - **Serving** puts the prepared blocks of every table in place, synchronously, and updates the counts, each served
 *   block's masks (kept in memory) and each block's `changed` height (the last height it was compiled again).
 * - **The window** (`./window.ts`): each height served records, per layout, the cells it wrote with their values
 *   before, the blocks it replaced (handed back by the serve) and the shape before it, so the name answers every height
 *   of the follower's window. After a switch the old layout is kept whole, frozen at its last height, until that height
 *   leaves the window; what leaves is released at the publication that makes it leave.
 * - **A switch** to another allocation (another shape, or more tables: a split) happens at the chain block whose
 *   records reach a step with another allocation, and at no other. The block is placed on the allocation of the
 *   records after it: the tables served when they have it, whether or not a next layout is ready, and otherwise the
 *   new layout, served from that height for every table of the name, every block's `changed` that height. The old
 *   tables answer the heights they served until the last of them leaves the window, then are released (at once without
 *   a window; an answer in flight keeps one until it ends). A step can have the allocation of the one before it:
 *   nothing is built and nothing switches.
 * - **The next layout, in the background.** Once `margin` or fewer records are left in the step and the next step has
 *   another allocation, that one is built on the build pool from the source at the height just published, while the
 *   current tables go on following and answering. The changes published meanwhile are kept (a block that changes
 *   nothing in the name is not); at the switch they are written to the new tables with that height's changes, each
 *   block they touch compiled once. A layout that is ready waits for its block. A block that switches while a layout is
 *   being built waits for that build to end. When the layout is not the one the block needs (none is under way, the
 *   build failed, or the block goes past the step it is for), it is released and the one needed is built on the main
 *   pool from the height published: one build of a name runs at a time, and a name holds two layouts at most beside its
 *   window. A layout built for a block belongs to the preparation until it is served: a preparation discarded, or one
 *   that fails, releases it. What the name serves stays as it was, and so does a layout built in the background that
 *   is the one needed. When a layout a block needs cannot be built, its height is not served, in no other shape either,
 *   and may be prepared again.
 * - **A preparation is served only on the state it was planned on**: the height, records and served blocks of the
 *   tables it was placed on, and for a switch the layout built and the chain blocks kept for it. Otherwise it is
 *   `stale` and nothing of it is served.
 * - **A background build that fails** is reported (to `onBuildError`, or with no handler written once with
 *   `console.warn` for a run of failures), and tried again after a backoff by height: 2 heights after the first
 *   failure, then 4, 8, … up to 128 (`lastBuildError`). A block that switches meanwhile builds its own layout on the
 *   main pool, as above.
 * - **No allowed layout.** A layout has at most `maxTables` tables (the most a call takes). When the next step has no
 *   such layout, that is reported as a failed build and the name goes on to the end of its step. At the chain block
 *   whose records reach the next step, the name **stops following**: it is reported once, its view says so, its tables
 *   are released at that publication (an answer in flight keeps one until it ends), and the follower goes on with the
 *   other names. A start in such a step starts the name stopped.
 */

import { MAX_CALL_TABLES } from "../call.js";
import { allocationFor } from "../capacity.js";
import { recordsInTable } from "../placement.js";
import type { Profile } from "../profile.js";
import { HeightLeft } from "../routes.js";
import { colsFor, recordGeometry } from "../shape.js";
import { type EngineAnswers, type EnginePastCall, type EnginePool, type EnginePrepared, type EngineTable, isPastBusy, type TableEngine } from "./engine.js";
import { FollowError } from "./errors.js";
import { keyedParts, now } from "./fill.js";
import { type BlockPlan, type FullPlan, groupsOfLeaves, type NameLayout, type NameState, planBlock } from "./plan.js";
import { type BlockChanges, joinedChanges, type RecordSource } from "./source.js";
import { asThen, type Copies, LayoutHistory, type ReplacedBlock } from "./window.js";

/** How one name is followed. */
export interface NameOptions {
  readonly name: string;
  readonly layout: NameLayout;
  readonly recordBytes: number;
  /**
   * The length of a step, in records (`records`) or groups (`groups`): the tables are allocated for the next multiple
   * of it above the name's records. Part of the shape: two servers serve the same shapes when their chunks are equal.
   */
  readonly chunk: number;
  /**
   * The records (or groups) left in the step at which the next layout starts building in the background:
   * `defaultMargin` when not given. It changes no shape and no height a shape is served from, only whether the block
   * that switches has to wait for its layout.
   */
  readonly margin?: number;
  readonly source: RecordSource;
}

/** The margin when none is given: 1,024 records or 4 groups (1,024 leaves), at most half the chunk and at least 1. */
export function defaultMargin(layout: NameLayout, chunk: number): number {
  return Math.max(1, Math.min(layout === "groups" ? 4 : 1024, Math.floor(chunk / 2)));
}

/** What a name serves at a height: what the manifest of that height says of it. */
export interface NameView {
  readonly name: string;
  readonly height: number;
  /** N. */
  readonly tables: number;
  readonly rows: number;
  /** The columns served (every table serves the same). */
  readonly cols: number;
  /** Records (`records`) or leaves (`groups`). */
  readonly count: number;
  /** Column blocks allocated in each table. */
  readonly capacity: number;
  /** Per table and served block, the last height it was compiled again (the start's height after a start). */
  readonly changed: readonly (readonly number[])[];
  /**
   * Set once the name stopped following (no allowed layout holds its records): the height it stopped at, and why. It
   * then serves nothing: no table, no column, and its sync module leaves it out of the manifest.
   */
  readonly stopped?: { readonly height: number; readonly reason: string };
}

/** A full build's times. */
export interface BuildTiming {
  readonly height: number;
  readonly pool: EnginePool;
  /** Per table, the build's time on its pool. */
  readonly buildMs: readonly number[];
  /** The time the fill held the JavaScript thread, all tables. */
  readonly fillMs: number;
  /** From the build's start to its tables, all tables. */
  readonly wallMs: number;
}

/** One block's compile. */
export interface BlockTiming {
  readonly table: number;
  readonly block: number;
  readonly hintsMs: number;
  readonly packingMs: number;
  readonly compileMs: number;
}

/** What preparing a chain block cost a name. */
export interface NameTiming {
  readonly name: string;
  /** The runs computed, on the JavaScript thread. */
  readonly placeMs: number;
  /** Waiting for a layout the height switches to, not ready when it was placed. */
  readonly waitMs: number;
  /** From the preparation's start to its last compile. */
  readonly prepareMs: number;
  readonly blocks: readonly BlockTiming[];
  /** Whether the height switches the name to a new layout. */
  readonly switched: boolean;
  /** The build the height waited for, when one ran for it on the main pool. */
  readonly build?: BuildTiming;
  /** Whether the name stops following at this height: its records reach a step no allowed layout holds. */
  readonly stopped?: boolean;
}

/** The tables of a name at one layout, and what they serve. */
interface TableSet {
  /** The layout's number in its name: 0 at the start, one more at each switch. */
  id: number;
  /** The heights the layout served and what each changed: the window's record of it. */
  history: LayoutHistory;
  readonly tables: number;
  readonly rows: number;
  /** Column blocks allocated in each table. */
  readonly capacity: number;
  readonly engineTables: EngineTable[];
  height: number;
  count: number;
  served: number;
  readonly masks: Uint8Array[][];
  readonly changed: number[][];
  readonly generations: number[];
  readonly build: BuildTiming;
}

/** A chain block of a name placed on its tables and not compiled yet. */
export interface PlacedName {
  readonly name: string;
  readonly height: number;
  /** Internal: the tables, the plan and what the block waited for. */
  readonly set: unknown;
}

/**
 * What a chain block was planned on: the tables served then, their height, records and served blocks, and for a switch
 * to the layout built in the background, that build and the chain blocks kept for it.
 */
interface PlannedOn {
  readonly current: TableSet;
  readonly height: number;
  readonly count: number;
  readonly served: number;
  readonly pending: Pending | undefined;
  readonly kept: number;
}

interface Placed extends PlacedName {
  readonly started: number;
  readonly set: TableSet;
  readonly plan: BlockPlan;
  readonly changes: BlockChanges;
  readonly replaces: TableSet | undefined;
  readonly placeMs: number;
  readonly waitMs: number;
  readonly build: BuildTiming | undefined;
  readonly on: PlannedOn;
  /** A layout built for this block on the main pool: the preparation's until it is served, released otherwise. */
  readonly owned: TableSet | undefined;
  /** Set when no allowed layout holds the block: the name stops following at its height. */
  readonly stop?: FollowError;
}

/** A chain block of a name prepared and not served yet. */
export interface PreparedName {
  readonly name: string;
  readonly height: number;
  readonly timing: NameTiming;
  /** Internal: the tables it is for, its plan, its prepared blocks, and the old tables a switch replaces. */
  readonly set: unknown;
}

interface Prepared extends PreparedName {
  readonly set: TableSet;
  readonly plan: BlockPlan;
  readonly blocks: readonly (readonly EnginePrepared[])[];
  readonly changes: BlockChanges;
  readonly replaces: TableSet | undefined;
  readonly on: PlannedOn;
  readonly owned: TableSet | undefined;
  readonly stop: FollowError | undefined;
  /** Whether it was served or discarded: either happens once. */
  done: boolean;
}

/** The next step's layout being built in the background, or built and waiting for its block. */
interface Pending {
  /** What is being built: known from its start, before there is a result. */
  readonly allocation: Allocation;
  /** The changes published on the old tables since the height it is built from, each block that changed the name. */
  readonly kept: BlockChanges[];
  readonly promise: Promise<void>;
  result?: TableSet;
}

/** The heights a background build waits before it is tried again after `failures` failures in a row: 2, 4, … 128. */
export function retryHeights(failures: number): number {
  return Math.min(2 ** Math.max(1, failures), MOST_HEIGHTS_BETWEEN_TRIES);
}

/** The most heights between two tries of a background build that keeps failing. */
export const MOST_HEIGHTS_BETWEEN_TRIES = 128;

/** The background builds of a name that failed in a row: the last one's height and error, and when to try again. */
export interface BuildFailure {
  /** The height the name served when the last failure was known. */
  readonly height: number;
  readonly error: unknown;
  /** Failures in a row. */
  readonly failures: number;
  /** The first height whose publication tries again. */
  readonly retryAt: number;
}

/** The allocation of a build: N, the rows and the blocks of each table. */
interface Allocation {
  readonly tables: number;
  readonly rows: number;
  readonly capacity: number;
}

/** Whether two allocations are the same tables: as many, of the same rows and blocks. */
const sameTables = (a: Allocation, b: Allocation): boolean => a.tables === b.tables && a.rows === b.rows && a.capacity === b.capacity;

/** The records a step counts: a name's records, or the groups its leaves fill or start. */
const entriesOf = (layout: NameLayout, count: number): number => (layout === "groups" ? groupsOfLeaves(count) : count);

export class FollowedName {
  readonly name: string;
  readonly layout: NameLayout;
  readonly recordBytes: number;
  readonly chunk: number;
  readonly margin: number;
  readonly #profile: Profile;
  readonly #engine: TableEngine;
  readonly #source: RecordSource;
  #current: TableSet;
  #pending: Pending | undefined;
  #closed = false;
  /** The most tables a layout has. */
  readonly #maxTables: number;
  /** Set once the name stopped following. */
  #stopped: { readonly height: number; readonly error: FollowError } | undefined;
  /** Failures told at the next publication's end, not inside it. */
  readonly #toReport: unknown[] = [];
  /** Layouts replaced by a switch, frozen at their last height, kept while that height is in the window. */
  #old: TableSet[] = [];
  /** The layouts served so far: the next one's number. */
  #layouts = 1;
  /** Which replaced blocks' copies stay in memory; none for a follower without a window. */
  readonly #copies: Copies | undefined;
  /** Hears of a background build that failed and of the name stopping; with none, `console.warn` is written to. */
  readonly #onBuildError: ((error: unknown) => void) | undefined;
  /** The background builds that failed in a row, until one is built. */
  #buildFailure: BuildFailure | undefined;

  private constructor(
    profile: Profile,
    engine: TableEngine,
    options: NameOptions,
    current: TableSet,
    onBuildError: ((error: unknown) => void) | undefined,
    maxTables: number,
    copies: Copies | undefined,
  ) {
    this.name = options.name;
    this.layout = options.layout;
    this.recordBytes = options.recordBytes;
    this.chunk = options.chunk;
    this.margin = options.margin ?? defaultMargin(options.layout, options.chunk);
    this.#profile = profile;
    this.#engine = engine;
    this.#source = options.source;
    this.#current = current;
    this.#onBuildError = onBuildError;
    this.#maxTables = maxTables;
    this.#copies = copies;
  }

  /** Checks a name's options. */
  static check(options: NameOptions): void {
    if (!["records", "groups"].includes(options.layout)) throw new RangeError(`${options.name}: no layout ${String(options.layout)}`);
    for (const [what, value] of [["chunk", options.chunk], ["margin", options.margin ?? 1]] as const) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${options.name}: the ${what} is a whole number of 1 or more, got ${value}`);
    }
  }

  /**
   * Builds the name's tables from its source at `height`, on `pool`: `main` for a start before any route opens.
   * `onBuildError` hears of a background build that failed, and of the name stopping; without it, those are written
   * with `console.warn`. When no layout of `maxTables` tables or fewer holds the records, the name starts stopped (and
   * that is reported). `copies` keeps the window's replaced blocks; without it the name keeps none past a publication.
   */
  static async start(
    profile: Profile,
    engine: TableEngine,
    options: NameOptions,
    height: number,
    pool: EnginePool,
    onBuildError?: (error: unknown) => void,
    maxTables: number = MAX_CALL_TABLES,
    copies?: Copies,
  ): Promise<FollowedName> {
    FollowedName.check(options);
    const count = await options.source.count(height);
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`${options.name}: the source counts ${count} items at height ${height}`);
    const probe: BuildProbe = { profile, engine, layout: options.layout, recordBytes: options.recordBytes, chunk: options.chunk, source: options.source, name: options.name, maxTables };
    let allocation: Allocation;
    try {
      allocation = allocate(probe, entriesOf(options.layout, count));
    } catch (error) {
      if (!(error instanceof FollowError && error.kind === "no-layout")) throw error;
      const stopped = new FollowedName(profile, engine, options, emptySet(profile, height, count), onBuildError, maxTables, copies);
      stopped.#stopped = { height, error: stoppedError(options.name, height, error) };
      stopped.#tell(stopped.#stopped.error);
      return stopped;
    }
    const set = await buildSet(probe, allocation, height, count, pool);
    return new FollowedName(profile, engine, options, set, onBuildError, maxTables, copies);
  }

  /** Set once the name stopped following (no allowed layout holds its records): the height, and why. */
  get stopped(): { readonly height: number; readonly error: FollowError } | undefined {
    return this.#stopped;
  }

  /** The height the name serves. */
  get height(): number {
    return this.#current.height;
  }

  /** What the name serves now. */
  view(): NameView {
    const set = this.#current;
    return {
      name: this.name,
      height: set.height,
      tables: set.tables,
      rows: set.rows,
      cols: set.served * this.#profile.ring,
      count: set.count,
      capacity: set.capacity,
      changed: set.changed.map((heights) => [...heights]),
      ...(this.#stopped === undefined ? {} : { stopped: { height: this.#stopped.height, reason: this.#stopped.error.message } }),
    };
  }

  /**
   * What the name served at height `g`, a height the window holds: its layout's tables, rows and capacity, the blocks
   * served and the items held then, and each served block's `changed` height then. `undefined` when no layout of the
   * name served `g` (it left the window, or is not published), or the name stopped.
   */
  viewAt(g: number): NameView | undefined {
    if (this.#stopped !== undefined) return g === this.#current.height ? this.view() : undefined;
    const set = this.#setAt(g);
    if (set === undefined) return undefined;
    if (g >= set.height) return { ...this.#viewOf(set), height: g };
    const served = set.history.servedAt(g, set.served);
    return {
      ...this.#viewOf(set),
      height: g,
      cols: served * this.#profile.ring,
      count: set.history.countAt(g, set.count),
      changed: set.changed.map((heights, k) => heights.slice(0, served).map((h, b) => set.history.replacedAt(k, b, g)?.from ?? h)),
    };
  }

  #viewOf(set: TableSet): NameView {
    return {
      name: this.name,
      height: set.height,
      tables: set.tables,
      rows: set.rows,
      cols: set.served * this.#profile.ring,
      count: set.count,
      capacity: set.capacity,
      changed: set.changed.map((heights) => [...heights]),
    };
  }

  /** The layout that served height `g`: the current one from its first height, or an old one kept for the window. */
  #setAt(g: number): TableSet | undefined {
    const c = this.#current;
    if (g >= c.history.first && g <= c.height) return c;
    return this.#old.find((s) => g >= s.history.first && g <= s.height);
  }

  /**
   * Answers R requests to table `k` as it was at height `g`, a height of the window: the current height's path, or
   * the add-on's answer at an earlier height from the cells written since and the blocks replaced since. `HeightLeft`
   * when no layout of the name served `g`, or when the table changed while the call was processed.
   *
   * A table a device answers that did not change since `g` takes the current height's path too, so the device answers.
   * One the CPU answers does not: that path makes one pass over a table at a time, of at most 32 requests, so calls of
   * 32 follow one another; the answers at an earlier height run side by side and keep more of the processors busy.
   *
   * The plan and the engine's call are made in one turn of the JavaScript thread, as a publication is, and the engine
   * takes the table's served blocks at the call: a table as it was at `g` is still so when it is answered.
   */
  async answerAt(k: number, g: number, requests: Uint8Array): Promise<Uint8Array> {
    const set = this.#setAt(g);
    if (set === undefined) throw new HeightLeft(`${this.name} serves no layout at height ${g}`);
    const table = set.engineTables[k];
    if (table === undefined) throw new Error(`${this.name} has no table ${k} followed`);
    const generation = set.generations[k]!;
    const plan = g >= set.height ? undefined : set.history.planAt(k, g, set.served);
    let answered: EngineAnswers;
    if (plan === undefined || (set === this.#current && asThen(plan, set.served) && table.info().backend !== "cpu")) {
      answered = await table.answer(requests);
    } else {
      const past: EnginePastCall = {
        blocks: plan.blocks,
        states: [...plan.states.values()].map((r) => r.state),
        rows: plan.rows,
        cols: plan.cols,
        before: plan.before,
      };
      this.#copies?.using(plan.states.values());
      try {
        answered = await table.answerPast(requests, past);
      } catch (error) {
        if (isPastBusy(error)) this.#copies?.refused();
        this.#copies?.used(plan.states.values(), error);
        throw error;
      }
      this.#copies?.used(plan.states.values());
    }
    if (answered.generation !== generation) throw new HeightLeft(`the tables of ${this.name} changed while the call was processed`);
    return answered.answers;
  }

  /**
   * Table `k`'s block `block`'s masks at height `g`, from memory: the replaced block's valid then, or the block's now.
   * `HeightLeft` when no layout of the name served `g`; `undefined` past the tables or the blocks served then.
   */
  masksAt(k: number, block: number, g: number): Uint8Array | undefined {
    const set = this.#setAt(g);
    if (set === undefined) throw new HeightLeft(`${this.name} serves no layout at height ${g}`);
    if (g >= set.height) return set.masks[k]?.[block];
    if (block >= set.history.servedAt(g, set.served)) return undefined;
    return set.history.replacedAt(k, block, g)?.masks ?? set.masks[k]?.[block];
  }

  /**
   * The window's bookkeeping after a height is published: every record of a height up to `oldest` is dropped, the
   * blocks it replaced released, an old layout whose last height is below `oldest` released; the copies of the blocks the
   * height `height` replaced, still needed, are kept. Never throws.
   */
  afterWindow(oldest: number, height: number): void {
    const leave = (b: ReplacedBlock): void => {
      if (this.#copies !== undefined) this.#copies.leave(b);
      else if (!b.left) {
        b.left = true;
        b.state.release();
      }
    };
    for (const b of this.#current.history.leave(oldest)) leave(b);
    this.#old = this.#old.filter((set) => {
      if (set.height < oldest) {
        for (const b of set.history.replaced()) leave(b);
        releaseSet(set);
        return false;
      }
      for (const b of set.history.leave(oldest)) leave(b);
      return true;
    });
    if (this.#copies !== undefined && height > oldest) for (const b of this.#current.history.replacedAtHeight(height)) this.#copies.keep(b);
  }

  /** What the window keeps of the name: per table of the current layout, and the old layouts' bytes. */
  windowReport(): {
    readonly heights: number;
    readonly tables: readonly { readonly replaced: number; readonly loadedBytes: number; readonly cells: number }[];
    readonly layouts: readonly { readonly last: number; readonly bytes: number }[];
  } {
    const set = this.#current;
    const cells = set.history.cellsKept(set.tables);
    const tables = Array.from({ length: set.tables }, (_, k) => {
      const replaced = set.history.replaced().filter((b) => b.table === k && !b.left);
      return { replaced: replaced.length, loadedBytes: replaced.reduce((n, b) => n + bytesOf(b), 0), cells: cells[k]! };
    });
    const layouts = this.#old.map((old) => ({ last: old.height, bytes: setBytes(old) + old.history.replaced().reduce((n, b) => n + bytesOf(b), 0) }));
    return { heights: set.history.heights, tables, layouts };
  }

  /** The table that answers table k now, and its generation; `undefined` past the tables. */
  table(k: number): { readonly table: EngineTable; readonly generation: number } | undefined {
    const set = this.#current;
    const table = set.engineTables[k];
    return table === undefined ? undefined : { table, generation: set.generations[k]! };
  }

  /** A served block's masks now, from memory; `undefined` past the tables or the served blocks. */
  masks(k: number, block: number): Uint8Array | undefined {
    return this.#current.masks[k]?.[block];
  }

  /**
   * Bytes the name's tables hold, per table, now; those of a layout being built, once built; and those of the old
   * layouts the window keeps, per layout.
   */
  memory(): { readonly tables: readonly number[]; readonly building: readonly number[]; readonly kept: readonly number[] } {
    const bytes = (set: TableSet | undefined): number[] =>
      (set?.engineTables ?? []).map((t) => {
        const info = t.info();
        return info.cellsBytes + info.packingBytes;
      });
    return { tables: bytes(this.#current), building: bytes(this.#pending?.result), kept: this.#old.map(setBytes) };
  }

  /** Whether a layout is being built, or built and waiting for its switch. */
  get building(): "no" | "running" | "ready" {
    return this.#pending === undefined ? "no" : this.#pending.result === undefined ? "running" : "ready";
  }

  /** The state the planner reads of a set of tables. */
  #state(set: TableSet): NameState {
    return {
      layout: this.layout,
      recordBytes: this.recordBytes,
      tables: set.tables,
      rows: set.rows,
      capacity: set.capacity,
      count: set.count,
      served: set.served,
    };
  }

  #probe(): BuildProbe {
    return {
      profile: this.#profile,
      engine: this.#engine,
      layout: this.layout,
      recordBytes: this.recordBytes,
      chunk: this.chunk,
      source: this.#source,
      name: this.name,
      maxTables: this.#maxTables,
    };
  }

  /**
   * Prepares chain block `height`'s changes: every changed block compiled aside. Rejects, with nothing prepared left
   * behind, when a compile or a build fails; the name stays at its height.
   */
  async prepare(height: number, changes: BlockChanges): Promise<PreparedName> {
    return this.compile(await this.place(height, changes));
  }

  /**
   * The first half of {@link FollowedName.prepare}: the runs of chain block `height`'s changes on the tables that will
   * serve it, those of the allocation of the records after it. When the tables served have another, a layout being
   * built in the background is waited for; it is the one used when it is the one needed, and otherwise it is released
   * and the one needed is built for the block on the main pool. Nothing is compiled yet, and nothing served changes: a
   * layout built for the block is the placement's, given back by {@link FollowedName.drop} or a failed compile. Rejects
   * when the layout the block needs cannot be built.
   */
  async place(height: number, changes: BlockChanges): Promise<PlacedName> {
    if (this.#closed) throw new FollowError("closed", `${this.name} is closed`);
    if (this.#stopped !== undefined) throw new FollowError("not-following", `${this.name} stopped following at height ${this.#stopped.height}`);
    if (!(height > this.#current.height)) throw new RangeError(`${this.name}: height ${height} is not after ${this.#current.height}`);
    const started = now();
    const base = this.#current;
    const count = base.count + (changes.appended ?? []).length;
    let on: PlannedOn = { current: base, height: base.height, count: base.count, served: base.served, pending: undefined, kept: 0 };
    let need: Allocation;
    try {
      need = allocate(this.#probe(), entriesOf(this.layout, count));
    } catch (error) {
      if (!(error instanceof FollowError && error.kind === "no-layout")) throw error;
      // The block reaches a step no allowed layout holds: the name stops following at this height.
      const stop: Placed = {
        name: this.name,
        height,
        started,
        set: base,
        plan: { kind: "fits", count, served: base.served, tables: [] },
        changes,
        replaces: undefined,
        placeMs: now() - started,
        waitMs: 0,
        build: undefined,
        on,
        owned: undefined,
        stop: stoppedError(this.name, height, error),
      };
      return stop;
    }
    let set = base;
    let planned = changes;
    let replaces: TableSet | undefined;
    let owned: TableSet | undefined;
    let waitMs = 0;
    if (!sameTables(need, base)) {
      // The block switches the name: to the layout built in the background when it is the one needed, and otherwise to
      // one built for the block, from the height served, on the main pool. A background build still running ends first,
      // whichever layout it is for, so that one build of the name runs at a time.
      const waited = now();
      if (this.#pending !== undefined && this.#pending.result === undefined) {
        await this.#pending.promise;
        waitMs = now() - waited;
        this.#stillOn(on, height);
      }
      const next = this.#pending;
      if (next?.result !== undefined && sameTables(need, next.allocation)) {
        set = next.result;
        planned = joinedChanges([...next.kept, changes]);
        on = { ...on, pending: next, kept: next.kept.length };
      } else {
        // A layout of a step this block goes past: released first, for the room it takes.
        this.#replacePending(undefined);
        owned = await buildSet(this.#probe(), need, base.height, base.count, "main");
        waitMs = now() - waited;
        set = owned;
      }
      replaces = base;
    }
    const placed = now();
    let plan: BlockPlan | FullPlan;
    try {
      if (owned !== undefined) this.#stillOn(on, height);
      plan = planBlock(this.#profile, this.#state(set), planned);
      // The allocation of the records after the block holds them.
      if (plan.kind === "full") throw new Error(`${this.name}: chain block ${height} does not fit the layout of the ${count} items after it`);
    } catch (error) {
      if (owned !== undefined) releaseSet(owned);
      throw error;
    }
    const placedName: Placed = { name: this.name, height, started, set, plan, changes, replaces, placeMs: now() - placed, waitMs, build: owned?.build, on, owned };
    return placedName;
  }

  /** After a wait: throws when the name was closed or serves another state than the one a block is being placed on. */
  #stillOn(on: PlannedOn, height: number): void {
    if (this.#closed) throw new FollowError("closed", `${this.name} was closed while chain block ${height} waited for a layout`);
    const c = this.#current;
    if (c !== on.current || c.height !== on.height || c.count !== on.count) {
      throw new FollowError("stale", `${this.name}: its tables changed while chain block ${height} waited for a layout`);
    }
  }

  /** Gives back what a placement holds (a layout built for its block) when it will not be compiled. */
  drop(placedName: PlacedName): void {
    const owned = (placedName as Placed).owned;
    if (owned !== undefined) releaseSet(owned);
  }

  /** The second half of {@link FollowedName.prepare}: every changed block compiled aside, all dispatched together. */
  async compile(placedName: PlacedName): Promise<PreparedName> {
    const { height, started, set, plan: fits, changes, replaces, placeMs, waitMs, build, on, owned, stop } = placedName as Placed;
    const settled = await Promise.allSettled(
      fits.tables.map((work) =>
        Promise.allSettled(work.blocks.map((b) => set.engineTables[work.table]!.prepareBlock(b.block, { runs: b.runs }))),
      ),
    );
    const blocks: EnginePrepared[][] = [];
    let failure: unknown;
    settled.forEach((outcome, i) => {
      const mine: EnginePrepared[] = [];
      for (const one of outcome.status === "fulfilled" ? outcome.value : []) {
        if (one.status === "fulfilled") mine.push(one.value);
        else failure ??= one.reason;
      }
      if (outcome.status === "rejected") failure ??= outcome.reason;
      // The window takes each run's cells back to the values it replaced: a block prepared without them is a failure.
      mine.forEach((p) => {
        const runs = fits.tables[i]!.blocks.find((b) => b.block === p.block)?.runs.length ?? 0;
        if (p.replaced?.length !== runs) failure ??= new Error(`${this.name}: block ${p.block} of table ${fits.tables[i]!.table} was prepared without the cells its ${runs} runs replaced`);
      });
      blocks.push(mine);
    });
    if (failure === undefined && this.#closed) failure = new FollowError("closed", `${this.name} was closed while chain block ${height} compiled`);
    if (failure !== undefined) {
      fits.tables.forEach((work, i) => blocks[i]!.forEach((p) => discardQuietly(set.engineTables[work.table]!, p)));
      if (owned !== undefined) releaseSet(owned);
      throw failure;
    }
    const timing: NameTiming = {
      name: this.name,
      placeMs,
      waitMs,
      prepareMs: now() - started,
      blocks: blocks.flatMap((list, i) =>
        list.map((p) => ({ table: fits.tables[i]!.table, block: p.block, hintsMs: p.hintsMs, packingMs: p.packingMs, compileMs: p.compileMs })),
      ),
      switched: replaces !== undefined,
      ...(build === undefined ? {} : { build }),
      ...(stop === undefined ? {} : { stopped: true }),
    };
    const prepared: Prepared = { name: this.name, height, timing, set, plan: fits, blocks, changes, replaces, on, owned, stop, done: false };
    return prepared;
  }

  /**
   * Drops a prepared chain block: nothing of it is served, and a layout built for it is released. Once served or
   * discarded, nothing more happens.
   */
  discard(prepared: PreparedName): void {
    const p = prepared as Prepared;
    if (p.done) return;
    p.done = true;
    p.plan.tables.forEach((work, i) => p.blocks[i]!.forEach((b) => discardQuietly(p.set.engineTables[work.table]!, b)));
    if (p.owned !== undefined) releaseSet(p.owned);
  }

  /**
   * Throws `stale` unless the name still serves the state `prepared` was planned on (the height, records and served
   * blocks of its tables; for a switch to the layout built in the background, that layout and the chain blocks kept
   * for it), and it was neither served nor discarded. Changes nothing.
   */
  check(prepared: PreparedName): void {
    const p = prepared as Prepared;
    const stale = (why: string): FollowError => new FollowError("stale", `${this.name}: chain block ${p.height} was prepared for tables that changed since (${why})`);
    if (p.done) throw stale("it was served or discarded already");
    if (this.#closed) throw new FollowError("closed", `${this.name} is closed`);
    if (this.#stopped !== undefined) throw new FollowError("not-following", `${this.name} stopped following at height ${this.#stopped.height}`);
    const c = this.#current;
    if (c !== p.on.current || c.height !== p.on.height || c.count !== p.on.count || c.served !== p.on.served) {
      throw stale(`planned at height ${p.on.height}, the name serves ${c.height}`);
    }
    if (p.replaces !== undefined && p.owned === undefined) {
      const pending = this.#pending;
      if (pending === undefined || pending !== p.on.pending || pending.result !== p.set || pending.kept.length !== p.on.kept) {
        throw stale("the layout it switches to, or the chain blocks kept for it, changed");
      }
    }
  }

  /**
   * Serves a prepared chain block, synchronously: every table's prepared blocks put in place, the counts, masks and
   * `changed` heights updated, and on a switch the new layout put in place of the old, which is released. Throws
   * `stale`, changing nothing, when the name no longer serves the state it was planned on ({@link FollowedName.check}).
   * Throws when a table refuses its serve; the tables served before it stay served, and the follower stops.
   */
  serve(prepared: PreparedName): void {
    this.check(prepared);
    const p = prepared as Prepared;
    p.done = true;
    if (p.stop !== undefined) {
      this.#stopAt(p.height, p.plan.count, p.stop);
      return;
    }
    const set = p.set;
    // A switch starts the new layout's record at this height; otherwise this height's record of the layout begins.
    const record = p.replaces === undefined ? set.history.begin(p.height, set.served, set.count) : undefined;
    p.plan.tables.forEach((work, i) => {
      const list = p.blocks[i]!;
      if (list.length === 0) return;
      const table = set.engineTables[work.table]!;
      const served = table.serve(list);
      set.generations[work.table] = served.generation;
      for (const old of served.previous) {
        // A new layout's blocks built before its switch were served at no height of the window.
        if (record === undefined) {
          old.release();
          continue;
        }
        record.replaced.push({
          name: this.name,
          layout: set.id,
          table: work.table,
          block: old.block,
          from: set.changed[work.table]![old.block]!,
          to: p.height - 1,
          masks: set.masks[work.table]![old.block]!,
          state: old,
          left: false,
        });
      }
      for (const b of list) {
        // The cells written into a block served before, with the values they replaced; a new block held zeros at no
        // height before.
        if (record !== undefined && b.block < record.servedBefore) {
          const runs = work.blocks.find((w) => w.block === b.block)!.runs;
          runs.forEach((run, r) => LayoutHistory.written(record, work.table, run.row, run.col, b.replaced[r]!));
        }
        set.masks[work.table]![b.block] = b.masks;
        set.changed[work.table]![b.block] = p.height;
      }
    });
    set.count = p.plan.count;
    set.served = p.plan.served;
    set.height = p.height;
    if (p.replaces !== undefined) {
      for (const heights of set.changed) heights.fill(p.height);
      set.id = this.#layouts++;
      set.history = new LayoutHistory(p.height, this.#profile.ring);
      this.#current = set;
      // No next layout is under way: the one built in the background is served, or was released for the block's own.
      this.#replacePending(undefined, set);
      this.#buildFailure = undefined;
      // The old layout answers the window's heights it served until its last one leaves (`afterWindow`).
      p.replaces.history.last = p.replaces.height;
      this.#old.push(p.replaces);
    } else if (this.#pending !== undefined && !isEmpty(p.changes)) {
      this.#pending.kept.push(p.changes);
    }
  }

  /**
   * The name stops following at `height`, holding `count` items: no allowed layout holds them. Its tables are released
   * (an answer in flight keeps one until it ends), and so is a layout being built; it is reported at the publication's
   * end.
   */
  #stopAt(height: number, count: number, error: FollowError): void {
    this.#stopped = { height, error };
    this.#replacePending(undefined);
    this.#releaseWindow();
    releaseSet(this.#current);
    this.#current = emptySet(this.#profile, height, count);
    this.#toReport.push(error);
  }

  /** Releases what the window keeps: the replaced blocks of every layout, and the old layouts. */
  #releaseWindow(): void {
    for (const set of [this.#current, ...this.#old]) {
      for (const b of set.history.replaced()) {
        if (this.#copies !== undefined) this.#copies.leave(b);
        else if (!b.left) {
          b.left = true;
          b.state.release();
        }
      }
    }
    for (const set of this.#old) releaseSet(set);
    this.#old = [];
  }

  /**
   * The background builds that failed in a row (a build, or the planning of its layout), until one is built: the
   * last failure's height and error, and the height whose publication tries again.
   */
  get lastBuildError(): BuildFailure | undefined {
    return this.#buildFailure;
  }

  /** Tells the module's handler, or `console.warn` without one; a handler that throws loses that report only. */
  #tell(error: unknown): void {
    if (this.#closed) return;
    if (this.#onBuildError === undefined) {
      console.warn(`private sync tables: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    try {
      this.#onBuildError(error);
    } catch {
      // Nothing of the follower depends on the handler.
    }
  }

  /**
   * A background build failed, or its layout could not be planned: reported (without a handler, only the first of a
   * run of failures is written), and not tried again before `retryAt`.
   */
  #buildFailed(error: unknown): void {
    const height = this.#current.height;
    const failures = (this.#buildFailure?.failures ?? 0) + 1;
    this.#buildFailure = { height, error, failures, retryAt: height + retryHeights(failures) };
    if (this.#onBuildError !== undefined || failures === 1) {
      const why = error instanceof Error ? error.message : String(error);
      this.#tell(
        this.#onBuildError !== undefined
          ? error
          : new Error(`${this.name}: a background build failed at height ${height} (tried again from ${this.#buildFailure.retryAt}; later failures in a row are not written): ${why}`, { cause: error }),
      );
    }
  }

  /** Puts `next` in place of the layout being built; the old one's tables are released unless `keep` is them. */
  #replacePending(next: Pending | undefined, keep?: TableSet): void {
    const old = this.#pending;
    if (old?.result !== undefined && old.result !== next?.result && old.result !== keep) releaseSet(old.result);
    this.#pending = next;
  }

  /**
   * After a height is published: what the publication has to report is reported; then, when `margin` records or fewer
   * are left in the step, the next step has another allocation than the tables served and no layout is under way, that
   * one starts building on the build pool from the source at that height. When the next step has no allowed layout,
   * that is reported, and the name goes on to the end of its step. Never throws.
   */
  afterPublish(): void {
    for (const error of this.#toReport.splice(0)) this.#tell(error);
    if (this.#closed || this.#stopped !== undefined || this.#pending !== undefined) return;
    const set = this.#current;
    if (this.#buildFailure !== undefined && set.height < this.#buildFailure.retryAt) return;
    const entries = entriesOf(this.layout, set.count);
    const next = (Math.floor(entries / this.chunk) + 1) * this.chunk;
    if (next - entries > this.margin) return;
    let allocation: Allocation;
    try {
      allocation = allocate(this.#probe(), next);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const kind = error instanceof FollowError ? error.kind : "no-layout";
      this.#buildFailed(new FollowError(kind, `${this.name}: its next layout cannot be planned at height ${set.height}: ${why}`, { cause: error }));
      return;
    }
    if (sameTables(allocation, set)) return;
    const height = set.height;
    const count = set.count;
    const pending: Pending = {
      allocation,
      kept: [],
      promise: buildSet(this.#probe(), allocation, height, count, "build").then(
        (result) => {
          if (this.#pending === pending && !this.#closed) {
            pending.result = result;
            this.#buildFailure = undefined;
          } else {
            releaseSet(result);
          }
        },
        (error: unknown) => {
          // A build the name no longer waits for failed for nobody.
          if (this.#pending !== pending) return;
          this.#pending = undefined;
          if (!this.#closed) this.#buildFailed(error);
        },
      ),
    };
    this.#pending = pending;
  }

  /** Waits for a layout under way, if any, to be built (or to fail). */
  async settled(): Promise<void> {
    await this.#pending?.promise;
  }

  /**
   * Releases a layout being built, if any, for a name its follower takes no more heights for (dropped): it starts no
   * other, since `afterPublish` is no longer called for it.
   */
  dropBuild(): void {
    this.#replacePending(undefined);
  }

  /** Releases every table, a layout being built and those the window keeps included. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#releaseWindow();
    releaseSet(this.#current);
    this.#replacePending(undefined);
  }
}

/** What a build needs of a name. */
interface BuildProbe {
  readonly name: string;
  readonly profile: Profile;
  readonly engine: TableEngine;
  readonly layout: NameLayout;
  readonly recordBytes: number;
  readonly chunk: number;
  readonly source: RecordSource;
  /** The most tables a layout has. */
  readonly maxTables: number;
}

/** The tables of a name that serves nothing: stopped at `height`, holding `count` items. */
function emptySet(profile: Profile, height: number, count: number): TableSet {
  return {
    id: 0,
    history: new LayoutHistory(height, profile.ring),
    tables: 0,
    rows: 0,
    capacity: 0,
    engineTables: [],
    height,
    count,
    served: 0,
    masks: [],
    changed: [],
    generations: [],
    build: { height, pool: "main", buildMs: [], fillMs: 0, wallMs: 0 },
  };
}

/** Why `name` stopped following at `height`. */
function stoppedError(name: string, height: number, cause: FollowError): FollowError {
  return new FollowError("no-layout", `${name} stopped following at height ${height}: ${cause.message}`, { cause });
}

/**
 * The allocation of a name holding `entries` records (groups for a group table), of the probe's `maxTables` tables at
 * most. Throws `no-layout` when the rule gives more, naming the counts.
 */
function allocate(probe: BuildProbe, entries: number): Allocation {
  const { profile, recordBytes, chunk, maxTables } = probe;
  const b = allocationFor(profile, recordBytes, { entries, chunk });
  if (b.tables > maxTables) {
    const what = `${entries} ${probe.layout === "groups" ? "groups" : "records"}`;
    throw new FollowError("no-layout", `no layout of ${maxTables} tables or fewer holds ${what}, a capacity of ${b.capacity} with a chunk of ${chunk}: the rule gives ${b.tables} tables`);
  }
  return { tables: b.tables, rows: b.rows, capacity: b.cols / profile.ring };
}

/** Whether a chain block changed nothing in the name. */
const isEmpty = (changes: BlockChanges): boolean => (changes.appended ?? []).length === 0 && (changes.rewritten ?? []).length === 0;

/** Builds the tables of `allocation` from the source at `height`, holding `count` items, one table after another. */
async function buildSet(probe: BuildProbe, allocation: Allocation, height: number, count: number, pool: EnginePool): Promise<TableSet> {
  const { profile, recordBytes, layout } = probe;
  const started = now();
  let fillMs = 0;
  const onBusy = (ms: number): void => {
    fillMs += ms;
  };
  const { tables, rows, capacity } = allocation;
  const g = recordGeometry(profile, recordBytes);
  const records = entriesOf(layout, count);
  const served = colsFor(profile, g, rows, recordsInTable(records, tables, 0)) / profile.ring;
  if (served > capacity) throw new RangeError(`${probe.name}: ${count} items need ${served} blocks, more than the ${capacity} allocated`);
  const built: { table: EngineTable; masks: Uint8Array[]; generation: number; buildMs: number }[] = [];
  try {
    for (let k = 0; k < tables; k++) {
      const fill = { profile, recordBytes, rows, tables, table: k, blocks: served, count, source: probe.source, height, onBusy };
      const result = await probe.engine.build({ rows, capacity, blocks: keyedParts(fill, layout), pool });
      built.push({ table: result.table, masks: [...result.blockMasks], generation: result.generation, buildMs: result.buildMs });
      if (result.blockMasks.length !== served) throw new Error(`${probe.name}: table ${k} was built with ${result.blockMasks.length} blocks served, not ${served}`);
    }
  } catch (error) {
    for (const b of built) b.table.release();
    throw error;
  }
  return {
    id: 0,
    history: new LayoutHistory(height, profile.ring),
    tables,
    rows,
    capacity,
    engineTables: built.map((b) => b.table),
    height,
    count,
    served,
    masks: built.map((b) => b.masks),
    changed: built.map(() => new Array<number>(served).fill(height)),
    generations: built.map((b) => b.generation),
    build: { height, pool, buildMs: built.map((b) => b.buildMs), fillMs, wallMs: now() - started },
  };
}

/** Releases every table of a set. */
function releaseSet(set: TableSet): void {
  for (const table of set.engineTables) table.release();
}

/** Bytes a set's tables hold. */
function setBytes(set: TableSet): number {
  let total = 0;
  for (const t of set.engineTables) {
    try {
      const info = t.info();
      total += info.cellsBytes + info.packingBytes;
    } catch {
      // A released table holds nothing.
    }
  }
  return total;
}

/** Bytes a replaced block holds in memory now. */
function bytesOf(block: ReplacedBlock): number {
  try {
    return block.left ? 0 : block.state.info().bytes;
  } catch {
    return 0;
  }
}

/** Discards a prepared block, ignoring a table already released. */
function discardQuietly(table: EngineTable, prepared: EnginePrepared): void {
  try {
    table.discard(prepared);
  } catch {
    // A released table holds nothing prepared.
  }
}
