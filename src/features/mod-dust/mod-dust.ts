/**
 * The `mod-dust` module: private Dust sync. A module, off by default: a configuration enables it with
 * `MOD_DUST.entry(...)` beside `core-ledger-state` and `core-ledger-parameters`, and its submodules (`mod-dust-spends`,
 * `mod-dust-first-coins`, `mod-dust-paths`, `mod-dust-generation-paths`, with the Dust core modules they read) each with
 * an entry of their own. It imports nothing of `mod-shielded`, and runs without it.
 *
 * - **What it serves**: the current ledger era only (`./era.ts`). A generation at every height once it has started: the
 *   manifest (`GET /dust/manifest`, `GET /dust/<height>/manifest`), with the era's first height
 *   (`eraFirstHeight`), the Dust parameters and `globalTtl` in force; each public file (`GET /dust/file/<name>`,
 *   `spends-chunks` with `spends`), and as of each height of its window (`GET /dust/<height>/file/<name>`); the
 *   IPIR+SP calls and masks of each table (`POST /dust/<height>/query/<name>`, `GET /dust/<height>/masks/…`) at
 *   every height of its window; and the topic `dust.generations`. A height below the era is `410 era-changed`. The
 *   client documents are `docs/private-sync/common/` and `docs/private-sync/dust/`.
 * - **Before ledger 9** it serves nothing: every route answers `503 not-ready`, no file is written and no submodule's
 *   builder is called. Its first generation is the era's first block, or the height it starts at.
 * - **No submodule, no name.** The names come from its submodules, which require its `process` item
 *   `mod-dust-registry` and register with it from their `on-start-api`. With none it publishes a manifest with no name.
 * - **The work is behind the callbacks**, as `mod-shielded`'s (`src/private-sync/tables/module/`): `on-after-db-write`
 *   tells the committed height and returns; the module's core starts once the height is within `startWithin` of the
 *   head `on-finalized` announced, then publishes every height in order in a read of its own (the `db` item).
 *   `on-compute` keeps the ledger eras (its one point before a commit, which writes nothing). `on-db-write` emits the
 *   messages of the generations published since, which leave the core's queue once that block has committed. It writes
 *   no table and has no migration: its state is its folder of files, one folder per ledger era (`era-<first block>`),
 *   and its tables in memory, built again at each start.
 * - **The add-on.** At `on-start-db` it loads the IPIR+SP add-on (`npm run build:native`); without it the process is
 *   refused with the add-on's message. {@link modDust} takes the engine function and, for tests, the era source. Its
 *   settings `answerBackends` and `deviceMemoryBudget` reach the add-on's `load`, as `mod-shielded`'s do, and must be
 *   the same as `mod-shielded`'s in one process: a start whose values differ from those it started with is refused,
 *   naming both (`MOD_DUST` and `MOD_SHIELDED` are both given the layer's `load`, so they share one setting). It logs
 *   the add-on's report of its answer backends once (the backend picked, a backend that failed its probe), and each
 *   warning the add-on gives (a table's GPU that failed, the CPU answering), with the module's prefix, as
 *   `mod-shielded` does.
 * - **Requires** `blocks` (a block's hash and time, its ledger version), `chain-identity` (the genesis hash),
 *   `ledger-version` (the era, at `on-compute`), `ledger-parameters` (`globalTtl`, the Dust parameters) and `db`. It
 *   starts mid-chain: added to a database synced from 0, it reads what the core stored.
 */

import { DUST_AREA } from "../../modules/areas.js";
import { z } from "zod";
import { LEDGER_PARAMETERS_ITEM, ledgerParameterReaderOf } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import { type DefinedModule, defineModule, type ModuleDeclaration, type ProcessContext } from "../../modules/declaration.js";
import { waitForHeight } from "../../modules/middleware.js";
import { afterRead, RouteError } from "../../modules/route.js";
import { defineTopic } from "../../modules/topic.js";
import { load } from "../../private-sync/ipir-sp/index.js";
import type { TableEngine } from "../../private-sync/tables/follow/index.js";
import { masksRoute, queryRoute, type RouteRefusal } from "../../private-sync/tables/index.js";
import {
  ANSWER_BACKEND_SETTINGS,
  defaultFolder,
  type EngineOptions,
  fileRoute,
  GENERATIONS_MESSAGE,
  GENERATIONS_TOPIC,
  heightFileRoute,
  heightManifestRoute,
  logBackends,
  manifestRoute,
  moduleEngine,
  type ReadSource,
  SubmoduleRegistry,
  SyncModuleCore,
} from "../../private-sync/tables/module/index.js";
import { dustChainFacts, genesisOf } from "./chain.js";
import { type EraSource, eraFolder, HeldEras } from "./era.js";

/** The module's id. */
export const MOD_DUST_ID = "mod-dust";

/** The `process` item its submodules require and register with: a `SubmoduleRegistry` of `mod-dust`. */
export const MOD_DUST_REGISTRY_ITEM = "mod-dust-registry";

/** The topic `dust.generations`: one message per generation published. */
export const MOD_DUST_GENERATIONS = defineTopic(DUST_AREA, GENERATIONS_TOPIC, GENERATIONS_MESSAGE);

/** A count of 1 or more, operational. */
const positive = z.int().min(1);

/** Per name of a table, a count of its records (groups for `paths` and `generation-paths`). */
const perTable = z
  .strictObject({ paths: positive.optional(), "first-coins": positive.optional(), "generation-paths": positive.optional() })
  .optional();

/**
 * The module's settings, every one operational: the module writes no row, so none changes what the database holds.
 * - `folder`: where its files live (`$HOME/.umbradb-data/mod-dust`, made if absent): a folder per ledger era,
 *   `era-<first block>`, with the era's files and its record. The folders of other eras are removed when an era's is
 *   opened. The folder is the module's own: a start is refused on one that holds anything but era folders, and each
 *   era's folder is checked as `mod-shielded`'s folder is (another module's record, or no record and anything else,
 *   refuses it).
 * - `startWithin`: how many heights behind the chain's head it starts (100). Before, every route answers `not-ready`.
 * - `windowHeights`: how many published heights it serves (20).
 * - `loadedHeights` and `recentCopies`: which copies of its tables stay in memory (3 and 3), as `mod-shielded`'s.
 * - `chunks`: per table, in records (groups for the two group tables), the step its shape changes by: a table is
 *   allocated for the next multiple of it above its records; about 6 months of Mainnet's growth by default. A part of
 *   the shape: instances behind one address use the same values.
 * - `margins`: per table, the records (or groups) left in the step at which its next tables start building in the
 *   background. It decides only how early they are built, never what is served.
 * - `answerBackends` and `deviceMemoryBudget`: the IPIR+SP add-on's answer backends to try, in order, and the bytes it
 *   may hold on a GPU, as `mod-shielded`'s (`ANSWER_BACKEND_SETTINGS`); the same as `mod-shielded`'s in one process.
 */
export const MOD_DUST_SETTINGS = z.object({
  folder: z.string().min(1).default(() => defaultFolder("mod-dust")).meta({ kind: "operational" }),
  startWithin: z.int().min(0).default(100).meta({ kind: "operational" }),
  windowHeights: positive.default(20).meta({ kind: "operational" }),
  loadedHeights: positive.default(3).meta({ kind: "operational" }),
  recentCopies: z.int().min(0).default(3).meta({ kind: "operational" }),
  chunks: perTable.meta({ kind: "operational" }),
  margins: perTable.meta({ kind: "operational" }),
  ...ANSWER_BACKEND_SETTINGS,
});

/** The settings as the module reads them. */
export type ModDustSettings = z.output<typeof MOD_DUST_SETTINGS>;

/** What {@link modDust} may be given besides the engine. */
export interface ModDustOptions {
  /** Where the module learns a height's ledger era: the helper it holds at `on-compute` by default; a test gives another. */
  readonly eras?: () => EraSource;
}

/** What the module keeps per process context. */
interface Held {
  readonly core: SyncModuleCore;
  readonly eras: EraSource;
}

/** The core and eras of each process context the module started in. */
const HELD = new WeakMap<ProcessContext, Held>();

function heldOf(p: ProcessContext): Held {
  const held = HELD.get(p);
  if (held === undefined) throw new Error("mod-dust: used with a process context its on-start-db did not see");
  return held;
}

/** A refusal of the table layer as the core's error: its status, headers and body carried as the HTTP hint. */
const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** `mod-dust`'s registry, for a submodule that requires it (from its `on-start-api` on). */
export function dustRegistryOf(p: ProcessContext): SubmoduleRegistry {
  const registry = p.items.get(MOD_DUST_REGISTRY_ITEM);
  if (!(registry instanceof SubmoduleRegistry) || registry.module !== MOD_DUST_ID) {
    throw new Error(`dustRegistryOf: the module does not require ${MOD_DUST_REGISTRY_ITEM}, whose process item it is`);
  }
  return registry;
}

/** Where the module's lines go: the console, as the module API gives a module no logger. */
const log = (line: string): void => console.warn(line);

/**
 * `mod-dust` over the tables' engine `engine` gives (the add-on's `load` for {@link MOD_DUST}), called with the handler
 * that logs the engine's warnings and the add-on's options of the module's answer-backend settings. The modules given
 * one engine function share one answer-backend setting.
 */
export function modDust(engine: (options: EngineOptions) => TableEngine, options: ModDustOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: MOD_DUST_ID,
    version: "0.10.0",
    requires: ["blocks", "chain-identity", "ledger-version", LEDGER_PARAMETERS_ITEM, "db"],
    provides: [{ name: MOD_DUST_REGISTRY_ITEM, lifetimes: ["process"] }],
    startsMidChain: true,
    configSchema: MOD_DUST_SETTINGS,
    migrations: [],
    topics: [MOD_DUST_GENERATIONS],
    points: {
      async "on-start-db"(p, w) {
        const settings = MOD_DUST_SETTINGS.parse(p.revisions.at(-1)?.settings ?? {});
        const genesis = await genesisOf(w);
        if (genesis === null) throw new Error("mod-dust: the chain's identity is not recorded");
        // Without the add-on built, this throws its message, naming the command that builds it: the process is refused.
        // So is a start whose answer-backend settings differ from those of the process's other sync module.
        const tables = moduleEngine(MOD_DUST_ID, settings, engine, log);
        await logBackends(MOD_DUST_ID, tables, log);
        const registry = new SubmoduleRegistry(MOD_DUST_ID);
        const eras = options.eras?.() ?? new HeldEras();
        const core = new SyncModuleCore({
          prefix: `/${DUST_AREA.name}`,
          module: MOD_DUST_ID,
          genesis,
          folder: settings.folder,
          // One folder per ledger era: a new era's files never empty the last era's.
          folderOf: (first) => eraFolder(settings.folder, first),
          engine: tables,
          registry,
          // The `process` items are read from `on-start-api` on: taken when the work first needs them.
          reads: { read: (body) => (p.items.get("db") as ReadSource).read(body) },
          chain: dustChainFacts(() => ledgerParameterReaderOf(p), eras),
          startWithin: settings.startWithin,
          windowHeights: settings.windowHeights,
          loadedHeights: settings.loadedHeights,
          recentCopies: settings.recentCopies,
          log,
          ...(settings.chunks === undefined ? {} : { chunks: settings.chunks }),
          ...(settings.margins === undefined ? {} : { margins: settings.margins }),
        });
        HELD.set(p, { core, eras });
        p.publish(MOD_DUST_REGISTRY_ITEM, registry);
      },
      async "on-start-api"(p, api) {
        const { core } = heldOf(p);
        // Every route of the module API answers inside a database read it is handed, and these six read nothing: the
        // state they answer from is the module's, in memory. A request holds one of the read pool's sessions (10, with
        // no setting today) for that moment only. A call gives it back before its answers are made, and is then bounded
        // by the add-on's answers in flight. A request that waits for the next height holds none: its read opens once
        // the wait is over.
        //
        // The height served is the module's, which publishes a height after its commit: the four routes that name a height
        // wait for that one.
        api.servedHeight(() => core.published().served.latest);
        api.binaryRoute({ ...manifestRoute(core, toError), area: DUST_AREA });
        api.binaryRoute({ ...heightManifestRoute(core, toError), area: DUST_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
        api.binaryRoute({ ...fileRoute(core, toError), area: DUST_AREA });
        api.binaryRoute({ ...heightFileRoute(core, toError), area: DUST_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
        api.binaryQueryRoute({ ...queryRoute(core.served, core.answerer, toError, afterRead), area: DUST_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
        api.binaryRoute({ ...masksRoute(core.served, core.masks, toError), area: DUST_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
      },
      async "on-finalized"(p, head, read) {
        heldOf(p).core.head(Number(head.height), read.height === null ? undefined : Number(read.height));
      },
      async "on-compute"(p, b, read) {
        await heldOf(p).eras.compute(b, read);
      },
      async "on-db-write"(p, b, _w, topics) {
        for (const message of heldOf(p).core.messagesFor(Number(b.height))) topics.emit(MOD_DUST_GENERATIONS, message);
      },
      async "on-after-db-write"(p, b) {
        heldOf(p).core.tell(Number(b.height));
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** The core of `mod-dust` in a process context, for its report and tests. */
export function dustCoreOf(p: ProcessContext): SyncModuleCore {
  return heldOf(p).core;
}

/** `mod-dust` over the server's IPIR+SP add-on, given the layer's `load` itself (see the module comment). */
export const MOD_DUST = modDust(load);
