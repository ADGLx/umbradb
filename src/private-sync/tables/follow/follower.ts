/**
 * A sync module's follower: the names of one module followed together, one height at a time, and the seams of the
 * query and masks routes (`../routes.ts`) filled from them.
 *
 * - **A start** builds every name's tables at one height (on the main pool before any route opens) and serves it.
 * - **`prepare(height, changes)`** compiles every changed block of every table of every name aside, all dispatched
 *   together, once every name has placed its changes (waiting, if a block switches it to a layout, for that layout);
 *   nothing served changes. It resolves when the last compile ends, with the height's timings. A failure
 *   serves nothing: it is told once every name's placement has ended, every block prepared is discarded, every layout
 *   built for the block released, and the follower stays at the height before, so the same chain block can be given
 *   again. **One height at a time**: a second `prepare` while one runs, or while a height prepared is neither
 *   published nor discarded, is refused (`pending`).
 * - **`publish(prepared)`** is one synchronous call that serves every table of every name. The sync module replaces
 *   its `Served` state in the same turn of the JavaScript thread: a call that read the state before that turn is
 *   answered with the tables of the height it read, one that read it after with the new ones. A height whose work
 *   takes longer than its budget is published when its work ends; nothing is skipped. Every name is checked first: a
 *   preparation that is not the one waiting, or whose names no longer serve the state it was planned on, is refused
 *   (`stale`) and discarded, nothing served, and the follower goes on.
 * - **The window** (`./window.ts`, option `window`): the heights published since the start, up to the last
 *   `window.heights` (20 by default): `oldest` to `height`. Each is answered as a table built whole at that height
 *   would answer, with that height's shape and masks; the old layout of a rebuild or a split answers the heights it
 *   served until they leave. A publication says which heights left (`left`), so the sync module drops their
 *   manifests. Without the option the window is the height served alone, and nothing is kept past a publication.
 * - **The seams.** `answer(at, requests)`: a call enters when it is made; the follower holds, orders or limits no call.
 *   When it is processed, table `at.table` of `at.name` answers if `at.height` is in the window, as the table was then
 *   (by the device that answers it, if one does and it did not change since); a height outside it, or an answer the
 *   tables changed under, is `HeightLeft`, the outcome of a height that left; a request the scheme refuses is
 *   `BadRequest`; a call made while the engine has as many answers in flight as it takes is `ServerBusy`; an answer that
 *   needs a copy made again while the engine makes as many as it does at a time is `HeightBusy`; any other failure is
 *   rethrown, a failure of the server. An answer that started finishes when its height leaves while it runs: the engine
 *   took what it needs at the call. `masks(at)`: the block's masks at that height from memory, or `HeightLeft`.
 * - **A failure while serving** (a table refusing its serve after another was served) stops the follower: every
 *   answer, masks read and preparation is then a failure of the server until the module starts it again.
 * - **A name no allowed layout holds** (more tables than `maxTables`, the most a call takes) stops following at the
 *   height its records reach that count: that is reported through `onBuildError` once and in `view(name).stopped`, its
 *   calls and masks reads are refused at every height with the table layer's `NoTable` (its routes answer them as for
 *   an absent name, 404), and the other names go on. Nothing throws after a height is served: what the publication's
 *   end finds is reported, not thrown.
 * - **`drop(name)`**: a name its sync module no longer publishes (its submodule was dropped) takes no more heights and
 *   leaves `names`; the heights of the window that published it go on answering it, and once the last of them leaves,
 *   its tables and what the window keeps of it are released.
 * - `close()` releases every table.
 */

import { BadRequest, type BlockAt, HeightBusy, HeightLeft, type MasksSource, NoTable, ServerBusy, type TableAnswerer, type TableAt } from "../routes.js";
import { MAX_CALL_TABLES } from "../call.js";
import { IPIR_SP_1, type Profile } from "../profile.js";
import { isBusy, isPastBusy, isRefused, type EnginePool, type TableEngine } from "./engine.js";
import { FollowError } from "./errors.js";
import { now } from "./fill.js";
import { FollowedName, type NameOptions, type NameTiming, type NameView, type PreparedName } from "./name.js";
import type { BlockChanges } from "./source.js";
import { Copies, type CopiesReport, DEFAULT_LOADED_HEIGHTS, DEFAULT_RECENT_COPIES, DEFAULT_WINDOW_HEIGHTS, windowOf, type WindowOptions } from "./window.js";

/** How a sync module's tables are followed. */
export interface FollowerOptions {
  readonly engine: TableEngine;
  /** The names followed, each with its source. */
  readonly names: readonly NameOptions[];
  /** `ipir-sp-1` by default. */
  readonly profile?: Profile;
  /**
   * The pool of the start's builds. `main` (the default) uses every core, for the first sync module of a process
   * before any route answers. Pass `build` for a start beside other answers (the second sync module of a process, or
   * a follower started again after it stopped), so that its full builds do not slow them.
   */
  readonly pool?: EnginePool;
  /**
   * Hears of a background build that failed (a later publication tries again, after a backoff by height), of a next
   * layout that cannot be planned, and of a name that stopped following. A handler that throws loses that report only.
   * Without one, the first failure of a run and a stop are written with `console.warn`.
   */
  readonly onBuildError?: (name: string, error: unknown) => void;
  /** The most tables a name has: `MAX_CALL_TABLES` by default, the most its query route takes. */
  readonly maxTables?: number;
  /**
   * The window of past heights answered. Without it, the follower answers the height it serves alone and keeps nothing past
   * a publication.
   */
  readonly window?: WindowOptions;
}

/** A height prepared and not published yet. */
export interface PreparedHeight {
  readonly height: number;
  /** When its preparation started (`performance.now()`). */
  readonly startedAt: number;
  /** From the preparation's start to its last compile. */
  readonly prepareMs: number;
  readonly names: readonly NameTiming[];
  /** Internal: each name's prepared block. */
  readonly prepared: readonly PreparedName[];
}

/** What a publication cost, and the window after it. */
export interface PublishedHeight {
  readonly height: number;
  /** The oldest height of the window after it. */
  readonly oldest: number;
  /** The heights that left the window at this publication, in order: their manifests are dropped. */
  readonly left: readonly number[];
  readonly prepareMs: number;
  /** The synchronous serve of every table. */
  readonly serveMs: number;
  /** From the preparation's start to the height served. */
  readonly totalMs: number;
  readonly names: readonly NameTiming[];
}

/** The bytes the tables hold, per name and table, those of layouts being built and those of old layouts kept. */
export interface FollowerMemory {
  readonly names: Readonly<
    Record<string, { readonly tables: readonly number[]; readonly building: readonly number[]; readonly kept: readonly number[] }>
  >;
  readonly total: number;
}

/** What the window keeps in memory: its heights, its copies, and what it holds per name and table. */
export interface WindowReport extends CopiesReport {
  readonly oldest: number;
  readonly latest: number;
  /** The heights it holds when full. */
  readonly heights: number;
  /** The settings in force: the latest heights whose copies are always in memory, and the others kept for each block. */
  readonly loadedHeights: number;
  readonly recentCopies: number;
  readonly names: Readonly<
    Record<
      string,
      {
        /** The heights the current layout keeps a record of: at most the window's length less one. */
        readonly heights: number;
        /** Per table of the current layout: its replaced blocks kept, their bytes in memory, the cells kept for the take-back. */
        readonly tables: readonly { readonly replaced: number; readonly loadedBytes: number; readonly cells: number }[];
        /** The old layouts kept: their last height and their bytes. */
        readonly layouts: readonly { readonly last: number; readonly bytes: number }[];
      }
    >
  >;
}

export class ModuleFollower implements TableAnswerer, MasksSource {
  readonly profile: Profile;
  readonly #names: Map<string, FollowedName>;
  #height: number;
  /** The height the follower started at: the window's first. */
  readonly #first: number;
  /** The heights the window holds when full. */
  readonly #heights: number;
  readonly #copies: Copies | undefined;
  #preparing = false;
  /** The height prepared and neither published nor discarded yet. */
  #waiting: PreparedHeight | undefined;
  #failure: unknown;
  #closed = false;
  readonly #onBuildError: ((name: string, error: unknown) => void) | undefined;
  /** The names dropped and still held: the last height each was published at, until it leaves the window. */
  readonly #dropped = new Map<string, number>();

  private constructor(
    profile: Profile,
    names: Map<string, FollowedName>,
    height: number,
    onBuildError: ((name: string, error: unknown) => void) | undefined,
    heights: number,
    copies: Copies | undefined,
  ) {
    this.profile = profile;
    this.#names = names;
    this.#height = height;
    this.#first = height;
    this.#onBuildError = onBuildError;
    this.#heights = heights;
    this.#copies = copies;
  }

  /** Builds every name's tables at `height` and serves that height. */
  static async start(options: FollowerOptions, height: number): Promise<ModuleFollower> {
    const profile = options.profile ?? IPIR_SP_1;
    if (!Number.isSafeInteger(height) || height < 0) throw new RangeError(`a height is a whole number, got ${height}`);
    const maxTables = options.maxTables ?? MAX_CALL_TABLES;
    if (!Number.isSafeInteger(maxTables) || maxTables < 1) throw new RangeError(`the most tables is a whole number of 1 or more, got ${maxTables}`);
    const window = options.window;
    const heights = window === undefined ? 1 : (window.heights ?? DEFAULT_WINDOW_HEIGHTS);
    if (!Number.isSafeInteger(heights) || heights < 1) throw new RangeError(`a window holds a whole number of 1 or more heights, got ${heights}`);
    const loadedHeights = window?.loadedHeights ?? DEFAULT_LOADED_HEIGHTS;
    if (!Number.isSafeInteger(loadedHeights) || loadedHeights < 1) throw new RangeError(`the heights kept loaded are a whole number of 1 or more, got ${loadedHeights}`);
    const recentCopies = window?.recentCopies ?? DEFAULT_RECENT_COPIES;
    if (!Number.isSafeInteger(recentCopies) || recentCopies < 0) throw new RangeError(`the recent copies kept are a whole number of 0 or more, got ${recentCopies}`);
    const seen = new Set<string>();
    for (const n of options.names) {
      if (seen.has(n.name)) throw new RangeError(`the name ${n.name} is followed twice`);
      seen.add(n.name);
      FollowedName.check(n);
    }
    const tell = (error: unknown): void => report(options.onBuildError, "the window", error);
    const copies = window === undefined || heights === 1 ? undefined : new Copies(loadedHeights, recentCopies, tell);
    const names = new Map<string, FollowedName>();
    try {
      for (const n of options.names) {
        const handler = options.onBuildError;
        const onBuildError = handler === undefined ? undefined : (error: unknown): void => handler(n.name, error);
        names.set(n.name, await FollowedName.start(profile, options.engine, n, height, options.pool ?? "main", onBuildError, maxTables, copies));
      }
    } catch (error) {
      for (const name of names.values()) name.close();
      throw error;
    }
    return new ModuleFollower(profile, names, height, options.onBuildError, heights, copies);
  }

  /** The height served: the newest of the window. */
  get height(): number {
    return this.#height;
  }

  /** The oldest height of the window: answered as the newest is. */
  get oldest(): number {
    return windowOf(this.#first, this.#height, this.#heights).oldest;
  }

  /** The names followed, in their order: a dropped name is not, even while the window still answers it. */
  get names(): readonly string[] {
    return [...this.#names.keys()].filter((name) => !this.#dropped.has(name));
  }

  /**
   * Stops following `name`, which its sync module no longer publishes: from the next height on it takes no change and
   * is not in `names`, and a layout being built for it is released. The heights of the window that published it go
   * on answering it as they did; a call or a masks read at a later height is refused with `NoTable`. Once the last
   * height that published it leaves the window, its tables and what the window keeps of it are released
   * (at the next publication with a window of one height). Refused (`pending`) while a height is being
   * prepared or waits to be published; a name not followed is a `RangeError`. Idempotent; nothing once closed.
   */
  drop(name: string): void {
    if (this.#closed) return;
    const followed = this.#name(name);
    if (this.#dropped.has(name)) return;
    if (this.#preparing || this.#waiting !== undefined) {
      throw new FollowError("pending", `${name} cannot be dropped while a height is being prepared or waits to be published`);
    }
    this.#dropped.set(name, this.#height);
    followed.dropBuild();
  }

  /**
   * What a name serves now, for the manifest of the height served; or what it served at `height`, a height of the
   * window, for that height's manifest (`RangeError` for a height the window does not hold).
   */
  view(name: string, height?: number): NameView {
    const followed = this.#name(name);
    if (height === undefined || height === this.#height) return followed.view();
    const at = height >= this.oldest && height <= this.#height ? followed.viewAt(height) : undefined;
    if (at === undefined) throw new RangeError(`${name} has no view at height ${height}: the window holds ${this.oldest} to ${this.#height}`);
    return at;
  }

  /** A followed name, for its state in tests and reports. */
  name(name: string): FollowedName {
    return this.#name(name);
  }

  #name(name: string): FollowedName {
    const found = this.#names.get(name);
    if (found === undefined) throw new RangeError(`no name ${name} is followed`);
    return found;
  }

  #usable(): void {
    if (this.#closed) throw new FollowError("closed", "the follower is closed");
    if (this.#failure !== undefined) throw new FollowError("stopped", "the follower stopped after a failure while serving a height", { cause: this.#failure });
  }

  /**
   * Prepares chain block `height`: `changes` by name (a name absent changed nothing). One height at a time, for a
   * height above the one served: refused (`pending`) while another is being prepared, or is prepared and neither
   * published nor discarded.
   */
  async prepare(height: number, changes: Readonly<Record<string, BlockChanges>> = {}): Promise<PreparedHeight> {
    this.#usable();
    if (this.#preparing) throw new FollowError("pending", `height ${height} cannot be prepared: a height is already being prepared`);
    if (this.#waiting !== undefined) {
      throw new FollowError("pending", `height ${height} cannot be prepared: height ${this.#waiting.height} is prepared and neither published nor discarded`);
    }
    if (!Number.isSafeInteger(height) || height <= this.#height) throw new RangeError(`height ${height} is not after the ${this.#height} served`);
    for (const name of Object.keys(changes)) {
      this.#name(name);
      if (this.#dropped.has(name)) throw new RangeError(`${name} was dropped: it takes no more changes`);
    }
    this.#preparing = true;
    const startedAt = now();
    // A name that stopped following, or was dropped, takes no more changes.
    const names = [...this.#names.values()].filter((n) => n.stopped === undefined && !this.#dropped.has(n.name));
    let prepared: PreparedName[];
    try {
      // Placing may wait for a build a block needs; every name's placement ends before the preparation goes on or
      // fails, so a build a placement waits for is never left behind.
      const placings = await Promise.allSettled(names.map((n) => n.place(height, changes[n.name] ?? {})));
      const placed = placings.flatMap((s, i) => (s.status === "fulfilled" ? [{ name: names[i]!, placed: s.value }] : []));
      const refused = placings.find((s) => s.status === "rejected");
      if (refused !== undefined || this.#closed) {
        for (const p of placed) p.name.drop(p.placed);
        throw refused?.reason ?? new FollowError("closed", `the follower was closed while height ${height} was prepared`);
      }
      const settled = await Promise.allSettled(placed.map((p) => p.name.compile(p.placed)));
      const failed = settled.find((s) => s.status === "rejected");
      prepared = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
      if (failed !== undefined || this.#closed) {
        for (const p of prepared) this.#name(p.name).discard(p);
        throw failed?.reason ?? new FollowError("closed", `the follower was closed while height ${height} was prepared`);
      }
    } finally {
      this.#preparing = false;
    }
    const waiting: PreparedHeight = { height, startedAt, prepareMs: now() - startedAt, names: prepared.map((p) => p.timing), prepared };
    this.#waiting = waiting;
    return waiting;
  }

  /** Drops a prepared height: nothing of it is served, and the next height may be prepared. */
  discard(prepared: PreparedHeight): void {
    for (const p of prepared.prepared) this.#names.get(p.name)?.discard(p);
    if (this.#waiting === prepared) this.#waiting = undefined;
  }

  /**
   * Serves a prepared height, synchronously: every table of every name. A background build may start after. Refused
   * (`stale`), with nothing served and the preparation discarded, when it is not the height prepared and waiting, or a
   * name no longer serves the state it was planned on.
   */
  publish(prepared: PreparedHeight): PublishedHeight {
    this.#usable();
    if (prepared.height <= this.#height) throw new RangeError(`height ${prepared.height} is not after the ${this.#height} served`);
    if (prepared !== this.#waiting) {
      throw new FollowError("stale", `height ${prepared.height} is not the height prepared and waiting: it was published or discarded already, or prepared elsewhere`);
    }
    try {
      for (const p of prepared.prepared) this.#name(p.name).check(p);
    } catch (error) {
      this.discard(prepared);
      throw error;
    }
    this.#waiting = undefined;
    const started = now();
    try {
      for (const p of prepared.prepared) this.#name(p.name).serve(p);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
    const before = this.oldest;
    this.#height = prepared.height;
    const serveMs = now() - started;
    const oldest = this.oldest;
    // The height is served: what follows is reported, never thrown.
    for (const name of this.#names.values()) {
      try {
        name.afterWindow(oldest, prepared.height);
        const last = this.#dropped.get(name.name);
        if (last === undefined) name.afterPublish();
        else if (last < oldest) {
          // The last height that published it left: nothing answers it any more.
          this.#dropped.delete(name.name);
          this.#names.delete(name.name);
          name.close();
        }
      } catch (error) {
        if (this.#onBuildError === undefined) {
          console.warn(`private sync tables: ${name.name}: after height ${prepared.height} was published: ${error instanceof Error ? error.message : String(error)}`);
        } else {
          try {
            this.#onBuildError(name.name, error);
          } catch {
            // A handler that throws loses that report only.
          }
        }
      }
    }
    this.#copies?.published(prepared.height);
    const left = Array.from({ length: Math.max(0, oldest - before) }, (_, i) => before + i);
    return { height: prepared.height, oldest, left, prepareMs: prepared.prepareMs, serveMs, totalMs: now() - prepared.startedAt, names: prepared.names };
  }

  /** `NoTable` for a dropped name asked at a height after the last that published it. */
  #publishedAt(at: TableAt): void {
    const last = this.#dropped.get(at.name);
    if (last !== undefined && at.height > last) throw new NoTable(`${at.name} was dropped after height ${last}`);
  }

  /** `HeightLeft` unless `height` is in the window now. */
  #inWindow(height: number): void {
    const oldest = this.oldest;
    if (height < oldest || height > this.#height) throw new HeightLeft(`height ${height} is not in the window, ${oldest} to ${this.#height}`);
  }

  /**
   * `TableAnswerer`: R requests to table `at.table` of `at.name`, answered as the table was at `at.height` when that
   * height is in the window as the call is processed; otherwise `HeightLeft`.
   */
  async answer(at: TableAt, requests: Uint8Array): Promise<Uint8Array> {
    this.#usable();
    this.#inWindow(at.height);
    const name = this.#names.get(at.name);
    if (name?.stopped !== undefined) throw notFollowing(name);
    this.#publishedAt(at);
    if (name === undefined) throw new Error(`${at.name} has no table ${at.table} followed`);
    try {
      return await name.answerAt(at.table, at.height, requests);
    } catch (error) {
      if (isRefused(error)) throw new BadRequest("the scheme refused a request of the call", { cause: error });
      if (isPastBusy(error)) throw new HeightBusy(`${at.name} table ${at.table}: the engine makes as many copies of earlier heights as it does at a time`, { cause: error });
      if (isBusy(error)) {
        throw new ServerBusy(`${at.name} table ${at.table}: the engine has as many answers in flight as it takes`, { cause: error });
      }
      throw error;
    }
  }

  /** `MasksSource`: a block's masks at `at.height`, a height of the window, from memory. */
  async masks(at: BlockAt): Promise<Uint8Array> {
    this.#usable();
    this.#inWindow(at.height);
    const name = this.#names.get(at.name);
    if (name?.stopped !== undefined) throw notFollowing(name);
    this.#publishedAt(at);
    const masks = name?.masksAt(at.table, at.block, at.height);
    if (masks === undefined) throw new Error(`${at.name} serves no block ${at.block} of table ${at.table} at height ${at.height}`);
    return masks;
  }

  /** What the window keeps now: its heights, its copies in memory, and per name what it holds. */
  window(): WindowReport {
    const copies = this.#copies?.report() ?? { copies: 0, copyBytes: 0, copiesMade: 0, copiesMadeMs: 0, copiesRefused: 0 };
    const names: Record<string, ReturnType<FollowedName["windowReport"]>> = {};
    for (const [name, followed] of this.#names) names[name] = followed.windowReport();
    return {
      oldest: this.oldest,
      latest: this.#height,
      heights: this.#heights,
      loadedHeights: this.#copies?.loadedHeights ?? 0,
      recentCopies: this.#copies?.recentCopies ?? 0,
      ...copies,
      names,
    };
  }

  /** The bytes the tables hold now, per name and table, and those of a layout built in the background; none once closed. */
  memory(): FollowerMemory {
    const names: Record<string, { tables: readonly number[]; building: readonly number[]; kept: readonly number[] }> = {};
    let total = 0;
    for (const [name, followed] of this.#names) {
      const m = this.#closed ? { tables: [], building: [], kept: [] } : followed.memory();
      names[name] = m;
      for (const bytes of [...m.tables, ...m.building, ...m.kept]) total += bytes;
    }
    return { names, total };
  }

  /** Waits for every background build under way to be built or to fail. */
  async settled(): Promise<void> {
    await Promise.all([...this.#names.values()].map((n) => n.settled()));
  }

  /** Releases every table, those of a height prepared and not published and those the window keeps included. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#waiting !== undefined) this.discard(this.#waiting);
    for (const name of this.#names.values()) name.close();
  }
}

/** Tells `onBuildError`, or `console.warn` without one; a handler that throws loses that report only. */
function report(onBuildError: ((name: string, error: unknown) => void) | undefined, name: string, error: unknown): void {
  if (onBuildError === undefined) {
    console.warn(`private sync tables: ${name}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  try {
    onBuildError(name, error);
  } catch {
    // A handler that throws loses that report only.
  }
}

/**
 * The refusal of a call or a masks read to a name that stopped following, at any height: the heights before its stop
 * list its table in their manifests, and the routes answer it as a name they do not list.
 */
function notFollowing(name: FollowedName): NoTable {
  return new NoTable(`${name.name} stopped following at height ${name.stopped!.height}`, { cause: name.stopped!.error });
}
