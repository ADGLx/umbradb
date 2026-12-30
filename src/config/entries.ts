/**
 * The configuration's builders and types. A process's configuration is one flat list of entries, one per revision of
 * the core or of a module. Each entry is `{ id, start, stop?, version, config }`, with heights as numbers, since the
 * file is plain data.
 *
 * The configuration file default-exports `defineConfig({ entries: [ … ] })`. It writes each entry with a builder that
 * fills the entry's identity and version from the build, so neither can be mistyped:
 *
 * - {@link coreEntry}: fills the id `core` and the build's core version (`./build.ts`); its `config` is typed as the
 *   core settings table;
 * - a module's `entry`, which `defineModule` gives every declaration (`../modules/declaration.ts`, built here by
 *   {@link moduleEntryBuilder}): fills the id and version from the declaration; its `config` is typed by the module's
 *   settings schema (`z.input` of its `configSchema`, so fields with defaults may be left out);
 * - {@link versionEntry}: for a revision whose version this build does not carry. That is either an earlier revision,
 *   already in the history, with the `config` recorded for it, or a later one being scheduled, without a `config`
 *.
 *
 * The builders return plain data. They copy the given fields into a new entry, leave out each of the entry's own
 * fields that is absent or `undefined` (which is not plain data), and pass the `config` object itself through. They
 * check nothing else: types are gone at run time, so the loader checks the plain data (`./load.ts`) and startup
 * validates every entry (`./validate.ts`). That is why a property a builder does not know, given without types, is
 * passed through to be rejected there, while the identity and version always come from the build.
 */

import type { DatabasePartsInput } from "./database-parts.js";
import type { z } from "zod";
import type { ModuleDeclaration } from "../modules/declaration.js";
import { buildCoreVersion, type CoreVersion, type LedgerName } from "./build.js";
import type { PlainObject } from "./plain-data.js";

/** The id of the core's own entries. No module may have it (`../modules/validation.ts`). */
export const CORE_ENTRY_ID = "core";

/** A network the core knows, or `custom` (then `genesisHash` is required, `./core-settings.ts`). */
export type Network = "mainnet" | "preprod" | "preview" | "stagenet" | "undeployed" | "custom";

/** A row of the ledger version table: `spec_version` from `specVersionMin` to `specVersionMax` → `ledger`. */
export type LedgerTableRow = {
  readonly specVersionMin: number;
  readonly specVersionMax: number;
  readonly ledger: LedgerName;
};

/** A pin of the ledger version table: the first block of a runtime, its hash and its `MNSV` version. */
export type LedgerPin = { readonly height: number; readonly hash: string; readonly specVersion: number };

/** The `core` entry's `ledgerTable`: rows and pins added to, or replacing, the built-in table. */
export type LedgerTable = { readonly rows?: readonly LedgerTableRow[]; readonly pins?: readonly LedgerPin[] };

/** Where each ledger version's packages come from; `vendored` when absent. */
export type LedgerSources = { readonly [ledger in LedgerName]?: "vendored" | "released" };

/** The process's listeners, each a `host:port` address. */
export type Listen = { readonly api?: string; readonly admin?: string };

/**
 * The `core` entry's `config`. Each field's kind, default and validation come from the schema (`./core-settings.ts`);
 * `test/config/core-settings.test.ts` checks that its input type equals this.
 */
export type CoreSettings = {
  /** The node's WebSocket URL. */
  readonly node: string;
  readonly network: Network;
  readonly genesisHash?: string;
  readonly ledgerTable?: LedgerTable;
  readonly ledgerSources?: LedgerSources;
  readonly sweep?: "on" | "off";
  readonly retainStates?: number;
  /** The database's parts, never a connection string. */
  readonly database: DatabasePartsInput;
  readonly listen?: Listen;
  readonly tipCap?: number;
  readonly prefetchWindow?: number;
  /**
   * How often `core-ledger-state` compares its ledger state root with the node's: at block 0, at every multiple of it,
   * at each run's first height and at each ledger or runtime change; a whole number of at least 1 (600; 1 for every
   * height).
   */
  readonly ledgerRootInterval?: number;
  /**
   * How many prefetched blocks' node calls go to the node in one JSON-RPC batch frame: the prefetch begins blocks in
   * groups of this many and the node client sends the calls made together as one batch; a whole number of at least 1
   * (8; 1 sends every call in a frame of its own).
   */
  readonly nodeBatchBlocks?: number;
  readonly backoffCeilingMs?: number;
  /** A file path. */
  readonly backupAtStop?: string;
  /** A file path: SIGUSR2 writes a backup there at the loop's next pause. */
  readonly backupOnSignal?: string;
  readonly livenessTimeoutMs?: number;
  /** A whole number from 1 to 2,147,483,647 (`./core-settings.ts`). */
  readonly apiReadTimeoutMs?: number;
  /**
   * How long a route may take to finish its answer once its read ended, in milliseconds: a whole number from 1 to
   * 2,147,483,647 (20,000). Past it the answer is 504 `query-timeout`.
   */
  readonly apiFinishTimeoutMs?: number;
  /**
   * How long the module API holds a request for exactly the next height, in milliseconds, until that height is served,
   * on the routes that wait for it (private sync's): a whole number from 0 to 20,000 (10,000; 0 holds none, and such a
   * request is refused at once).
   */
  readonly apiNextHeightWaitMs?: number;
  /**
   * The most heights one answer of a route that serves a range of heights covers: a whole number of at least 1
   * (1,000). Every route handler gets it in its context (`range.heights`).
   */
  readonly apiRangeHeights?: number;
  /**
   * The size in bytes after which an answer of a route that serves a range of heights stops: the answer ends after the
   * block with which its written length reaches it, and always holds one block; a whole number of at least 65,536
   * (16,777,216). Every route handler gets it in its context (`range.bytes`).
   */
  readonly apiRangeBytes?: number;
  /**
   * The module API's documentation (`off`): `spec` serves `/openapi.json` and `/asyncapi.json`, `ui` also Swagger UI at
   * `/docs` and AsyncAPI's renderer at `/docs/events`.
   */
  readonly apiDocs?: "off" | "spec" | "ui";
  /**
   * The origins whose pages the module API's listener answers cross-origin: `"*"` for any, or a list of origins as a
   * browser sends them in `Origin` (`https://wallet.example`, `http://localhost:5173`). None unless given.
   */
  readonly apiCorsOrigins?: "*" | readonly string[];
  readonly slowBlockMs?: number;
  readonly followingThreshold?: number;
  readonly readinessLag?: number;
  /** The durability probe's override, passed to `openPostgres`. */
  readonly fullPageWritesOffAllowed?: boolean;
  readonly developmentOptIn?: boolean;
  /**
   * `core-ledger-state`'s copy of the counts and child lists its reclamation reads: the keys it holds at most of each
   * (100,000; 0 for no copy), and `verify`, which also reads every key it answers and halts on a difference. The copy
   * equals the tables given tables undamaged when the process started and written by this process only.
   */
  readonly reclamationCache?: { readonly keys?: number; readonly verify?: boolean };
  /**
   * The bytes of stored ledger nodes the ledger worker keeps in memory at most (201,326,592, which is 192 MiB; 0 for no
   * cache). Less memory costs more reads of the database.
   */
  readonly ledgerNodeCacheBytes?: number;
};

/** Any entry's `config`, as the configuration holds it. */
export type EntryConfig = { readonly [field: string]: unknown };

/** An entry: one revision of the core or of a module. */
export type Entry = {
  /** `core`, or a module's id. */
  readonly id: string;
  readonly start: number;
  /** The last height this revision covers. */
  readonly stop?: number;
  /** A module's semver version, or for `core` the core version. */
  readonly version: string | CoreVersion;
  /** Required, except for a scheduled `versionEntry`. */
  readonly config?: EntryConfig;
};

/** A process's configuration: the configuration file's default export. */
export type UmbraConfig = {
  readonly entries: readonly Entry[];
  /** A recorded history file (`umbradb restore`, `umbradb history export`), relative to the configuration file. */
  readonly history?: string;
};

/** The heights every builder takes. */
export type EntryHeights = { readonly start: number; readonly stop?: number };

/** What {@link coreEntry} takes. */
export type CoreEntryInput = EntryHeights & { readonly config: CoreSettings };

/** A `core` entry, as {@link coreEntry} returns it. */
export type CoreEntry = EntryHeights & {
  readonly id: typeof CORE_ENTRY_ID;
  readonly version: CoreVersion;
  readonly config: CoreSettings;
};

/** A module's settings as a configuration writes them: the input of its settings schema (defaults may be left out). */
export type ModuleSettings<D extends ModuleDeclaration> = z.input<D["configSchema"]>;

/** What a module's `entry` builder takes. */
export type ModuleEntryInput<D extends ModuleDeclaration> = EntryHeights & { readonly config: ModuleSettings<D> };

/** A module's entry, as its `entry` builder returns it. */
export type ModuleEntry<D extends ModuleDeclaration> = EntryHeights & {
  readonly id: D["id"];
  readonly version: string;
  readonly config: ModuleSettings<D>;
};

/** A module's `entry` builder: fills the id and the version from the declaration. */
export type EntryBuilder<D extends ModuleDeclaration> = (entry: ModuleEntryInput<D>) => ModuleEntry<D>;

/** The version a `versionEntry` names: the core version for `core`, a semver version for a module. */
export type VersionOf<I extends string> = I extends typeof CORE_ENTRY_ID ? CoreVersion : string;

/** What {@link versionEntry} takes. */
export type VersionEntryInput<I extends string> = EntryHeights & {
  readonly id: I;
  readonly version: VersionOf<I>;
  /** The data recorded for an earlier revision; absent for a scheduled one. Typed loosely, as plain data. */
  readonly config?: PlainObject;
};

/** A revision whose version this build does not carry, as {@link versionEntry} returns it. */
export type VersionEntry<I extends string> = EntryHeights & {
  readonly id: I;
  readonly version: VersionOf<I>;
  readonly config?: PlainObject;
};

/** The configuration a file default-exports: returns `config` itself. */
export function defineConfig(config: UmbraConfig): UmbraConfig {
  return config;
}

/**
 * Builds a new entry. It starts with whatever `given` holds besides the builder's own fields, so that startup rejects
 * what a builder does not know (`./validate.ts`). Then come `id`, `start`, `stop`, `version` and `config`, each left
 * out when it is `undefined`: an absent `stop`, a scheduled revision's `config`, or a field missing from a call made
 * without types (which startup then reports as missing). The id and the version are the builder's, whatever `given`
 * says.
 */
function entryOf(id: unknown, version: unknown, given: object): Record<string, unknown> {
  const { id: _id, start, stop, version: _version, config, ...rest } = given as Record<string, unknown>;
  const own = Object.entries({ id, start, stop, version, config }).filter(([, value]) => value !== undefined);
  return { ...rest, ...Object.fromEntries(own) };
}

/** The `core` entry of one revision of the core: fills the id `core` and the build's core version. */
export function coreEntry(entry: CoreEntryInput): CoreEntry {
  return entryOf(CORE_ENTRY_ID, buildCoreVersion(), entry) as CoreEntry;
}

/**
 * An entry for a revision whose version this build does not carry. It is either an earlier revision already in the
 * history, with its recorded `config` (compared with the record), or a later one being scheduled, without a `config`
 * (only its id, start, stop and version are recorded). For `core`, `version` is a core version.
 */
export function versionEntry<const I extends string>(entry: VersionEntryInput<I>): VersionEntry<I> {
  return entryOf(entry.id, entry.version, entry) as VersionEntry<I>;
}

/**
 * The `entry` builder of `declaration`, which `defineModule` adds to it. Each entry's id and version are the
 * declaration's, read when the entry is built.
 */
export function moduleEntryBuilder<D extends ModuleDeclaration>(declaration: D): EntryBuilder<D> {
  return (entry) => entryOf(declaration.id, declaration.version, entry) as ModuleEntry<D>;
}
