/**
 * What both sync modules do alike (`mod-shielded`, `mod-dust`): start their submodules and tables, publish a generation
 * at every height, and hold the state their routes answer from. A sync module ties it to the core: it makes one
 * {@link SyncModuleCore} at `on-start-db`, tells it the chain's head and each committed height from its callbacks, mounts
 * its routes, and emits its messages from `on-db-write`. It imports nothing of UmbraDB: the core's types are matched by
 * shape.
 *
 * - **Behind the callbacks.** {@link SyncModuleCore.tell} only records the committed height and returns. The work runs
 *   behind it, one height at a time: every height from the last published one to the last told, in order; a height
 *   told again, or below the last published, does nothing. So the module works the same whether the engine commits one
 *   block at a time or several, and whether a height's after-commit callback comes before the next height's work.
 * - **The start**, once a committed height is within `startWithin` heights of the last head told (none before a head
 *   is told), at that height c. In a read of the module's own: where the files of c begin (`ChainFacts.filesFrom`: the
 *   genesis, or the first block of the ledger era for `mod-dust`; or why nothing is served at c, and the module waits
 *   for a later height, writing nothing); the folder of those files (`folderOf`) checked against the chain
 *   (`./record.ts`; what the module owns emptied for another chain, the start refused for a folder that is not its
 *   own); every registered submodule's start from that first block (one that fails is absent, its reason logged); the
 *   date map brought to c. Then, the read ended (the sources open reads of their own), every present name's tables
 *   built from its source at c, and the first manifest published: a window of one height. Until then every route
 *   answers `503 not-ready`.
 * - **A new first block** (a new ledger era): a height whose files would begin at another block than those served, or
 *   at which nothing is served, is not published; the module stops what it serves and starts again at the committed
 *   height, as at a restart, in the folder of the new first block: every registered submodule is started, one dropped
 *   at a block of the earlier files too, and the messages of heights below the new first block not yet emitted are
 *   dropped. Its manifests then name the new era, and a height below it is `410 era-changed`.
 * - **A height h**. In a read of the module's own: block h's hash and time and `globalTtl`; every running submodule's
 *   `block` in registration order (one that throws, or gives what it does not own, is dropped with the names that
 *   depend on it, and h is published without them; the tables keep those names for the window's heights that published
 *   them, then release them); the date map's step. Then the tables' preparation of h, and in one synchronous turn, the
 *   tables serve h and a new frozen state replaces the old one: the window's manifests with their bytes, each present
 *   file's snapshot at h with its `etag` (`../files/etag.ts`, from the manifest's genesis, era and module), which the
 *   manifest names and the file route sends. A request that took the state before the turn is answered from it whole,
 *   one that took it after from the new one: a file the new state no longer serves (its submodule dropped, or the
 *   module stopping) is closed once the reads that took the old state have ended. The manifest of a height that left
 *   the window is dropped; a manifest's bytes are fixed at its publication. Then h's message is queued for the
 *   `generations` topic and the module's record written.
 *   The message goes out in the frame of a later block, whose `on-db-write` takes it ({@link SyncModuleCore.messagesFor}),
 *   and leaves the queue once that frame has committed: a block write that rolls back loses no message.
 * - **The window.** The tables answer every height published since the start, up to the last `windowHeights` (20 by
 *   default): the follower keeps in memory what they need (`../follow/window.ts`). Its
 *   oldest height is each manifest's `oldestHeight`; the manifests of its heights are served, each with the bytes it was
 *   published with; a call or a masks read at one of them is answered as the tables were then; each file is served as
 *   of one of them while it still holds that height's bytes ({@link PublishedState.fileAt}: always for an append-only
 *   file). A height that left, or one from before the start, is `410 height-gone`.
 * - **A failure that is not one submodule's** (the tables, the date map, the manifest's writer) publishes nothing for
 *   the height; it is reported, and the height is tried again at the next committed height told. Files a submodule
 *   wrote for it are not written twice (`./builder.ts`). Tables that stopped after a failure while serving are closed,
 *   and the module starts again: its routes answer `503 not-ready` until then.
 * - **Reported**: per name present or absent with the reason, per submodule running or not, the module's state, the
 *   last height published and when, the last failure and the last height's timings, as a plain object
 *   ({@link SyncModuleCore.report}), logged at each change.
 */

import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { MAX_CALL_TABLES } from "../call.js";
import { namedTable } from "../capacity.js";
import { type FileEtagContext, fileEtag, type FileSnapshot, type FileState, type PublicFile, WINDOW_HEIGHTS } from "../files/index.js";
import { type BlockChanges, DEFAULT_LOADED_HEIGHTS, DEFAULT_RECENT_COPIES, type EnginePool, isFollowError, ModuleFollower, type NameOptions, type PublishedHeight, type TableEngine } from "../follow/index.js";
import { describeName, type DustParameters, type Manifest, MANIFEST_FORMAT, type NameEntry, type SyncModule, tableOfName, writeManifest } from "../manifest.js";
import { IPIR_SP_1, type Profile } from "../profile.js";
import { type ServedState, servedState } from "../refusals.js";
import { type BlockAt, HeightLeft, type MasksSource, type Served, type TableAnswerer, type TableAt } from "../routes.js";
import type { BuilderBlockResult, BuilderStarted, NameFields, ReadSource, RowRead } from "./builder.js";
import { ModuleDateMap } from "./date-map.js";
import { DATE_MAP_COLUMNS, DATE_MAP_NAME, type NamePresence, namePresence, nameOfFile, secondFilesOf } from "./names.js";
import { checkFolder, emptyOwned, ownedEntries, writeModuleRecord } from "./record.js";
import { MODULE_OWN_NAMES, type SubmoduleRegistration, type SubmoduleRegistry } from "./registry.js";
import { type GenerationsMessage, generationsMessage } from "./topic.js";
import { FOLLOWER_WINDOW, type TablesWindow } from "./window.js";

/** How far behind the chain's head a sync module starts, when its options give no distance: a first value. */
export const DEFAULT_START_WITHIN = 100;

/** A block's facts, from the stored blocks. */
export interface BlockFacts {
  /** 64 lower-case hex digits. */
  readonly hash: string;
  /** Whole seconds since 1970-01-01 UTC, rounded down. */
  readonly time: number;
}

/** Where the files served at a height begin, or why nothing is served at that height. */
export type FilesFrom =
  /** The files begin at block `first`, at or below the height: the genesis (0), or the first block of a ledger era. */
  | { readonly first: number }
  /** Nothing is served at the height (a ledger before the module's data, its first block not stored): the module waits. */
  | { readonly none: string };

/** What the sync module reads of the chain, through the read of its step. */
export interface ChainFacts {
  block(height: number, read: RowRead): Promise<BlockFacts>;
  /** `global_ttl` in force at `height`, in seconds. */
  globalTtl(height: number, read: RowRead): Promise<number>;
  /**
   * Where the files served at `height` begin: block 0 when not given. `mod-dust` gives the first block of the ledger era
   * `height` is in (its manifests' `eraFirstHeight`), or why it serves nothing at `height`. Asked at a start and at every
   * height: one whose answer is not the start's starts the module again.
   */
  filesFrom?(height: number, read: RowRead): Promise<FilesFrom>;
  /** `mod-dust` only: the Dust parameters in force at `height`. */
  dust?(height: number, read: RowRead): Promise<DustParameters>;
}

/** How a sync module's core is made. */
export interface SyncModuleOptions {
  readonly module: SyncModule;
  /** The chain's genesis hash, 64 lower-case hex digits. */
  readonly genesis: string;
  /**
   * The module's folder, its own: its record, its date map and a folder per submodule. A
   * start removes only those, and refuses a folder that holds another module's record, or no record and anything else.
   * With `folderOf`, the folder that holds the folders it gives, each of them checked so.
   */
  readonly folder: string;
  /**
   * The folder of the files that begin at block `first`, called at each start: `folder` itself when not given.
   * `mod-dust` gives a folder per ledger era, so a new era opens new files and empties none. What it gives in `folder`
   * is the module's: it removes nothing else there, and throws before it removes anything when `folder` holds anything
   * else, which refuses the start.
   */
  readonly folderOf?: (first: number) => Promise<string>;
  readonly engine: TableEngine;
  readonly registry: SubmoduleRegistry;
  /** Reads opened behind the callbacks: the core's `db` item. */
  readonly reads: ReadSource;
  readonly chain: ChainFacts;
  /** The routes' prefix, `/<area>`: the refusals' bodies name the manifest's route with it. */
  readonly prefix: string;
  /** How many heights behind the last head told the module starts: {@link DEFAULT_START_WITHIN} by default. */
  readonly startWithin?: number;
  /**
   * Per name, the chunk its tables are allocated by, a part of their shape (`../capacity.ts`): the named table's
   * default otherwise. Two instances serve the same shapes when their chunks are equal.
   */
  readonly chunks?: Readonly<Record<string, number>>;
  /** Per name, how early its next tables are built, and nothing of what is served: the follower's default otherwise. */
  readonly margins?: Readonly<Record<string, number>>;
  /**
   * How many published heights the module serves: the follower's window, the manifests kept, and the states each
   * public file keeps. `WINDOW_HEIGHTS` (20) by default.
   */
  readonly windowHeights?: number;
  /** The latest heights whose copies are always in memory. `DEFAULT_LOADED_HEIGHTS` (3) by default. */
  readonly loadedHeights?: number;
  /** The most recently used copies of older heights kept in memory for each block of each table. `DEFAULT_RECENT_COPIES` (3) by default. */
  readonly recentCopies?: number;
  /** `ipir-sp-1` by default. */
  readonly profile?: Profile;
  /** The heights the manifests name after a publication: the follower's window, {@link FOLLOWER_WINDOW}, by default. */
  readonly window?: TablesWindow;
  /** The pool of the start's builds: `main` by default. */
  readonly pool?: EnginePool;
  /** The most tables a name has: `MAX_CALL_TABLES` by default, the most the query route takes. */
  readonly maxTables?: number;
  /** Where the module's lines go: `console.warn` by default. */
  readonly log?: (line: string) => void;
}

/** The top fields a height's manifest takes from the chain beside its block's. */
interface TopFields {
  readonly globalTtl: number;
  readonly dust?: { readonly eraFirstHeight: number; readonly parameters: DustParameters };
}

/** A manifest as published: its value, its canonical bytes and their SHA-256. */
export interface PublishedManifest {
  readonly manifest: Manifest;
  readonly bytes: Uint8Array;
  /** SHA-256 of `bytes`, lower-case hex: the manifest route's `ETag`. */
  readonly etag: string;
}

/** A file as the module serves it: a snapshot of the published height, with the file's `etag`. */
export interface ServedFile extends FileSnapshot {
  /** The file's `etag` ({@link fileEtag}): the manifest's for a name's own file, and the file route's `ETag`. */
  readonly etag: string;
}

/**
 * The context of the `etag` of the file `name` of a manifest: the manifest's genesis, its `eraFirstHeight` (0 when it
 * has none) and its module.
 */
export function manifestEtagContext(manifest: Pick<Manifest, "module" | "genesis" | "eraFirstHeight">, name: string): FileEtagContext {
  return { genesis: manifest.genesis, era: manifest.eraFirstHeight ?? 0, module: manifest.module, name };
}

/** What the module serves at one moment, frozen: a handler takes it once. */
export interface PublishedState {
  /** For the query and masks routes, and every height's refusals. */
  readonly served: ServedState;
  /** The newest manifest; absent before the first publication. */
  readonly latest: PublishedManifest | undefined;
  /** A manifest of the window. */
  manifestAt(height: number): PublishedManifest | undefined;
  /** A present name's file at the newest height, or a file that comes with one (`spends-chunks`). */
  file(name: string): ServedFile | undefined;
  /**
   * A file as it was published at `height`, a height of the window: a name of that height's manifest, or a file that
   * comes with one, with that height's size, bytes and `etag`. `changed` for a file rewritten since (`spends`,
   * `generation-paths`), whose bytes of that height are not kept; undefined for a name that height's manifest does not
   * hold, or one the module no longer serves.
   */
  fileAt(name: string, height: number): FileAt | undefined;
}

/** A file as of a height of the window, or that its bytes of that height are not kept. */
export type FileAt = { readonly file: ServedFile } | { readonly changed: true };

/** What one height cost, in milliseconds: plain numbers, for the measurement to report. */
export interface HeightTimings {
  readonly height: number;
  /** Per running submodule, its `block`. */
  readonly submodules: Readonly<Record<string, number>>;
  readonly dateMapMs: number;
  /** The tables' preparation. */
  readonly prepareMs: number;
  /** The synchronous turn: the tables served and the state replaced. */
  readonly serveMs: number;
  /** From the read opened to the state replaced. */
  readonly totalMs: number;
}

/** The module's state, as reported. */
export type SyncModulePhase = "waiting" | "starting" | "serving" | "closed";

/** What the module reports (see the module comment). */
export interface SyncModuleReport {
  readonly module: SyncModule;
  readonly state: SyncModulePhase;
  /** Why nothing is served yet, while waiting at a height where nothing is (`ChainFacts.filesFrom`). */
  readonly waiting?: string;
  /** The first block of the files served (the ledger era's for `mod-dust`), from a start on. */
  readonly from?: number;
  /** The last finalized head told. */
  readonly head?: number;
  /** The last committed height told. */
  readonly committed?: number;
  /** The last height published, when (ISO 8601), and the window's oldest height. */
  readonly published?: { readonly height: number; readonly at: string; readonly oldest: number };
  readonly submodules: Readonly<Record<string, { readonly running: boolean; readonly reason?: string }>>;
  readonly names: readonly NamePresence[];
  readonly lastFailure?: { readonly height: number; readonly message: string; readonly at: string };
  readonly timings?: HeightTimings;
}

/** A running submodule: its registration and what its start gave. */
interface Running {
  readonly registration: SubmoduleRegistration;
  readonly started: BuilderStarted;
}

const now = (): number => performance.now();
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const HEX = /^[0-9a-f]{64}$/;

/** A manifest's `blockTime`: whole seconds, `YYYY-MM-DDTHH:MM:SSZ`. */
export function blockTimeText(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** The state before the first publication: every route answers `503 not-ready`. */
function emptyState(module: SyncModule, genesis: string, prefix: string): PublishedState {
  const served = servedState({ module, genesis, prefix, manifests: [] });
  return Object.freeze({ served, latest: undefined, manifestAt: () => undefined, file: () => undefined, fileAt: () => undefined });
}

/** The core of a sync module (see the module comment). */
export class SyncModuleCore {
  readonly module: SyncModule;
  readonly genesis: string;
  readonly folder: string;
  readonly profile: Profile;
  readonly prefix: string;
  /** 20's seam: the state a query or masks handler takes once. */
  readonly served: Served;
  /** 20's seam: answers from the tables serving now. */
  readonly answerer: TableAnswerer;
  /** 20's seam: masks from the tables serving now. */
  readonly masks: MasksSource;
  readonly #options: SyncModuleOptions;
  readonly #startWithin: number;
  readonly #windowHeights: number;
  readonly #loadedHeights: number;
  readonly #recentCopies: number;
  readonly #maxTables: number;
  readonly #window: TablesWindow;
  readonly #log: (line: string) => void;

  #phase: SyncModulePhase = "waiting";
  #head: number | undefined;
  #target: number | undefined;
  #worker: Promise<void> | undefined;
  /** The height being started or published. */
  #attempt: number | undefined;
  /** Set by a failure of the tables while serving, or a new first block: what is served is closed and the module starts again. */
  #restart = false;
  /** The first block of the files served, and their folder, from a start on. */
  #from: number | undefined;
  #folder: string;
  /** The last height where nothing is served (`ChainFacts.filesFrom`), and why: no start is tried up to it again. */
  #waitingAt: number | undefined;
  #waiting: string | undefined;

  readonly #running = new Map<string, Running>();
  /** Why a registered submodule is not running. */
  readonly #notRunning = new Map<string, string>();
  /** Dropped at a block: not started again before the process restarts, or a start from another first block. */
  readonly #dropped = new Set<string>();
  /** The first block of the files of the last start: a start from another one tries every submodule again. */
  #startedFrom: number | undefined;
  /** Builders to close once no state serves their files. */
  #toClose: SubmoduleRegistration[] = [];
  /** The reads under way of the state served now's files. */
  #reads = new StateReads();
  /** Those of the states it replaced, while one of their reads may be under way. */
  #earlierReads: StateReads[] = [];
  #follower: ModuleFollower | undefined;
  #dateMap: ModuleDateMap | undefined;
  /** The fields each name's submodule gave last. */
  readonly #fields = new Map<string, NameFields>();

  #first: number | undefined;
  #manifests: PublishedManifest[] = [];
  #state: PublishedState;
  #publishedAt: string | undefined;
  /** The messages queued, in order, each with the last frame that carried it, until a frame that carried it commits. */
  #messages: { readonly message: GenerationsMessage; frame?: number }[] = [];
  #lastFailure: SyncModuleReport["lastFailure"];
  #timings: HeightTimings | undefined;
  #lastLine: string | undefined;

  constructor(options: SyncModuleOptions) {
    if (!HEX.test(options.genesis)) throw new RangeError("a sync module's genesis is 64 lower-case hex digits");
    if (options.registry.module !== options.module) throw new RangeError(`a registry of ${options.registry.module} given to ${options.module}`);
    this.module = options.module;
    this.genesis = options.genesis;
    this.folder = options.folder;
    this.profile = options.profile ?? IPIR_SP_1;
    this.prefix = options.prefix;
    this.#options = options;
    this.#folder = options.folder;
    this.#startWithin = whole(options.startWithin ?? DEFAULT_START_WITHIN, "the distance from the head a module starts within", 0);
    this.#windowHeights = whole(options.windowHeights ?? WINDOW_HEIGHTS, "a window's length", 1);
    this.#loadedHeights = whole(options.loadedHeights ?? DEFAULT_LOADED_HEIGHTS, "the heights kept loaded", 1);
    this.#recentCopies = whole(options.recentCopies ?? DEFAULT_RECENT_COPIES, "the recent copies kept", 0);
    this.#window = options.window ?? FOLLOWER_WINDOW;
    this.#maxTables = whole(options.maxTables ?? MAX_CALL_TABLES, "the most tables a name has", 1);
    this.#log = options.log ?? ((line) => console.warn(line));
    this.#state = emptyState(this.module, this.genesis, this.prefix);
    this.served = Object.freeze({ current: () => this.#state.served });
    this.answerer = Object.freeze({ answer: (at: TableAt, requests: Uint8Array) => this.#tables().answer(at, requests) });
    this.masks = Object.freeze({ masks: (at: BlockAt) => this.#tables().masks(at) });
  }

  /** The state the routes answer from now: take it once per request. */
  published(): PublishedState {
    return this.#state;
  }

  /** The folder of the files served now (the ledger era's for `mod-dust`): `folder` before a start. */
  get filesFolder(): string {
    return this.#folder;
  }

  /** The follower serving now, for reports and tests; undefined before a start. */
  get follower(): ModuleFollower | undefined {
    return this.#follower;
  }

  #tables(): ModuleFollower {
    const follower = this.#follower;
    if (follower === undefined) throw new HeightLeft(`${this.module} serves no table yet`);
    return follower;
  }

  /** The last finalized head (from `on-finalized`), with the committed height its read sees, if any. */
  head(height: number, committed?: number): void {
    whole(height, "a head's height");
    this.#head = Math.max(this.#head ?? 0, height);
    if (committed === undefined) this.#kick();
    else this.tell(committed);
  }

  /**
   * A committed height (from `on-after-db-write`, or `on-finalized`'s read): returns at once; the work runs behind. The
   * frames up to it committed, so the messages they carried leave the queue.
   */
  tell(height: number): void {
    whole(height, "a committed height");
    this.#messages = this.#messages.filter((queued) => queued.frame === undefined || queued.frame > height);
    if (this.#phase === "closed") return;
    if (this.#target === undefined || height > this.#target) this.#target = height;
    this.#kick();
  }

  /**
   * The messages for the frame of block `height`, which the indexer is writing (`on-db-write` emits them), in order:
   * every message queued but those a frame below `height` carried, whose block may still commit. A message leaves the
   * queue only once a frame that carried it commits ({@link tell}): a write that rolls back loses none, and the write
   * made again carries them again.
   */
  messagesFor(height: number): GenerationsMessage[] {
    whole(height, "a block's height");
    const messages: GenerationsMessage[] = [];
    for (const queued of this.#messages) {
      if (queued.frame !== undefined && queued.frame < height) continue;
      queued.frame = height;
      messages.push(queued.message);
    }
    return messages;
  }

  /** Resolves once the work behind the callbacks has nothing more to do now (or stopped on a failure). */
  async idle(): Promise<void> {
    while (this.#worker !== undefined) await this.#worker;
  }

  /** What the module reports (see the module comment). */
  report(): SyncModuleReport {
    const submodules: Record<string, { running: boolean; reason?: string }> = {};
    for (const r of this.#options.registry.registrations) {
      const reason = this.#notRunning.get(r.id);
      submodules[r.id] = this.#running.has(r.id) ? { running: true } : { running: false, reason: reason ?? "not started yet" };
    }
    const latest = this.#state.latest?.manifest;
    return Object.freeze({
      module: this.module,
      state: this.#phase,
      ...(this.#waiting === undefined ? {} : { waiting: this.#waiting }),
      ...(this.#from === undefined ? {} : { from: this.#from }),
      ...(this.#head === undefined ? {} : { head: this.#head }),
      ...(this.#target === undefined ? {} : { committed: this.#target }),
      ...(latest === undefined ? {} : { published: { height: latest.height, at: this.#publishedAt!, oldest: latest.oldestHeight } }),
      submodules,
      names: this.#presence(),
      ...(this.#lastFailure === undefined ? {} : { lastFailure: this.#lastFailure }),
      ...(this.#timings === undefined ? {} : { timings: this.#timings }),
    });
  }

  /**
   * Stops the work, closes the tables, the date map and every submodule. Routes answer `503 not-ready` after.
   */
  async close(): Promise<void> {
    if (this.#phase === "closed") return;
    this.#phase = "closed";
    await this.idle();
    await this.#stopAll();
    this.#logChange();
  }

  // ── the work behind the callbacks ──────────────────────────────────────────────────────────────────────────────

  #kick(): void {
    if (this.#phase === "closed" || this.#worker !== undefined) return;
    let failed = false;
    this.#worker = this.#work()
      .catch((error: unknown) => {
        failed = true;
        this.#failed(error);
      })
      .finally(() => {
        this.#worker = undefined;
        // A height told while the work was ending: work on, unless it stopped on a failure (the next height told
        // tries again).
        if (!failed && this.#due()) this.#kick();
      });
  }

  /** Whether `close()` was asked: read through a call, since a close may come during any await. */
  #isClosed(): boolean {
    return this.#phase === "closed";
  }

  /** Whether there is work to do now. */
  #due(): boolean {
    if (this.#phase === "closed" || this.#target === undefined) return false;
    if (this.#restart) return true;
    if (this.#phase === "waiting") return this.#mayStart(this.#target) && !this.#waitsAt(this.#target);
    const latest = this.#state.latest?.manifest.height;
    return latest !== undefined && this.#target > latest;
  }

  #mayStart(height: number): boolean {
    return this.#head !== undefined && height + this.#startWithin >= this.#head;
  }

  /** Whether nothing was found to serve at `height` or above it: a start is tried again at a later height only. */
  #waitsAt(height: number): boolean {
    return this.#waitingAt !== undefined && height <= this.#waitingAt;
  }

  async #work(): Promise<void> {
    // The callback that told the height ends first: a read opened inside its own (on PGlite) would be refused.
    await new Promise((resolve) => setImmediate(resolve));
    for (;;) {
      if (this.#phase === "closed" || this.#target === undefined) return;
      if (this.#restart) {
        this.#restart = false;
        await this.#stopAll();
        if (this.#isClosed()) return;
        this.#phase = "waiting";
        this.#waitingAt = undefined;
        this.#logChange();
      }
      const target = this.#target;
      if (this.#phase === "waiting") {
        if (!this.#mayStart(target) || this.#waitsAt(target)) return;
        if (!(await this.#start(target))) return;
        continue;
      }
      const next = this.#state.latest!.manifest.height + 1;
      if (next > target) return;
      await this.#publish(next);
    }
  }

  #failed(error: unknown): void {
    const height = this.#attempt ?? -1;
    this.#lastFailure = Object.freeze({ height, message: messageOf(error), at: new Date().toISOString() });
    // Tables that stopped after a failure while serving answer nothing more: the module starts again.
    if (isFollowError(error, "stopped") || isFollowError(error, "closed")) this.#restart = true;
    this.#log(`${this.module}: height ${height} not published: ${messageOf(error)}`);
    this.#logChange();
  }

  // ── the start ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** Starts at `height`; false when nothing is served there (the module waits for a later height). */
  async #start(height: number): Promise<boolean> {
    const options = this.#options;
    this.#attempt = height;
    const started = now();
    // What the start's parts took, for the line logged at its end.
    const submoduleMs = new Map<string, number>();
    let dateMapMs: number | undefined;
    let tablesMs = 0;
    try {
      // In the module's read: where the files begin, the folder, the submodules' starts, the date map and the chain's
      // facts. The tables are built after it ends: their sources open reads of their own.
      const begun = await options.reads.read(async (read) => {
        const from = await this.#filesFrom(height, read);
        if ("none" in from) return from;
        // A close asked meanwhile stays: the start goes on, and the close stops what it started.
        if (!this.#isClosed()) this.#phase = "starting";
        this.#waiting = undefined;
        this.#waitingAt = undefined;
        options.registry.close();
        // Files from another first block (a new ledger era) start every submodule, as a restart of the process does:
        // one dropped at a block of the earlier files too.
        if (from.first !== this.#startedFrom) {
          for (const id of this.#dropped) this.#notRunning.delete(id);
          this.#dropped.clear();
        }
        this.#startedFrom = from.first;
        // An earlier era's messages not yet emitted never are: no message of a height below the files' first block
        // comes after the manifest that names it.
        this.#messages = this.#messages.filter((queued) => queued.message.height >= from.first);
        this.#from = from.first;
        this.#folder = options.folderOf === undefined ? this.folder : await options.folderOf(from.first);
        this.#logChange();
        const folder = this.#folder;
        const owned = ownedEntries(MODULE_OWN_NAMES, options.registry.registrations.map((r) => r.id));
        const found = await checkFolder(folder, this.module, this.genesis, from.first, height, async (h) => (await options.chain.block(h, read)).hash, owned);
        if (found.kind === "refuse") throw new Error(`${this.module} does not start on the folder ${folder}, which is not its own: ${found.why}`);
        if (found.kind === "empty") {
          this.#log(`${this.module}: the folder ${folder} is emptied of what ${this.module} owns: ${found.why}`);
          await emptyOwned(folder, owned);
        }
        await mkdir(folder, { recursive: true });
        for (const registration of options.registry.registrations) {
          if (this.#dropped.has(registration.id)) continue;
          const t = now();
          await this.#startSubmodule(registration, height, read);
          submoduleMs.set(registration.id, now() - t);
        }
        if (isPresent(this.#presence(), DATE_MAP_NAME)) {
          const t = now();
          this.#dateMap = await ModuleDateMap.open(join(folder, DATE_MAP_NAME), { windowHeights: this.#windowHeights }, from.first);
          await this.#dateMap.catchUp(height, this.#dateMapSources(), read);
          dateMapMs = now() - t;
        }
        return { facts: await options.chain.block(height, read), extra: await this.#topFields(height, read) };
      });
      if ("none" in begun) {
        // Nothing written, no builder called: the routes answer `503 not-ready`, and a later height is tried.
        this.#waitingAt = height;
        this.#waiting = begun.none;
        this.#logChange();
        return false;
      }
      const { facts, extra } = begun;
      const names = this.#presence()
        .filter((p) => p.table)
        .map((p) => this.#nameOptions(p.name));
      const t = now();
      this.#follower = await ModuleFollower.start(
        {
          engine: options.engine,
          names,
          profile: this.profile,
          pool: options.pool ?? "main",
          maxTables: this.#maxTables,
          onBuildError: (name, error) => this.#log(`${this.module}: the tables of ${name}: ${messageOf(error)}`),
          window: { heights: this.#windowHeights, loadedHeights: this.#loadedHeights, recentCopies: this.#recentCopies },
        },
        height,
      );
      tablesMs = now() - t;
      this.#checkCounts(this.#presence(), height, {});
      this.#first = height;
      this.#install(height, facts, extra, this.#presence(), []);
      this.#publishedAt = new Date().toISOString();
      await this.#writeRecord(height, facts.hash);
    } catch (error) {
      await this.#stopAll();
      if (!this.#isClosed()) this.#phase = "waiting";
      throw error;
    }
    // A close asked during the start waits for it, then stops what it started.
    if (!this.#isClosed()) {
      this.#phase = "serving";
      // Once a start, before the state line that ends it: each running submodule's start, the date map brought to the
      // height, the tables built.
      const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
      const parts = [...submoduleMs].filter(([id]) => this.#running.has(id)).map(([id, ms]) => `${id} ${seconds(ms)}`);
      this.#log(
        `${this.module}: its start at ${height} took ${seconds(now() - started)}: ${parts.length === 0 ? "no submodule" : parts.join(", ")}` +
          `${dateMapMs === undefined ? "" : `; the date map ${seconds(dateMapMs)}`}; the tables ${seconds(tablesMs)}`,
      );
    }
    this.#logChange();
    return true;
  }

  /** Where the files of `height` begin: block 0 when the chain's facts do not say. */
  async #filesFrom(height: number, read: RowRead): Promise<FilesFrom> {
    const filesFrom = this.#options.chain.filesFrom;
    if (filesFrom === undefined) return { first: 0 };
    const from = await filesFrom(height, read);
    if ("none" in from) {
      if (typeof from.none !== "string" || from.none === "") throw new TypeError(`${this.module}: why nothing is served at ${height} is not said`);
      return from;
    }
    if (!Number.isSafeInteger(from.first) || from.first < 0 || from.first > height) {
      throw new RangeError(`${this.module}: the files of height ${height} would begin at ${from.first}, not a block at or below it`);
    }
    return from;
  }

  async #startSubmodule(registration: SubmoduleRegistration, height: number, read: RowRead): Promise<void> {
    const options = this.#options;
    const { id, builder } = registration;
    let started: BuilderStarted;
    try {
      const folder = join(this.#folder, id);
      await mkdir(folder, { recursive: true });
      started = await builder.start({
        module: this.module,
        height,
        first: this.#from!,
        genesis: this.genesis,
        read,
        reads: options.reads,
        folder,
        windowHeights: this.#windowHeights,
      });
    } catch (error) {
      this.#notRunning.set(id, `its start failed: ${messageOf(error)}`);
      this.#log(`${this.module}: ${id} is absent: its start failed: ${messageOf(error)}`);
      await closeQuietly(registration);
      return;
    }
    const problem = startProblem(this.module, registration, started, height);
    if (problem !== undefined) {
      this.#notRunning.set(id, problem);
      this.#log(`${this.module}: ${id} is absent: ${problem}`);
      await closeQuietly(registration);
      return;
    }
    for (const [name, fields] of Object.entries(started.fields ?? {})) this.#fields.set(name, { ...fields });
    this.#running.set(id, { registration, started });
    this.#notRunning.delete(id);
  }

  #nameOptions(name: string): NameOptions {
    const table = namedTable(this.module, name);
    const holder = this.#options.registry.holder(name, "table")!;
    const source = this.#running.get(holder)!.started.sources![name]!;
    const margin = this.#options.margins?.[name];
    return {
      name,
      layout: table.layout,
      recordBytes: table.recordBytes,
      chunk: this.#options.chunks?.[name] ?? table.defaultChunk,
      ...(margin === undefined ? {} : { margin }),
      source,
    };
  }

  // ── a height ───────────────────────────────────────────────────────────────────────────────────────────────────

  async #publish(height: number): Promise<void> {
    const options = this.#options;
    const follower = this.#follower!;
    this.#attempt = height;
    const started = now();
    // In the module's read: the chain's facts, the submodules' blocks and the date map's step. The tables prepare after
    // it ends: a build a block waits for reads its sources with reads of their own.
    const done = await options.reads.read(async (read) => {
      // A height whose files begin elsewhere (a new ledger era), or where nothing is served, is not published here.
      const from = await this.#filesFrom(height, read);
      if ("none" in from) return { again: `nothing is served at height ${height}: ${from.none}` };
      if (from.first !== this.#from) return { again: `the files of height ${height} begin at block ${from.first}, not ${this.#from}` };
      const facts = await options.chain.block(height, read);
      const extra = await this.#topFields(height, read);
      const results = new Map<string, BuilderBlockResult>();
      const submodules: Record<string, number> = {};
      for (const [id, running] of [...this.#running]) {
        const t = now();
        try {
          const result = await running.registration.builder.block({ height, read });
          const problem = blockProblem(this.module, running, result, height);
          if (problem !== undefined) throw new Error(problem);
          results.set(id, result);
          for (const [name, fields] of Object.entries(result.fields ?? {})) this.#fields.set(name, { ...this.#fields.get(name), ...fields });
        } catch (error) {
          this.#drop(id, `at block ${height}: ${messageOf(error)}`);
        }
        submodules[id] = now() - t;
      }
      const changes: Record<string, BlockChanges> = {};
      for (const p of this.#presence()) {
        if (!p.table) continue;
        const given = results.get(options.registry.holder(p.name, "table")!)?.changes?.[p.name];
        if (given !== undefined) changes[p.name] = given;
      }
      this.#checkCounts(this.#presence(), height, changes);
      const presence = this.#presence();
      for (const name of Object.keys(changes)) if (!presence.find((p) => p.name === name)?.table || !follower.names.includes(name)) delete changes[name];
      const d = now();
      if (isPresent(presence, DATE_MAP_NAME)) {
        try {
          if (this.#dateMap === undefined) {
            this.#dateMap = await ModuleDateMap.open(join(this.#folder, DATE_MAP_NAME), { windowHeights: this.#windowHeights }, this.#from);
            await this.#dateMap.catchUp(height - 1, this.#dateMapSources(), read);
          }
          await this.#dateMap.block(height, facts.time, this.#dateMapSources(), read);
        } catch (error) {
          // A failed append leaves the file broken: it is opened again, and its writer resumed, next time.
          const dateMap = this.#dateMap;
          this.#dateMap = undefined;
          await dateMap?.close().catch(() => undefined);
          throw error;
        }
      }
      return { facts, extra, results, submodules, changes, presence, dateMapMs: now() - d };
    });
    if ("again" in done) {
      // Not a failure: what is served stops, and the module starts again at the committed height.
      this.#restart = true;
      this.#log(`${this.module}: starts again: ${done.again}`);
      return;
    }
    const { facts, extra, results, submodules, changes, presence, dateMapMs } = done;
    const p = now();
    const prepared = await follower.prepare(height, changes);
    const prepareMs = now() - p;
    // The synchronous turn: the tables serve the height, and the state is replaced, with no await between.
    const s = now();
    let served: PublishedHeight;
    try {
      served = follower.publish(prepared);
    } catch (error) {
      if (isFollowError(error, "stale")) throw error;
      this.#restart = true;
      throw error;
    }
    try {
      this.#install(height, facts, extra, presence, served.left);
    } catch (error) {
      // The tables serve a height the module cannot publish: they are built again.
      this.#restart = true;
      throw error;
    }
    const serveMs = now() - s;
    this.#publishedAt = new Date().toISOString();
    const added: Record<string, Uint8Array> = {};
    for (const name of presence.filter((q) => q.present).map((q) => q.name)) {
      const holder = options.registry.holder(name, "file");
      const bytes = holder === undefined ? undefined : results.get(holder)?.message?.[name];
      if (bytes !== undefined) added[name] = bytes;
    }
    this.#messages.push({ message: generationsMessage(height, added) });
    this.#timings = Object.freeze({ height, submodules: Object.freeze(submodules), dateMapMs, prepareMs, serveMs, totalMs: now() - started });
    await this.#closeDropped();
    try {
      await this.#writeRecord(height, facts.hash);
    } catch (error) {
      this.#log(`${this.module}: its record of height ${height} was not written: ${messageOf(error)}`);
    }
    this.#logChange();
  }

  /**
   * The tables' records must be the files' entries: a table whose count after the block is not its file's (or its
   * tree's) drops the submodule that gives the table.
   */
  #checkCounts(presence: readonly NamePresence[], height: number, changes: Readonly<Record<string, BlockChanges>>): void {
    const follower = this.#follower;
    if (follower === undefined) return;
    for (const p of presence) {
      if (!p.table || !follower.names.includes(p.name)) continue;
      const view = follower.view(p.name);
      if (view.stopped !== undefined) continue;
      const count = view.height === height ? view.count : view.count + (changes[p.name]?.appended?.length ?? 0);
      const expected = this.#tableCount(p.name, height);
      if (expected !== undefined && expected !== count) {
        this.#drop(this.#options.registry.holder(p.name, "table")!, `at height ${height} its table of ${p.name} holds ${count} items, and the file says ${expected}`);
      }
    }
  }

  /** The items a name's table holds at `height` by its file: its entries, or its tree's size for a group table. */
  #tableCount(name: string, height: number): number | undefined {
    const description = describeName(this.module, name);
    const tree = description.tree;
    if (tree !== undefined) {
      if (tree.field === "leaves") return this.#fields.get(tree.name)?.leaves;
      return this.#entriesAt(tree.name, height);
    }
    return this.#entriesAt(name, height);
  }

  /** A name's entries at `height`: its submodule's, or its file's size over its entries' size. */
  #entriesAt(name: string, height: number): number | undefined {
    const given = this.#fields.get(name)?.entries;
    if (given !== undefined) return given;
    const description = describeName(this.module, name);
    const state = this.#fileOf(name)?.stateAt(height);
    if (description.fileBytes === undefined || state === undefined) return undefined;
    return state.size / description.fileBytes;
  }

  /** The file of a present name, or of a file that comes with one: its file part's submodule's, or the date map. */
  #fileOf(name: string): PublicFile | undefined {
    if (name === DATE_MAP_NAME) return this.#dateMap?.file;
    const holder = this.#options.registry.holder(nameOfFile(this.module, name), "file");
    return holder === undefined ? undefined : this.#running.get(holder)?.started.files[name];
  }

  #drop(id: string, reason: string): void {
    const running = this.#running.get(id);
    if (running === undefined) return;
    this.#running.delete(id);
    this.#notRunning.set(id, `dropped ${reason}`);
    this.#dropped.add(id);
    this.#toClose.push(running.registration);
    this.#log(`${this.module}: ${id} is dropped ${reason}, with the names that depend on it`);
    // The tables of the names it leaves absent: the follower releases them once the last height that published them
    // leaves the window. Called between heights, never while the tables prepare one.
    const follower = this.#follower;
    if (follower !== undefined) {
      const present = new Set(this.#presence().flatMap((p) => (p.present ? [p.name] : [])));
      for (const name of follower.names) if (!present.has(name)) follower.drop(name);
    }
  }

  /** Closes the builders dropped, once the state that served their files is replaced and its reads have ended. */
  async #closeDropped(): Promise<void> {
    const closing = this.#toClose;
    this.#toClose = [];
    if (closing.length === 0) return;
    await this.#earlierReadsEnded();
    for (const registration of closing) await closeQuietly(registration);
  }

  async #topFields(height: number, read: RowRead): Promise<TopFields> {
    const globalTtl = await this.#options.chain.globalTtl(height, read);
    if (this.module !== "mod-dust") return { globalTtl };
    const dust = this.#options.chain.dust;
    if (dust === undefined) throw new Error("mod-dust's chain facts give no Dust parameters");
    return { globalTtl, dust: { eraFirstHeight: this.#from!, parameters: await dust(height, read) } };
  }

  /**
   * Builds the manifest of `height` from the tables served now, the files' states at `height` and the submodules'
   * fields, checks it with the writer, and replaces the state: synchronous, so no request sees half of it. `left` are
   * the heights that left the follower's window at this publication: their manifests are dropped.
   */
  #install(height: number, facts: BlockFacts, extra: TopFields, presence: readonly NamePresence[], left: readonly number[]): void {
    const follower = this.#follower!;
    const asked = this.#window({ follower, latest: height, first: this.#first! });
    if (!Number.isSafeInteger(asked) || asked < this.#first! || asked > height) throw new RangeError(`the window's oldest height ${asked} is outside ${this.#first} to ${height}`);
    // A manifest never names a height the tables no longer answer.
    const oldest = Math.max(asked, follower.oldest);
    const top = {
      module: this.module,
      format: MANIFEST_FORMAT,
      genesis: this.genesis,
      height,
      blockHash: facts.hash,
      blockTime: blockTimeText(facts.time),
      oldestHeight: oldest,
      globalTtl: extra.globalTtl,
      ...(extra.dust === undefined ? {} : { eraFirstHeight: extra.dust.eraFirstHeight, parameters: extra.dust.parameters }),
      profile: this.profile,
    };
    const names: Record<string, NameEntry> = {};
    const files = new Map<string, ServedFile>();
    // The file objects of this publication, for a file as of an earlier height of the window.
    const objects = new Map<string, PublicFile>();
    const reads = new StateReads();
    // Each file's `etag` from the manifest's own genesis, era and module, once: the manifest names it, the route sends it.
    const serve = (name: string, snapshot: FileSnapshot): ServedFile =>
      Object.freeze({ ...reads.counted(snapshot), etag: fileEtag(manifestEtagContext(top, name), snapshot.contentHash) });
    for (const p of presence) {
      if (!p.present) continue;
      const file = this.#fileOf(p.name)!;
      const state = file.stateAt(height);
      const snapshot = file.snapshotAt(height);
      if (state === undefined || snapshot === undefined) throw new Error(`${p.name}'s file holds no state of height ${height}`);
      const own = serve(p.name, snapshot);
      names[p.name] = this.#entryOf(p, state, own.etag, height);
      files.set(p.name, own);
      objects.set(p.name, file);
      // The files that come with the name, at the same height (no manifest entry), their reads counted as the name's.
      for (const second of secondFilesOf(this.module, p.name)) {
        const object = this.#fileOf(second);
        const taken = object?.snapshotAt(height);
        if (object === undefined || taken === undefined) throw new Error(`${second}'s file holds no state of height ${height}`);
        files.set(second, serve(second, taken));
        objects.set(second, object);
      }
    }
    const manifest: Manifest = { ...top, names };
    const text = writeManifest(manifest, [this.profile]);
    const bytes = new TextEncoder().encode(text);
    const published: PublishedManifest = Object.freeze({ manifest, bytes, etag: sha256(bytes) });
    const gone = new Set(left);
    const manifests = [...this.#manifests.filter((m) => !gone.has(m.manifest.height) && m.manifest.height >= oldest && m.manifest.height < height), published];
    const byHeight = new Map(manifests.map((m) => [m.manifest.height, m]));
    const served = servedState({ module: this.module, genesis: this.genesis, prefix: this.prefix, manifests: manifests.map((m) => m.manifest), maxTables: this.#maxTables });
    // A file as of a height of the window: its bytes and `etag` of that height, while its file still holds them (an
    // append-only file always does: that height's bytes are a prefix of it), from that height's manifest's genesis,
    // era and module. Its reads are counted as this state's.
    const fileAt = (name: string, h: number): FileAt | undefined => {
      if (h === height) {
        const latest = files.get(name);
        return latest === undefined ? undefined : { file: latest };
      }
      const at = byHeight.get(h)?.manifest;
      const object = objects.get(name);
      if (at === undefined || object === undefined || at.names[nameOfFile(this.module, name)] === undefined) return undefined;
      const snapshot = object.snapshotAt(h);
      if (snapshot === undefined) return { changed: true };
      return { file: Object.freeze({ ...reads.counted(snapshot), etag: fileEtag(manifestEtagContext(at, name), snapshot.contentHash) }) };
    };
    this.#manifests = manifests;
    this.#state = Object.freeze({
      served,
      latest: published,
      manifestAt: (h: number) => byHeight.get(h),
      file: (name: string) => files.get(name),
      fileAt,
    });
    this.#replaceReads(reads);
  }

  /** The state served now reads through `next`; the replaced state's reads are kept while one may be under way. */
  #replaceReads(next: StateReads): void {
    this.#earlierReads = [...this.#earlierReads.filter((r) => !r.idle), this.#reads];
    this.#reads = next;
  }

  /**
   * Waits until every request that took a replaced state has read it: one turn of the event loop, in which a request
   * whose handler took the state has called its read (the core reads a binary route's file right after its handler
   * returns), then the reads of the replaced states under way. A file closed after it serves every read that took it.
   */
  async #earlierReadsEnded(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.all(this.#earlierReads.map((r) => r.ended()));
  }

  #entryOf(p: NamePresence, state: FileState, etag: string, height: number): NameEntry {
    const description = describeName(this.module, p.name);
    const fields = this.#fields.get(p.name) ?? {};
    const entry: Record<string, unknown> = {};
    const view = p.table ? this.#follower!.view(p.name) : undefined;
    if (view !== undefined && view.height !== height) throw new Error(`the tables of ${p.name} serve height ${view.height}, not ${height}`);
    for (const field of description.fields) {
      switch (field) {
        case "fileBytes":
          entry.fileBytes = description.fileBytes;
          break;
        case "chunkEntries":
          entry.chunkEntries = description.chunkEntries;
          break;
        case "tableBytes":
          if (view !== undefined) entry.tableBytes = description.tableBytes;
          break;
        case "entries":
          entry.entries = p.name === DATE_MAP_NAME ? this.#dateMap!.days : fields.entries ?? state.size / description.fileBytes!;
          break;
        case "leaves":
          entry.leaves = fields.leaves;
          break;
        case "tables":
        case "rows":
        case "cols":
          if (view !== undefined) entry[field] = view[field];
          break;
        case "changed":
          if (view !== undefined) entry.changed = view.changed;
          break;
        case "root":
        case "openRoot":
          entry[field] = fields[field];
          break;
        case "etag":
          entry.etag = etag;
          break;
      }
    }
    return entry as unknown as NameEntry;
  }

  #dateMapSources() {
    const [first, second] = DATE_MAP_COLUMNS[this.module];
    const owner = (name: string): BuilderStarted => this.#running.get(this.#options.registry.holder(name, "file")!)!.started;
    return {
      time: async (height: number, read: RowRead) => (await this.#options.chain.block(height, read)).time,
      counters: async (height: number, read: RowRead): Promise<readonly [number, number]> => [
        await owner(first).entriesBefore!(first, height, read),
        await owner(second).entriesBefore!(second, height, read),
      ],
    };
  }

  async #writeRecord(height: number, hash: string): Promise<void> {
    await writeModuleRecord(this.#folder, { module: this.module, genesis: this.genesis, first: this.#from!, height, hash });
  }

  /** Every name of the module with whether it is published now. */
  #presence(): NamePresence[] {
    const registry = this.#options.registry;
    return namePresence(this.module, {
      holder: (name, part) => registry.holder(name, part),
      notRunning: (id) => (this.#running.has(id) ? undefined : (this.#notRunning.get(id) ?? "not started yet")),
      stopped: (name) => {
        const follower = this.#follower;
        if (follower === undefined || !follower.names.includes(name)) return undefined;
        return follower.view(name).stopped?.reason;
      },
    });
  }

  /** Closes the tables, the date map and every running submodule; the routes answer `503 not-ready` after. */
  async #stopAll(): Promise<void> {
    this.#state = emptyState(this.module, this.genesis, this.prefix);
    this.#replaceReads(new StateReads());
    this.#manifests = [];
    this.#first = undefined;
    this.#from = undefined;
    const follower = this.#follower;
    this.#follower = undefined;
    follower?.close();
    // A read that took the state before finishes on it: the files close after.
    await this.#earlierReadsEnded();
    // The stop returns once a background build under way has ended; one that fails was reported.
    await follower?.settled().catch(() => undefined);
    const dateMap = this.#dateMap;
    this.#dateMap = undefined;
    await dateMap?.close().catch(() => undefined);
    for (const running of this.#running.values()) this.#toClose.push(running.registration);
    for (const id of this.#running.keys()) this.#notRunning.set(id, "the module starts again");
    this.#running.clear();
    this.#fields.clear();
    await this.#closeDropped();
  }

  /**
   * Logs the report's summary when it changed: each absent name, and each present name whose table is not served. A
   * name that has no table (the date map, a file only) is never listed as missing one.
   */
  #logChange(): void {
    const report = this.report();
    const missing = (n: NamePresence): boolean => !n.present || (!n.table && tableOfName(describeName(this.module, n.name)) !== undefined);
    const absent = report.names
      .filter(missing)
      .map((n) => `${n.name} ${n.present ? "without its table" : "absent"}${n.reason === undefined ? "" : ` (${n.reason})`}`);
    const line = `${this.module}: ${report.state}${report.waiting === undefined ? "" : ` (${report.waiting})`}${
      report.from === undefined || report.from === 0 ? "" : ` from block ${report.from}`
    }${report.published === undefined ? "" : ` at ${report.published.height}`}; ${
      absent.length === 0 ? "every name present" : absent.join("; ")
    }`;
    // The height moves at every block: a line is written when anything else changed.
    const key = line.replace(/ at \d+;/, ";");
    if (key === this.#lastLine) return;
    this.#lastLine = key;
    this.#log(line);
  }
}

/**
 * The reads under way of one state's files, from the routes: a file that state served is closed once they have ended,
 * so a read that took the state finishes on it.
 */
class StateReads {
  #count = 0;
  #ended: (() => void)[] = [];

  /** `snapshot`, its reads counted. */
  counted(snapshot: FileSnapshot): FileSnapshot {
    return Object.freeze({
      ...snapshot,
      read: async (start: number, end: number): Promise<Uint8Array> => {
        this.#count++;
        try {
          return await snapshot.read(start, end);
        } finally {
          if (--this.#count === 0) for (const wake of this.#ended.splice(0)) wake();
        }
      },
    });
  }

  /** No read is under way. */
  get idle(): boolean {
    return this.#count === 0;
  }

  /** Resolves once no read is under way. */
  async ended(): Promise<void> {
    while (this.#count > 0) await new Promise<void>((resolve) => this.#ended.push(resolve));
  }
}

/** Whether `name` is present in `presence`. */
function isPresent(presence: readonly NamePresence[], name: string): boolean {
  return presence.find((p) => p.name === name)?.present === true;
}

async function closeQuietly(registration: SubmoduleRegistration): Promise<void> {
  try {
    await registration.builder.close();
  } catch {
    // A builder that fails to close holds nothing the module serves.
  }
}

/** What is wrong with a start's result, or undefined. */
function startProblem(module: SyncModule, registration: SubmoduleRegistration, started: BuilderStarted, height: number): string | undefined {
  if (typeof started !== "object" || started === null) return "its start gave nothing";
  const own = (name: string, part: "file" | "table"): boolean => registration.names[name]?.includes(part) === true;
  for (const name of Object.keys(started.files ?? {})) {
    if (!own(nameOfFile(module, name), "file")) return `its start gave the file of ${name}, which it did not register`;
  }
  for (const name of Object.keys(started.sources ?? {})) if (!own(name, "table")) return `its start gave the source of ${name}, which it did not register`;
  for (const name of Object.keys(started.fields ?? {})) if (registration.names[name] === undefined) return `its start gave fields of ${name}, which it did not register`;
  for (const [name, parts] of Object.entries(registration.names)) {
    if (parts.includes("file")) {
      for (const each of [name, ...secondFilesOf(module, name)]) {
        const file = started.files?.[each];
        if (file === undefined) return `its start gave no file of ${each}`;
        if (file.stateAt(height) === undefined) return `its file of ${each} holds no state of the start's height ${height}`;
      }
      if ((DATE_MAP_COLUMNS[module] as readonly string[]).includes(name) && typeof started.entriesBefore !== "function") {
        return `${name} is a column of the date map, and its start gave no entriesBefore`;
      }
    }
    if (parts.includes("table") && started.sources?.[name] === undefined) return `its start gave no source of ${name}'s table`;
  }
  return undefined;
}

/** What is wrong with a block's result, or undefined. */
function blockProblem(module: SyncModule, running: Running, result: BuilderBlockResult, height: number): string | undefined {
  if (typeof result !== "object" || result === null) return "its block gave nothing";
  const names = running.registration.names;
  const own = (name: string, part: "file" | "table"): boolean => names[name]?.includes(part) === true;
  for (const [name, changes] of Object.entries(result.changes ?? {})) {
    if (!own(name, "table")) return `it gave changes of ${name}'s table, which it did not register`;
    const table = namedTable(module, name);
    const size = table.layout === "groups" ? 32 : table.recordBytes;
    for (const item of changes.appended ?? []) {
      if (!(item instanceof Uint8Array) || item.byteLength !== size) return `it appended to ${name} an item that is not ${size} bytes`;
    }
  }
  for (const name of Object.keys(result.fields ?? {})) if (names[name] === undefined) return `it gave fields of ${name}, which it did not register`;
  for (const [name, bytes] of Object.entries(result.message ?? {})) {
    if (!own(name, "file")) return `it gave message bytes of ${name}, whose file it did not register`;
    if (!(bytes instanceof Uint8Array)) return `its message bytes of ${name} are not a Uint8Array`;
  }
  for (const [name, parts] of Object.entries(names)) {
    if (!parts.includes("file")) continue;
    for (const each of [name, ...secondFilesOf(module, name)]) {
      if (running.started.files[each]?.stateAt(height) === undefined) return `its file of ${each} holds no state of height ${height}`;
    }
  }
  return undefined;
}

function whole(value: number, what: string, least = 0): number {
  if (!Number.isSafeInteger(value) || value < least) throw new RangeError(`${what} is a whole number of ${least} or more, got ${value}`);
  return value;
}
