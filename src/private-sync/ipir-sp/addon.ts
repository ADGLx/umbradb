/**
 * Loading the server's IPIR+SP add-on (`native/ipir-sp/node/`, built for this machine by `npm run build:native` into
 * `native/ipir-sp/node/ipir-sp-server.node`). The add-on is optional: nothing loads it when this file is imported, and
 * {@link load} throws one {@link IpirSpError} of kind `not-built`, naming the command that builds it, when it is
 * absent. A sync module calls `load()` when it starts and refuses to start with that error.
 *
 * The add-on answers on one of its answer backends: the native `cuda` (NVIDIA cards through CUDA, called directly:
 * built where `npm run build:native` finds NVRTC) and `metal` (Apple GPUs through Metal, called directly: built on
 * macOS), `wgpu` (a GPU through Metal or Vulkan) and `cpu`. A process probes the backends its setting lists
 * ({@link LoadOptions.backends}), in order, once, before its first table ({@link IpirSpAddon.backends}); every backend
 * gives the same bytes.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  HEADER_BYTES,
  KEY_BYTES,
  MASK_BITS,
  MAX_CELLS,
  MAX_ROWS,
  PROFILE_NAME,
  QUERY_BITS,
  RESPONSE_BITS,
  RING,
} from "./client/sizes.js";
import { addonError, IpirSpError } from "./errors.js";
import { IpirSpTable, plain, type TableModule, whole } from "./table.js";

/** Where `npm run build:native` places the add-on. */
export const ADDON_PATH = fileURLToPath(new URL("../../../native/ipir-sp/node/ipir-sp-server.node", import.meta.url));

/** The command that builds the add-on, from the repository's folder. */
export const BUILD_COMMAND = "npm run build:native";

/** The add-on's interface version this layer speaks. */
export const ADDON_ABI = 10;

/** The most answers in flight in the process when {@link LoadOptions.maxAnswersInFlight} sets none. */
export const DEFAULT_ANSWERS_IN_FLIGHT = 64;

/**
 * The most cells one call hands to the add-on, which copies them before it returns: 2^27 (256 MiB, two column blocks
 * at 32,768 rows). A table of more cells is built from {@link IpirSpBuildInput.blocks}.
 */
export const MAX_CELLS_AT_ONCE = 2 ** 27;

/**
 * The answer backends a setting may name, in the order a server tries them by default: the native backends (`cuda`,
 * `metal`), then `wgpu`, then the CPU.
 */
export const ANSWER_BACKENDS = ["cuda", "metal", "wgpu", "cpu"] as const;

/** The profile `ipir-sp-1`'s constants, as the add-on reports them. */
export interface IpirSpProfile {
  readonly name: string;
  readonly ring: number;
  readonly qBits: number;
  readonly pBits: number;
  readonly gadgetBits: number;
  readonly gadgetDigits: number;
  readonly maskBits: number;
  readonly queryBits: number;
  readonly responseBits: number;
  readonly maxRows: number;
  readonly maxCells: number;
  readonly headerBytes: number;
  readonly keyBytes: number;
  /** The most requests one call holds (32). */
  readonly callRequests: number;
}

/** What the add-on is. */
export interface IpirSpAbout {
  /** Its interface version ({@link ADDON_ABI}). */
  readonly abi: number;
  readonly version: string;
  /** The Cargo features it was built with (`fast-block-compile`, `metal` on macOS, `wgpu`). */
  readonly features: readonly string[];
  /** The answer backends it was built with, in the order a server tries them (`metal` on macOS, `wgpu`, `cpu`). */
  readonly backends: readonly string[];
  /** The answer backends a setting may name ({@link ANSWER_BACKENDS}). */
  readonly known: readonly string[];
}

/**
 * What a backend is after the probe: picked (the process's), usable (passed after it), failed, not built, not listed;
 * or lost (it passed, then its device was lost while the process ran: no table is placed on it until a restart).
 */
export type IpirSpBackendState = "picked" | "usable" | "failed" | "not-built" | "not-listed" | "lost";

/** A device's limits that decide how tables are laid out on it. */
export interface IpirSpDeviceLimits {
  readonly maxBufferSize: number;
  readonly maxStorageBufferBindingSize: number;
  /** Whether it times its work (timestamp queries). */
  readonly timestamps: boolean;
}

/** One answer backend in the probe's report. */
export interface IpirSpBackendReport {
  /** `cuda`, `metal`, `wgpu` or `cpu`. */
  readonly name: string;
  readonly state: IpirSpBackendState;
  /** Why it failed, is not built or not listed; for the CPU, what it is. */
  readonly reason: string | null;
  /** The adapter it opened: its name, its kind and its API (`Apple M4 Max, integrated GPU, Metal`). */
  readonly adapter: string | null;
  readonly limits: IpirSpDeviceLimits | null;
  /** How long its probe took. */
  readonly probeMs: number | null;
}

/** What the probe of the answer backends found, kept for the process. */
export interface IpirSpBackends {
  /** The setting's backends, in order. */
  readonly order: readonly string[];
  /** The process's backend; null when no backend of the setting passed (then no table can be built). */
  readonly picked: string | null;
  readonly memoryBudget: number | null;
  /** Every known backend, in the default order. */
  readonly backends: readonly IpirSpBackendReport[];
  /** What an operator should read, one line each: the backend picked, each listed backend that failed and why. */
  readonly log: readonly string[];
  /** The lines of `log` that are warnings; each also reaches {@link LoadOptions.onWarning}. */
  readonly warnings: readonly string[];
  /** Bytes the process's tables hold on devices now. */
  readonly deviceBytes: number;
}

/** Switches that make a device's failures happen on any machine. For tests only: a server never sets them. */
export interface IpirSpTestingSwitches {
  /** The adapter request returns none, as on a host without a GPU. */
  readonly noAdapter?: boolean;
  /** A software adapter (llvmpipe, lavapipe) may be picked. */
  readonly allowSoftware?: boolean;
  /** One constant of one kernel changed, so the probe finds answers that differ. */
  readonly kernelFault?: boolean;
  /** The largest buffer a table binds, smaller than the device's, so tables are cut into more chunks. */
  readonly chunkBytes?: number;
  /** The device opened with its buffers limited to this many bytes, so that it refuses buffers the add-on asks for. */
  readonly deviceBufferBytes?: number;
}

/**
 * A failure the tests make the process's device backend (`metal` or `wgpu`: the first of the setting that passed its
 * probe) meet next: at a table's allocation, a block's upload, or a call; or the device lost (`lose`, for the rest of
 * the process).
 */
export type IpirSpFault = "open" | "set-block" | "call" | "lose";

/**
 * The copies of tables' steps to the GPU, for tests: each copies every block set since the last, in one submission; a
 * block compiled on the GPU is installed there instead, from its compile's copy.
 */
export interface IpirSpUploads {
  /** Whether the thread that makes the copies is held ({@link IpirSpAddon.testing}'s `uploads(true)`). */
  readonly held: boolean;
  /** Copies made since the process's backends were probed. */
  readonly copies: number;
  /** Submissions those copies made. */
  readonly submissions: number;
  /** Blocks copied. */
  readonly blocks: number;
  /** Calls queued for the GPU that the CPU answered on a thread for device calls, in this process. */
  readonly cpuAnswersOnDeviceThreads: number;
  /** Blocks compiled on the GPU (a backend that compiles there), which reach it by an install, not a copy. */
  readonly compiled: number;
  /** Blocks put in place on the GPU from their compile's copy there. */
  readonly installed: number;
  /** Submissions those installs made. */
  readonly installSubmissions: number;
}

/** The public setup of every table of a row count. */
export interface IpirSpSetup {
  readonly profile: IpirSpProfile;
  readonly rows: number;
  /** The setup identifier (32 bytes); it does not depend on the column count. */
  readonly setupId: Uint8Array;
}

/** The byte lengths of a table's request, answer and masks file, and of one block's masks. */
export interface IpirSpSizes {
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly masksBytes: number;
  readonly blockMasksBytes: number;
}

/**
 * The add-on's two pools of threads. `main`: rayon's global pool, sized to the cores (`RAYON_NUM_THREADS` as rayon
 * reads it), where answers, a block's compile and a build sent there run. `build`: a quarter of the cores, no more than
 * the main pool's threads (or {@link LoadOptions.buildThreads}), its threads at a lower priority, where full builds run
 * by default. A pool's builds run one after another, in the order they were asked for.
 */
export type IpirSpPoolName = "main" | "build";

/** One pool of threads, now. */
export interface IpirSpPool {
  readonly threads: number;
  /**
   * Its threads' priority as the system reported it: `nice 10` or `nice 0` on Linux, `qos utility` or `qos default`
   * on macOS, `unknown` elsewhere; `mixed: …` when its threads differ.
   */
  readonly priority: string;
  /** Whether the add-on lowered its threads' priority (the build pool's, on Linux and macOS). */
  readonly lowered: boolean;
  /** Why its threads' priority could not be lowered, when it could not; the pool then runs at the priority it had. */
  readonly warning?: string;
  /** Builds running on it: at most one, since a pool's builds run one after another. */
  readonly running: number;
  /** Builds queued on it and not started. */
  readonly waiting: number;
}

/** The add-on's two pools ({@link IpirSpPoolName}), and the calls that make the states of earlier heights again. */
export interface IpirSpPools {
  readonly main: IpirSpPool;
  readonly build: IpirSpPool;
  /**
   * The most calls that make such states at a time in the process, one for each processor it is given and never more than
   * 4, and those that do now. Each makes them on one thread of its own, at the build pool's priority.
   */
  readonly past: { readonly most: number; readonly taken: number };
}

/**
 * What a table is built from: its cells in one array (`cells`, at most {@link MAX_CELLS_AT_ONCE}), or block by block
 * (`blocks`), for a table of more cells or one whose cells are produced a block at a time.
 */
export interface IpirSpBuildInput {
  readonly rows: number;
  /** Column blocks of 2,048 columns allocated; at least the blocks the cells hold. */
  readonly capacity: number;
  /**
   * The cells of the blocks holding records, column-major (cell (row, col) at `col × rows + row`): one block or more
   * of `rows × 2,048` cells, end to end. These blocks are compiled and served; the other blocks' cells are zeros. The
   * add-on copies them before `build` returns: the array may be changed, reused or detached once it has.
   */
  readonly cells?: Uint16Array;
  /**
   * The same cells given in parts, in order, each part one or more whole blocks (at most
   * {@link MAX_CELLS_AT_ONCE} cells). Each part is copied as it is given, before the next is asked for, so the iterable
   * may hand the same array again with the next part's cells.
   */
  readonly blocks?: Iterable<Uint16Array> | AsyncIterable<Uint16Array>;
  /**
   * The answer backend to place the table on first (one that passed the probe); by default the process's backend.
   * A table that does not fit it goes to the next backend of the setting that takes it.
   */
  readonly backend?: string;
  /**
   * The pool the build runs on: `build` by default, so that answers running meanwhile keep their cores; `main` for a
   * build that nothing waits beside, such as a start before any table answers. The table is the same either way.
   */
  readonly pool?: IpirSpPoolName;
}

/** A built table and each served block's masks. */
export interface IpirSpBuilt {
  readonly table: IpirSpTable;
  /** Each served block's masks, in order ({@link IpirSpSizes.blockMasksBytes} each, no header). */
  readonly blockMasks: readonly Uint8Array[];
  /** The table's generation, which those masks belong to: 1. */
  readonly generation: number;
  /** The build's time on the pool, in milliseconds. */
  readonly buildMs: number;
  /** The pool it ran on. */
  readonly pool: IpirSpPoolName;
  /**
   * What the caller should know, also passed to {@link LoadOptions.onWarning}: once a process, a build pool whose
   * threads could not lower their priority; a block of the build the GPU did not compile (the CPU did), and why.
   */
  readonly warnings: readonly string[];
}

/** How the add-on is loaded. */
export interface LoadOptions {
  /** The add-on's file; {@link ADDON_PATH} by default. */
  readonly path?: string;
  /**
   * Called with what a caller should know but that is not an error, such as a backend that failed and the CPU that
   * answered instead. Without it the layer reports warnings nowhere but in `IpirSpTable.answer`'s and
   * `IpirSpAddon.build`'s results: a library leaves its host's process, and so its warnings, alone.
   */
  readonly onWarning?: (warning: string) => void;
  /**
   * The most answers in flight in the process (called, not yet answered): a whole number of 1 or more,
   * {@link DEFAULT_ANSWERS_IN_FLIGHT} by default. A call above it is refused at once with an {@link IpirSpError} of
   * kind `busy`, nothing answered. The bound is the process's: a `load` that gives it sets it for every table, for the
   * calls made after.
   */
  readonly maxAnswersInFlight?: number;
  /**
   * The build pool's thread count: a whole number of 1 or more; by default a quarter of the cores, at least 1 and no
   * more than the main pool's threads (the design gives builds half the cores, but measured, half let builds raise the
   * answers' p99 past its bound and a quarter did not: `docs/operator-guide.md`). The pool is made once a process, at
   * its first use (a build or `pools()`), so the size is fixed by then: a load that gives another size afterwards is
   * refused (`invalid`).
   */
  readonly buildThreads?: number;
  /**
   * The answer backends to try, in order, from {@link ANSWER_BACKENDS} (`cuda`, `metal`, `wgpu`, `cpu`), each once;
   * all four in that order by default. The first that passes its probe answers the process's tables; a table that does
   * not fit it goes to the next listed backend that takes it. A backend this add-on does not build (`cuda` without
   * NVRTC at its build, `metal` off macOS) is reported `not-built` and the next is probed. Without `cpu`, a process
   * whose listed backends all fail refuses to build tables, and so does a table none of them takes: a list of one
   * backend forces it, and one backend then `cpu` uses it where it passes. Read by the first probe of the process:
   * later loads may only repeat it (the default list written out is the same as none).
   */
  readonly backends?: readonly string[];
  /**
   * Bytes the add-on may hold on a GPU for all its tables, each with the scratch of one call of 32 requests: for a card
   * shared with other work; a whole number above 0. Without it, only the device's limits and its refusals decide.
   * Read by the first probe of the process, as {@link backends}.
   */
  readonly memoryBudget?: number;
  /** Times each call on the device ({@link IpirSpAnswers.deviceMs}): for the timing code; off in a server. */
  readonly timing?: boolean;
  /** For tests only. */
  readonly testing?: IpirSpTestingSwitches;
}

/** What the add-on's `build` and `endBuild` resolve to. */
interface AddonBuilt {
  handle: number;
  blockMasks: Uint8Array[];
  generation: number;
  buildMs: number;
  pool: IpirSpPoolName;
  warnings: string[];
}

/** A build's options, as the add-on takes them. */
interface AddonBuildOptions {
  backend?: string;
  pool?: IpirSpPoolName;
}

/** The probe's settings as the add-on takes them. Internal. */
interface AddonProbeSettings {
  backends?: string[];
  memoryBudget?: number;
  timing?: boolean;
  testing?: IpirSpTestingSwitches;
}

/** The probe's report as the add-on gives it (absent values may be undefined). Internal. */
interface AddonReport {
  readonly order: string[];
  readonly picked?: string | null;
  readonly memoryBudget?: number | null;
  readonly backends: {
    readonly name: string;
    readonly state: string;
    readonly reason?: string | null;
    readonly adapter?: string | null;
    readonly limits?: IpirSpDeviceLimits | null;
    readonly probeMs?: number | null;
  }[];
  readonly log: string[];
  readonly warnings: string[];
  readonly deviceBytes: number;
}

/** The add-on's exports (`native/ipir-sp/node/src/lib.rs`). Internal: the layer exposes none of them. */
export interface AddonModule extends TableModule {
  about(): IpirSpAbout;
  setup(rows: number): IpirSpSetup;
  sizes(rows: number, cols: number): IpirSpSizes;
  build(rows: number, capacity: number, cells: Uint16Array, options?: AddonBuildOptions): Promise<AddonBuilt>;
  beginBuild(rows: number, capacity: number, options?: AddonBuildOptions): number;
  addBuildCells(builder: number, cells: Uint16Array): number;
  endBuild(builder: number): Promise<AddonBuilt>;
  discardBuild(builder: number): boolean;
  configureAnswers(options: { maxInFlight?: number }): void;
  tableCount(): number;
  pools(): IpirSpPools;
  configurePools(options: { buildThreads?: number }): void;
  probe(settings?: AddonProbeSettings): Promise<AddonReport>;
  probeAgain(settings?: AddonProbeSettings): Promise<AddonReport>;
  backends(): AddonReport | null;
  injectFault(kind: string): boolean;
  testUploads(hold?: boolean): IpirSpUploads | null;
}

const modules = new Map<string, AddonModule>();

/** Calls the add-on, turning what it throws into an {@link IpirSpError}. */
function call<T>(body: () => T): T {
  try {
    return body();
  } catch (error) {
    throw addonError(error);
  }
}

/** The report with every absent value as null. */
function report(raw: AddonReport): IpirSpBackends {
  return {
    order: raw.order,
    picked: raw.picked ?? null,
    memoryBudget: raw.memoryBudget ?? null,
    backends: raw.backends.map((b) => ({
      name: b.name,
      state: b.state as IpirSpBackendState,
      reason: b.reason ?? null,
      adapter: b.adapter ?? null,
      limits: b.limits ?? null,
      probeMs: b.probeMs ?? null,
    })),
    log: raw.log,
    warnings: raw.warnings,
    deviceBytes: raw.deviceBytes,
  };
}

/** The probe's settings from `load`'s options, checked; undefined when the options name none. */
function probeSettings(options: LoadOptions): AddonProbeSettings | undefined {
  const { backends, memoryBudget, timing, testing } = options;
  if (backends === undefined && memoryBudget === undefined && timing === undefined && testing === undefined) {
    return undefined;
  }
  if (backends !== undefined && (!Array.isArray(backends) || backends.some((b) => typeof b !== "string"))) {
    throw new IpirSpError("invalid", `the answer backends are a list of names (${ANSWER_BACKENDS.join(", ")})`);
  }
  if (memoryBudget !== undefined && (!Number.isSafeInteger(memoryBudget) || memoryBudget < 1)) {
    throw new IpirSpError("invalid", `a memory budget is a whole number of bytes above 0, got ${memoryBudget}`);
  }
  return {
    ...(backends === undefined ? {} : { backends: [...backends] }),
    ...(memoryBudget === undefined ? {} : { memoryBudget }),
    ...(timing === undefined ? {} : { timing }),
    ...(testing === undefined ? {} : { testing: { ...testing } }),
  };
}

const notBuilt = (path: string, why: string, cause?: unknown): IpirSpError =>
  new IpirSpError(
    "not-built",
    `the IPIR+SP add-on is not built: ${why}. Build it with \`${BUILD_COMMAND}\` from the repository's folder ` +
      `(it needs Rust's rustup; native/ipir-sp/README.md). Looked for ${path}`,
    cause === undefined ? undefined : { cause },
  );

/** Every export of the add-on this layer calls. */
const EXPORTS: readonly (keyof AddonModule)[] = [
  "about",
  "setup",
  "sizes",
  "build",
  "beginBuild",
  "addBuildCells",
  "endBuild",
  "discardBuild",
  "configureAnswers",
  "tableCount",
  "pools",
  "configurePools",
  "write",
  "compileBlock",
  "respond",
  "masks",
  "publishedMasks",
  "prepareBlock",
  "serveBlocks",
  "discardPrepared",
  "release",
  "info",
  "probe",
  "probeAgain",
  "backends",
  "injectFault",
  "testUploads",
  "respondPast",
  "letGoPast",
  "releasePast",
  "pastInfo",
  "pastCount",
];

/** Checks that a loaded module is an add-on of this layer's interface and profile, with every export it calls. */
function checked(module: AddonModule, path: string): AddonModule {
  if (typeof module.about !== "function" || typeof module.setup !== "function") {
    throw notBuilt(path, `${path} is not this layer's add-on (it exports no about() and setup())`);
  }
  const about = call(() => module.about());
  if (about.abi !== ADDON_ABI) {
    throw notBuilt(path, `the add-on found speaks interface ${about.abi}, this layer ${ADDON_ABI}: it is from another version`);
  }
  const profile = call(() => module.setup(RING)).profile;
  const expected: Partial<Record<keyof IpirSpProfile, string | number>> = {
    name: PROFILE_NAME,
    ring: RING,
    maskBits: MASK_BITS,
    queryBits: QUERY_BITS,
    responseBits: RESPONSE_BITS,
    maxRows: MAX_ROWS,
    maxCells: MAX_CELLS,
    headerBytes: HEADER_BYTES,
    keyBytes: KEY_BYTES,
  };
  for (const [key, value] of Object.entries(expected)) {
    const got = profile[key as keyof IpirSpProfile];
    if (got !== value) {
      throw notBuilt(path, `the add-on found has the profile's ${key} ${String(got)}, this layer ${String(value)}`);
    }
  }
  const missing = EXPORTS.filter((name) => typeof module[name] !== "function");
  if (missing.length > 0) {
    throw notBuilt(path, `the add-on found lacks ${missing.join(", ")}: it is from another version`);
  }
  return module;
}

/** `value` when it is a whole number of 1 or more; otherwise an `invalid` error naming `what`. */
function threadCount(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
    throw new IpirSpError("invalid", `${what} must be a whole number of 1 or more, got ${shown}`);
  }
  return value;
}

/**
 * Loads the add-on (its file once per path) and returns it. Throws an {@link IpirSpError} of kind `not-built` when the
 * file is absent, does not load, or is not an add-on of this layer's interface and profile, and one of kind `invalid`
 * when {@link LoadOptions.maxAnswersInFlight} or {@link LoadOptions.buildThreads} is not a whole number of 1 or more,
 * the second is not the size the build pool has, or the answer backends' options are not well formed. Probes nothing
 * yet: {@link IpirSpAddon.backends} does, and the first build.
 */
export function load(options: LoadOptions = {}): IpirSpAddon {
  const buildThreads =
    options.buildThreads === undefined ? undefined : threadCount(options.buildThreads, "buildThreads");
  const maxInFlight = options.maxAnswersInFlight;
  if (
    maxInFlight !== undefined &&
    (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 0xffff_ffff)
  ) {
    throw new IpirSpError(
      "invalid",
      `maxAnswersInFlight must be a whole number of 1 or more, got ${String(maxInFlight)}`,
    );
  }
  const path = options.path ?? ADDON_PATH;
  const settings = probeSettings(options);
  let module = modules.get(path);
  if (module === undefined) {
    if (!existsSync(path)) throw notBuilt(path, `${path} does not exist`);
    let loaded: AddonModule;
    try {
      loaded = createRequire(import.meta.url)(path) as AddonModule;
    } catch (error) {
      throw notBuilt(path, `${path} does not load (${error instanceof Error ? error.message : String(error)})`, error);
    }
    module = checked(loaded, path);
    modules.set(path, module);
  }
  if (buildThreads !== undefined) {
    const configured = module;
    call(() => configured.configurePools({ buildThreads }));
  }
  if (maxInFlight !== undefined) {
    const configured = module;
    call(() => configured.configureAnswers({ maxInFlight }));
  }
  return new IpirSpAddon(path, module, options.onWarning ?? ignoreWarning, settings);
}

function ignoreWarning(): void {
  // Warnings stay in `IpirSpTable.answer`'s result.
}

/** The host's warning handler, kept from failing a call that succeeded: one that throws loses that warning only. */
function guarded(onWarning: (warning: string) => void): (warning: string) => void {
  return (warning) => {
    try {
      onWarning(warning);
    } catch {
      // The call's result still carries the warning.
    }
  };
}

/** The add-on, loaded. */
export class IpirSpAddon {
  /** The file it was loaded from. */
  readonly path: string;
  readonly about: IpirSpAbout;
  /** For tests only: what a test needs to make the device's failures happen. */
  readonly testing: {
    /** Probes again with `options`' settings, replacing the process's backends; tables built before keep theirs. */
    probeAgain(options?: Pick<LoadOptions, "backends" | "memoryBudget" | "timing" | "testing">): Promise<IpirSpBackends>;
    /**
     * The process's device backend (the first of the setting that passed its probe: `metal` or `wgpu`) meets `fault`
     * next. False when the process has no device backend.
     */
    injectFault(fault: IpirSpFault): boolean;
    /**
     * Holds the thread that copies tables' steps to the GPU (`true`), so the GPU keeps the blocks it has until a call
     * copies them itself, or lets it go (`false`); then gives the copies and installs made. On the process's device
     * backend, as `injectFault`; null when the process has none.
     */
    uploads(hold?: boolean): IpirSpUploads | null;
  };
  readonly #module: AddonModule;
  readonly #onWarning: (warning: string) => void;
  readonly #settings: AddonProbeSettings | undefined;
  #probed: Promise<IpirSpBackends> | undefined;
  /** Whether this object's probe has settled: its builds then call the add-on before anything is awaited. */
  #ready = false;

  /** Use {@link load}. */
  constructor(
    path: string,
    module: AddonModule,
    onWarning: (warning: string) => void,
    settings?: AddonProbeSettings,
  ) {
    this.path = path;
    this.#module = module;
    this.#onWarning = guarded(onWarning);
    this.#settings = settings;
    this.about = call(() => module.about());
    this.testing = {
      probeAgain: async (options = {}) => {
        let raw: AddonReport;
        try {
          raw = await module.probeAgain(probeSettings(options));
        } catch (error) {
          throw addonError(error);
        }
        const probed = report(raw);
        this.#probed = Promise.resolve(probed);
        this.#ready = true;
        return probed;
      },
      injectFault: (fault) => call(() => module.injectFault(fault)),
      uploads: (hold) => call(() => module.testUploads(hold)),
    };
  }

  /**
   * The answer backends of this process: probed once, at the first call in the process, with the settings `load` was
   * given (another load's settings, if it probed first, must be the same: otherwise this rejects with kind `invalid`).
   * Resolves to the probe's report, with the bytes the process's tables hold on devices now; its warnings (a listed
   * backend that failed, and why) reach `onWarning` once. A report whose `picked` is null leaves the process without a
   * backend: building a table then rejects with kind `unavailable`.
   */
  async backends(): Promise<IpirSpBackends> {
    if (this.#probed === undefined) {
      this.#probed = (async () => {
        let raw: AddonReport;
        try {
          raw = await this.#module.probe(this.#settings);
        } catch (error) {
          throw addonError(error);
        }
        const probed = report(raw);
        for (const warning of probed.warnings) this.#onWarning(warning);
        return probed;
      })();
    }
    await this.#probed;
    this.#ready = true;
    const live = call(() => this.#module.backends());
    if (live === null) throw new IpirSpError("failed", "the add-on lost the report of its probe");
    return report(live);
  }

  /** The profile and the setup identifier of the tables of `rows` rows. */
  setup(rows: number): IpirSpSetup {
    const setup = call(() => this.#module.setup(whole(rows, "rows")));
    return { ...setup, setupId: plain(setup.setupId) };
  }

  /** The byte lengths for a `rows × cols` table. */
  sizes(rows: number, cols: number): IpirSpSizes {
    return call(() => this.#module.sizes(whole(rows, "rows"), whole(cols, "cols")));
  }

  /**
   * Allocates a table of `rows` rows for `capacity` column blocks and compiles the blocks its cells hold, off the
   * JavaScript thread, on the build pool unless `input.pool` is `main`; no thread of Node's own waits for it. A pool's
   * builds run one after another, in the order asked for. The cells, in one array or block by block
   * ({@link IpirSpBuildInput}), are copied when they are given; nothing reads them afterwards. Resolves to the table
   * and each served block's masks.
   */
  async build(input: IpirSpBuildInput): Promise<IpirSpBuilt> {
    const rows = whole(input.rows, "rows");
    const capacity = whole(input.capacity, "capacity");
    if (input.backend !== undefined && typeof input.backend !== "string") {
      throw new IpirSpError("invalid", `a table's backend is named by a string, got ${String(input.backend)}`);
    }
    if (input.pool !== undefined && input.pool !== "main" && input.pool !== "build") {
      throw new IpirSpError("invalid", `a build runs on the pool "build" or "main", not ${JSON.stringify(input.pool)}`);
    }
    const given: AddonBuildOptions = {
      ...(input.backend === undefined ? {} : { backend: input.backend }),
      ...(input.pool === undefined ? {} : { pool: input.pool }),
    };
    const options = Object.keys(given).length > 0 ? given : undefined;
    let built: AddonBuilt;
    if (input.blocks === undefined) {
      if (!(input.cells instanceof Uint16Array)) throw new IpirSpError("invalid", "a table's cells are a Uint16Array");
      if (input.cells.length > MAX_CELLS_AT_ONCE) {
        throw new IpirSpError(
          "invalid",
          `a table's cells in one array are at most ${MAX_CELLS_AT_ONCE}, got ${input.cells.length}: ` +
            "give them as blocks",
        );
      }
      // The add-on copies the cells at its call, so it is called before anything is awaited: the table is built from
      // the cells as they are now, copied once. This object's first build starts its probe first (the add-on claims
      // it at once, and the build waits for it on its pool).
      const probing = this.#ready ? undefined : this.backends();
      const cells = input.cells;
      // An async function, so that an argument the add-on refuses at its call rejects instead of throwing; it calls the
      // add-on before its first await, so the cells are copied now.
      const making = (async () => this.#module.build(rows, capacity, cells, options))();
      const [made, probed] = await Promise.allSettled([making, probing]);
      if (probed.status === "rejected") {
        if (made.status === "fulfilled") this.#module.release(made.value.handle);
        throw probed.reason;
      }
      if (made.status === "rejected") throw addonError(made.reason);
      built = made.value;
    } else {
      if (input.cells !== undefined) {
        throw new IpirSpError("invalid", "a table is built from cells or blocks, not both");
      }
      await this.backends();
      built = await this.#buildByBlocks(rows, capacity, input.blocks, options);
    }
    for (const warning of built.warnings) this.#onWarning(warning);
    return {
      table: new IpirSpTable(this.#module, built.handle, rows, capacity, this.#onWarning),
      blockMasks: built.blockMasks.map(plain),
      generation: built.generation,
      buildMs: built.buildMs,
      pool: built.pool,
      warnings: built.warnings,
    };
  }

  async #buildByBlocks(
    rows: number,
    capacity: number,
    blocks: Iterable<Uint16Array> | AsyncIterable<Uint16Array>,
    options: AddonBuildOptions | undefined,
  ): Promise<AddonBuilt> {
    const builder = call(() => this.#module.beginBuild(rows, capacity, options));
    try {
      for await (const part of blocks) {
        if (!(part instanceof Uint16Array)) {
          throw new IpirSpError("invalid", "a part of a table's cells is a Uint16Array");
        }
        if (part.length > MAX_CELLS_AT_ONCE) {
          throw new IpirSpError(
            "invalid",
            `a part of a table's cells is at most ${MAX_CELLS_AT_ONCE}, got ${part.length}`,
          );
        }
        call(() => this.#module.addBuildCells(builder, part));
      }
    } catch (error) {
      // The iterable's own errors reach the caller as they are; the add-on's are already the layer's.
      this.#module.discardBuild(builder);
      throw error;
    }
    try {
      return await this.#module.endBuild(builder);
    } catch (error) {
      throw addonError(error);
    }
  }

  /**
   * The two pools now: each one's threads, their priority as the system reports it, and the builds running and
   * waiting on it. Makes the build pool if no build has (which fixes its size). It waits for no thread of either pool:
   * the main pool's priority is read when the add-on is loaded.
   */
  pools(): IpirSpPools {
    return call(() => this.#module.pools());
  }

  /** Tables the add-on holds, in this process. */
  tableCount(): number {
    return call(() => this.#module.tableCount());
  }

  /** Past blocks the add-on holds (handed back by serves and not released), in this process. */
  pastCount(): number {
    return call(() => this.#module.pastCount());
  }
}
