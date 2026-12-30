/**
 * The `mod-shielded` module: private shielded sync. A module, off by default: a configuration enables it with
 * `MOD_SHIELDED.entry(...)` beside `core-ledger-state` and `core-ledger-parameters`, and its submodules
 * (`mod-shielded-commitments`, `mod-shielded-outputs`, `mod-shielded-nullifiers`, `mod-shielded-paths`) each with an
 * entry of their own.
 *
 * - **What it serves**: a generation at every height once it has started: the manifest (`GET /shielded/manifest`,
 *   `GET /shielded/<height>/manifest`), each public file (`GET /shielded/file/<name>`, and as of a height,
 *   `GET /shielded/<height>/file/<name>`), the IPIR+SP calls and masks of each table
 *   (`POST /shielded/<height>/query/<name>`, `GET /shielded/<height>/masks/…`) at every height of its window
 *   (the last `windowHeights` published since its start), and the topic `shielded.generations`. The client
 *   documents are `docs/private-sync/common/` and `docs/private-sync/shielded/`.
 * - **No submodule, no name.** The names come from its submodules, which require its `process` item
 *   `mod-shielded-registry` and register with it from their `on-start-api`. With none it publishes a manifest with no
 *   name at every height.
 * - **The work is behind the callbacks.** `on-after-db-write` tells the committed height and returns; the module's core
 *   (`src/private-sync/tables/module/`) starts once the height is within `startWithin` of the head `on-finalized`
 *   announced, then publishes every height in order in a read of its own (the `db` item). `on-db-write` emits the
 *   messages of the generations published since, which leave the core's queue once that block has committed. It writes no table and has no migration: its state is its folder of
 *   files and its tables in memory, built again at each start.
 * - **The add-on.** At `on-start-db` it loads the IPIR+SP add-on (`npm run build:native`); without it the process is
 *   refused with the add-on's message. {@link modShielded} takes the engine function, so a test passes another. Its
 *   settings `answerBackends` and `deviceMemoryBudget` reach the add-on's `load` (`backends`, `memoryBudget`); without
 *   them it passes neither, and the add-on's defaults hold (`cuda,metal,wgpu,cpu`, no budget). The add-on has one
 *   setting a process: a start whose values differ from those `mod-dust` started with in the same process is refused,
 *   naming both (`MOD_SHIELDED` and `MOD_DUST` are both given the layer's `load`, so they share one setting). It logs
 *   the add-on's report of its answer backends once (the backend picked, a backend that failed its probe), and each
 *   warning the add-on gives (a table's GPU that failed, the CPU answering), with the module's prefix.
 * - **Requires** `blocks` (a block's hash and time), `chain-identity` (the genesis hash; a database whose first height is
 *   not 0 is refused, the date map starting at genesis), `ledger-parameters` (`globalTtl`) and `db`. It starts mid-chain:
 *   added to a database synced from 0, it reads what the core stored.
 */

import { SHIELDED_AREA } from "../../modules/areas.js";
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
import { chainIdentity, shieldedChainFacts } from "./chain.js";

/** The module's id. */
export const MOD_SHIELDED_ID = "mod-shielded";

/** The `process` item its submodules require and register with: a `SubmoduleRegistry` of `mod-shielded`. */
export const MOD_SHIELDED_REGISTRY_ITEM = "mod-shielded-registry";

/** The topic `shielded.generations`: one message per generation published. */
export const MOD_SHIELDED_GENERATIONS = defineTopic(SHIELDED_AREA, GENERATIONS_TOPIC, GENERATIONS_MESSAGE);

/** A count of 1 or more, operational. */
const positive = z.int().min(1);

/** Per name of a table, a count of its records (groups for `paths`). */
const perTable = z
  .strictObject({ commitments: positive.optional(), nullifiers: positive.optional(), paths: positive.optional() })
  .optional();

/**
 * The module's settings, every one operational: the module writes no row, so none changes what the database holds.
 * - `folder`: where its files and its record live (`$HOME/.umbradb-data/mod-shielded`, made if absent), the module's
 *   own: a start removes only what the module owns there, and is refused on a folder that holds another module's record,
 *   or no record and anything else. Sized at about 360 MB for 10 million outputs.
 * - `startWithin`: how many heights behind the chain's head it starts (100). Before, every route answers `not-ready`.
 * - `windowHeights`: how many published heights it serves (20): its tables answer each of them as they were, its
 *   manifests are kept, and each public file keeps their states.
 * - `loadedHeights`: how many of the latest heights have their copies of the tables always in memory (3). It decides
 *   memory and speed, never what is served.
 * - `recentCopies`: how many copies of older heights stay in memory for each 2,048 columns of each table, the most
 *   recently used (3). A call that needs another waits until it is made again. Memory and speed too: one is at most
 *   34 MB.
 * - `chunks`: per table, in records (groups for `paths`), the step its shape changes by: a table is allocated for the
 *   next multiple of it above its records; about 6 months of Mainnet's growth by default. A part of the shape:
 *   instances behind one address use the same values.
 * - `margins`: per table, the records (or groups) left in the step at which its next tables start building in the
 *   background. It decides only how early they are built, never what is served.
 * - `answerBackends` and `deviceMemoryBudget`: the IPIR+SP add-on's answer backends to try, in order (`cuda`, `metal`,
 *   `wgpu`, `cpu`, each once), and the bytes it may hold on a GPU (`ANSWER_BACKEND_SETTINGS`); the add-on's defaults
 *   without them. The same as `mod-dust`'s in one process.
 */
export const MOD_SHIELDED_SETTINGS = z.object({
  folder: z.string().min(1).default(() => defaultFolder("mod-shielded")).meta({ kind: "operational" }),
  startWithin: z.int().min(0).default(100).meta({ kind: "operational" }),
  windowHeights: positive.default(20).meta({ kind: "operational" }),
  loadedHeights: positive.default(3).meta({ kind: "operational" }),
  recentCopies: z.int().min(0).default(3).meta({ kind: "operational" }),
  chunks: perTable.meta({ kind: "operational" }),
  margins: perTable.meta({ kind: "operational" }),
  ...ANSWER_BACKEND_SETTINGS,
});

/** The settings as the module reads them. */
export type ModShieldedSettings = z.output<typeof MOD_SHIELDED_SETTINGS>;

/** The core of each process context the module started in. */
const CORES = new WeakMap<ProcessContext, SyncModuleCore>();

function coreOf(p: ProcessContext): SyncModuleCore {
  const core = CORES.get(p);
  if (core === undefined) throw new Error("mod-shielded: used with a process context its on-start-db did not see");
  return core;
}

/** A refusal of the table layer as the core's error: its status, headers and body carried as the HTTP hint. */
const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** `mod-shielded`'s registry, for a submodule that requires it (from its `on-start-api` on). */
export function shieldedRegistryOf(p: ProcessContext): SubmoduleRegistry {
  const registry = p.items.get(MOD_SHIELDED_REGISTRY_ITEM);
  if (!(registry instanceof SubmoduleRegistry)) {
    throw new Error(`shieldedRegistryOf: the module does not require ${MOD_SHIELDED_REGISTRY_ITEM}, whose process item it is`);
  }
  return registry;
}

/** Where the module's lines go: the console, as the module API gives a module no logger. */
const log = (line: string): void => console.warn(line);

/**
 * `mod-shielded` over the tables' engine `engine` gives (the add-on's `load` for {@link MOD_SHIELDED}), called with the
 * handler that logs the engine's warnings and the add-on's options of the module's answer-backend settings. The
 * modules given one engine function share one answer-backend setting.
 */
export function modShielded(engine: (options: EngineOptions) => TableEngine): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: MOD_SHIELDED_ID,
    version: "0.10.0",
    requires: ["blocks", "chain-identity", LEDGER_PARAMETERS_ITEM, "db"],
    provides: [{ name: MOD_SHIELDED_REGISTRY_ITEM, lifetimes: ["process"] }],
    startsMidChain: true,
    configSchema: MOD_SHIELDED_SETTINGS,
    migrations: [],
    topics: [MOD_SHIELDED_GENERATIONS],
    points: {
      async "on-start-db"(p, w) {
        const settings = MOD_SHIELDED_SETTINGS.parse(p.revisions.at(-1)?.settings ?? {});
        const identity = await chainIdentity(w);
        if (identity === null) throw new Error("mod-shielded: the chain's identity is not recorded");
        if (identity.start !== 0) {
          throw new Error(
            `mod-shielded needs every block from genesis (its date map starts there), and this database's first height is ${identity.start}: ` +
              "sync a database from height 0 to serve it",
          );
        }
        // Without the add-on built, this throws its message, naming the command that builds it: the process is refused.
        // So is a start whose answer-backend settings differ from those of the process's other sync module.
        const tables = moduleEngine(MOD_SHIELDED_ID, settings, engine, log);
        await logBackends(MOD_SHIELDED_ID, tables, log);
        const registry = new SubmoduleRegistry("mod-shielded");
        const core = new SyncModuleCore({
          prefix: `/${SHIELDED_AREA.name}`,
          module: "mod-shielded",
          genesis: identity.genesis,
          folder: settings.folder,
          engine: tables,
          registry,
          // The `process` items are read from `on-start-api` on: taken when the work first needs them.
          reads: { read: (body) => (p.items.get("db") as ReadSource).read(body) },
          chain: shieldedChainFacts(() => ledgerParameterReaderOf(p)),
          startWithin: settings.startWithin,
          windowHeights: settings.windowHeights,
          loadedHeights: settings.loadedHeights,
          recentCopies: settings.recentCopies,
          log,
          ...(settings.chunks === undefined ? {} : { chunks: settings.chunks }),
          ...(settings.margins === undefined ? {} : { margins: settings.margins }),
        });
        CORES.set(p, core);
        p.publish(MOD_SHIELDED_REGISTRY_ITEM, registry);
      },
      async "on-start-api"(p, api) {
        const core = coreOf(p);
        // Every route of the module API answers inside a database read it is handed, and these six read nothing: the
        // state they answer from is the module's, in memory. A request holds one of the read pool's sessions (10, with
        // no setting today) for that moment only. A call gives it back before its answers are made, and is then bounded
        // by the add-on's answers in flight. A request that waits for the next height holds none: its read opens once
        // the wait is over.
        //
        // The height served is the module's, which publishes a height after its commit: the four routes that name a height
        // wait for that one.
        api.servedHeight(() => core.published().served.latest);
        api.binaryRoute({ ...manifestRoute(core, toError), area: SHIELDED_AREA });
        api.binaryRoute({ ...heightManifestRoute(core, toError), area: SHIELDED_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
        api.binaryRoute({ ...fileRoute(core, toError), area: SHIELDED_AREA });
        api.binaryRoute({ ...heightFileRoute(core, toError), area: SHIELDED_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
        api.binaryQueryRoute({ ...queryRoute(core.served, core.answerer, toError, afterRead), area: SHIELDED_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
        api.binaryRoute({ ...masksRoute(core.served, core.masks, toError), area: SHIELDED_AREA, middleware: [waitForHeight(({ input }) => input.height)] });
      },
      async "on-finalized"(p, head, read) {
        coreOf(p).head(Number(head.height), read.height === null ? undefined : Number(read.height));
      },
      async "on-db-write"(p, b, _w, topics) {
        for (const message of coreOf(p).messagesFor(Number(b.height))) topics.emit(MOD_SHIELDED_GENERATIONS, message);
      },
      async "on-after-db-write"(p, b) {
        coreOf(p).tell(Number(b.height));
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** The core of `mod-shielded` in a process context, for its report and tests. */
export function shieldedCoreOf(p: ProcessContext): SyncModuleCore {
  return coreOf(p);
}

/** `mod-shielded` over the server's IPIR+SP add-on, given the layer's `load` itself (see the module comment). */
export const MOD_SHIELDED = modShielded(load);
