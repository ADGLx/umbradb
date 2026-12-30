/**
 * The module declaration. A module is a TypeScript package that exports a {@link ModuleDeclaration}; the host program
 * imports it, and nothing loads a module by name at run time. Module ids and item names follow the name pattern of
 * `src/db/roles.ts`.
 *
 * {@link defineModule} is the module author's entry point. It returns the declaration it is given, adds a typed `entry`
 * builder for the module's configuration as a hidden property, and its type rejects a callback under a name that is
 * not a point, even when the declaration is built first and passed in later (`Partial<PointCallbacks>` alone would
 * accept it). Startup checks every declaration again without relying on types (`./validation.ts`), so a module written
 * in JavaScript or built at run time is held to the same rules.
 *
 * Each callback's arguments depend on its point. The database handles come from the database API (`src/db/api.ts`);
 * the contexts, the item sink and the API registry are declared here and built by the runner.
 */

import type { LedgerTask } from "../ledger/types.js";
import type { z } from "zod";
import { type EntryBuilder, moduleEntryBuilder } from "../config/entries.js";
import type { BlockWriteHandle, ReadHandle, RequestWrites, SchemaWriteHandle } from "../db/api.js";
import type { TableIndexParam } from "../db/table-indexes.js";
import type { ContentFunction } from "../determinism/contents-hash.js";
import type { BinaryQueryRoute, BinaryRoute, Route } from "./route.js";
import type { Topic, TopicSink } from "./topic.js";

/** The points: the runner's steps where module callbacks attach, in the order the runner reaches them. */
export const POINTS = Object.freeze([
  "on-start-db",
  "on-start-api",
  "on-best-block",
  "on-fetch",
  "on-parse",
  "on-rollback",
  "on-finalized",
  "on-start-height",
  "on-compute",
  "on-db-write",
  "on-settle",
  "on-after-db-write",
  "on-stop-height",
] as const);

/** A point's name. */
export type PointName = (typeof POINTS)[number];

/** How long an item lives: set once per process, valid while one block is processed, or stored in tables. */
export const LIFETIMES = Object.freeze(["process", "block", "table"] as const);

/** One lifetime of an item. */
export type Lifetime = (typeof LIFETIMES)[number];

/** A `table` item's kind: rows are only appended, or may also be changed. */
export const TABLE_KINDS = Object.freeze(["append-only", "mutable"] as const);

/** A settings field's kind: recorded in the configuration history, not recorded, or secret and never shown. */
export const FIELD_KINDS = Object.freeze(["data", "operational", "secret"] as const);

/** One settings field's kind. */
export type FieldKind = (typeof FIELD_KINDS)[number];

/**
 * A module's settings schema: a zod 4 object schema in which every field carries `kind: FieldKind` in its metadata.
 * Put `.meta({ kind })` on the field's outermost schema, after `.default()` or `.optional()`. Heights are integers;
 * byte values are hex strings.
 */
export type FieldSchema = z.ZodObject;

/** A migration. Its checksum is the SHA-256 of its `sql` as UTF-8, and it runs in its own transaction. */
export interface Migration {
  id: string;
  sql: string;
}

/**
 * Tables of a `table` item that take part in the contents hash by what they hold rather than by their bytes, and the
 * function that gives it (`src/determinism/contents-hash.ts`). They are not captured or digested per block; they stay
 * deterministic, so the column rules and the `TRUNCATE` guard apply to them. Only UmbraDB's own backbone parts and
 * core modules declare them: a user module that does is refused (`invalid-declaration`), since its tables are hashed
 * by their rows.
 */
export interface ContentDefinition {
  /** Some of the item's tables, at least one. */
  tables: string[];
  /** Their content, read from the snapshot the contents hash reads. */
  content: ContentFunction;
}

/** Where a `table` item's data lives: its schema, its tables and their kind. */
export interface TableDeclaration {
  /** The module's id with `-` replaced by `_`; for a shared item, the item's name with `-` replaced by `_`. */
  schema: string;
  tables: string[];
  kind: (typeof TABLE_KINDS)[number];
  /**
   * `false` exempts the item's tables from the determinism rules, for data that does not follow from the chain alone.
   * Tables are deterministic by default, so `false` is the only value allowed here.
   */
  deterministic?: false;
  /** The item's content-defined tables ({@link ContentDefinition}): UmbraDB's own parts only. */
  contentDefined?: ContentDefinition;
}

/** An item a module provides. */
export interface ItemDeclaration {
  /** A plain noun such as "chain-events", matching the name pattern of `src/db/roles.ts`. */
  name: string;
  /** One or more. */
  lifetimes: Lifetime[];
  /** Required when `lifetimes` holds `table`, and only then. */
  table?: TableDeclaration;
}

/**
 * An index on a table of an item the module requires or may use. UmbraDB builds it as the table's owner, names it, and
 * shares it with every module declaring the same one (`src/db/table-indexes.ts`); on a `mayUse` item, only while a
 * module provides the item.
 */
export interface TableIndexDeclaration {
  /** A `table` item the module requires or may use. */
  item: string;
  /** One of the item's tables. */
  table: string;
  /** The indexed columns, in order. */
  columns: string[];
  /** A partial index's condition over the table's columns, built-in functions only; `$1`, `$2`, … take `params`. */
  where?: string;
  params?: TableIndexParam[];
}

/** A module: what it requires and provides, its settings, migrations and callbacks. */
export interface ModuleDeclaration {
  /**
   * Unique, and matching the name pattern of `src/db/roles.ts`. A user module's id may not start with "core-" or "on-".
   */
  id: string;
  /** A semver version, recorded in the configuration history. */
  version: string;
  /** The names of the items it needs: at least one, except for backbone parts, which may need none. */
  requires: string[];
  /**
   * Items it reads only when some part provides them. Where a provider is active the item counts as required; where
   * none is, startup accepts the module and the item is absent (no process item, no table to read).
   */
  mayUse?: string[];
  provides: ItemDeclaration[];
  /** Whether the module can start at a height after genesis, without the blocks before it. */
  startsMidChain: boolean;
  /**
   * The latest height a new database with this module starts at, per network: a module whose rows must cover the
   * chain from some height (for example from the network's first block with contract logs) names it here, and a
   * configuration whose database would start above it starts there instead (the entries starting with the database
   * move with it). Networks it does not name are unaffected.
   */
  latestStarts?: Readonly<Record<string, number>>;
  /** The module runs only when development modules are explicitly enabled. */
  developmentOnly?: boolean;
  /** The module's settings; every field is marked data, operational or secret. */
  configSchema: FieldSchema;
  /** Applied in order and never undone; each is checksummed, and a new version keeps all earlier ones. */
  migrations: Migration[];
  /** True when this version may only run on a database that no other version of the module has written. */
  requiresResync?: boolean;
  /**
   * Functions the ledger worker runs on each block's native parsed objects. Each result becomes a `block` item of the
   * module, named after the task. A module with ledger tasks requires `block-parsed`, and also `ledger-state` if any
   * task declares `needsState`.
   */
  ledgerTasks?: readonly LedgerTask[];
  /** The topics the module publishes to from `on-db-write` (`./topic.ts`). */
  topics?: readonly Topic[];
  /** Indexes it needs on tables of items it requires or may use. */
  tableIndexes?: readonly TableIndexDeclaration[];
  points: Partial<PointCallbacks>;
}

/** Every item a module may read: `requires`, then `mayUse`. */
export function requirementsOf(declaration: Pick<ModuleDeclaration, "requires" | "mayUse">): readonly string[] {
  const optional = declaration.mayUse ?? [];
  return optional.length === 0 ? declaration.requires : [...declaration.requires, ...optional];
}

/** One revision of the calling module's configuration entry: its heights, version and settings. */
export interface Revision {
  start: bigint;
  stop: bigint | null;
  version: string;
  settings: Readonly<Record<string, unknown>>;
}

/** What every callback of a module receives. */
export interface ProcessContext {
  /** The `process` items: `config`, `node-client` (core modules only), `db` (read-only) and `ledger-table`. */
  items: ReadonlyMap<string, unknown>;
  /** The calling module's revisions, in start order. */
  revisions: readonly Revision[];
  /** Publishes a `process` item the module provides. Call it once, from `on-start-db`. */
  publish(item: string, value: unknown): void;
  /** Whether some part this process may run provides `item`: how a module tells whether a `mayUse` item is there. */
  provided(item: string): boolean;
}

/** A block header from the block source: either announced as the best block, or dropped in a rollback. */
export interface BlockHeader {
  height: bigint;
  hash: Uint8Array;
  parentHash: Uint8Array;
}

/** What a callback receives for the block at one height. */
export interface BlockContext {
  height: bigint;
  hash: Uint8Array;
  parentHash: Uint8Array;
  /** This block's `block` items. */
  items: ReadonlyMap<string, unknown>;
  /** The settings of the calling module's revision that covers this height. */
  settings: Readonly<Record<string, unknown>>;
  /** Whether the module with this id has an entry covering this height. */
  active: (moduleId: string) => boolean;
  /**
   * Whether the module must read the block before this one from the database again, instead of what it kept in memory
   * of it. False when the block before was committed by this process with no failure between, and nothing else wrote
   * the database since but the module's own API requests (tables declared `deterministic: false` only): its `COMMIT`
   * answered in the same run of processing and the writer still has the session that committed it when this context
   * is made (so it held the writer lock all along, and no other writer can have changed a row), so what a module kept
   * in memory of it is what the database holds. True at a run's first height (a start, any retry), for a height
   * processed again after a failure, for the height after one whose `COMMIT` lost its answer, at the re-delivery after
   * a restart, from the first context made after the writer's session was replaced (on PostgreSQL, a connection lost
   * while idle, also during the block's own callbacks), and always at `on-fetch` and `on-parse`, which may run before
   * the block before committed. A block some of whose callbacks were told false and whose transaction then finds the
   * writer's session replaced is not written: that attempt fails, retryable, and the block is made again with
   * `refetch` true. It may be true at any block: a module that keeps the block before in memory reads it from the
   * database then.
   */
  refetch: boolean;
}

/**
 * The heights `on-settle` settles: a run of consecutive heights from `first` to `last`, both included (`first <= last`).
 * The engine chooses the runs. They follow one another without a gap, each `first` the last run's `last + 1`, so every
 * processed height is in exactly one run. After a failure that rolled the transaction back, its heights are processed
 * again and are in a run again. A module must accept a run of any length.
 */
export interface BlockRun {
  readonly first: bigint;
  readonly last: bigint;
}

/** Where a module puts each `block` item it provides, once per block. */
export interface ItemSink {
  put(item: string, value: unknown): void;
}

/**
 * The request headers the module API passes to a handler: `Accept-Encoding`, `Range`, `If-Match`, `If-None-Match` and
 * `If-Range` only.
 */
export interface RequestHeaders {
  readonly acceptEncoding?: string;
  readonly range?: string;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: string;
  readonly ifRange?: string;
}

/** Where `on-start-api` registers the module's routes and raw HTTP handlers. */
export interface ApiRegistry {
  /**
   * Registers a route (`./route.ts`): a named operation with an input and an output schema and no transport. The core
   * serves it under `/<area>` over HTTP, and over any transport added later. The way to write an API.
   */
  route<I extends z.ZodType, O extends z.ZodType>(route: Route<I, O>): void;
  /** Registers a binary route (`./route.ts`): a route that answers a file's bytes, whole or a byte range. */
  binaryRoute<I extends z.ZodType, J extends z.ZodType>(route: BinaryRoute<I, J>): void;
  /**
   * Registers a binary query route (`./route.ts`): a `POST` whose body is bytes, up to the route's own limit, answered
   * with bytes.
   */
  binaryQueryRoute<I extends z.ZodType>(route: BinaryQueryRoute<I>): void;
  /**
   * Says once, for all the module's routes, which height they serve: `read` gives the newest one now, from memory, or
   * nothing while they serve none. For a module that serves a height some time after its commit; without it, the height
   * served is the last committed one. What a middleware waits for (`waitForHeight`, `./middleware.ts`).
   */
  servedHeight(read: () => number | bigint | null | undefined): void;
  /**
   * Registers a raw HTTP handler at `path` as given: for what is HTTP by nature (a GraphQL endpoint, a file). The
   * module owns its path, status and headers, and no other transport serves it.
   */
  http(
    method: "GET" | "POST",
    path: string,
    handler: (
      req: { params: Record<string, string>; body: unknown; headers?: RequestHeaders },
      read: ReadHandle,
      writes: RequestWrites,
    ) => Promise<{ status: number; headers?: Record<string, string>; body: unknown }>,
  ): void;
}

/**
 * The callbacks a module may register, one per point. The read handles see the database at these heights:
 * `on-finalized` at the cursor, `on-start-height` at h − 1, and `on-stop-height` at h. `on-fetch` gets no read handle.
 *
 * `on-settle` gets no block context: it is called for a run of heights ({@link BlockRun}), inside the transaction that
 * holds the run's last block, after every `on-db-write` of that block and before its `COMMIT`, with a block write
 * handle of that transaction. Its tables must not depend on where the engine cut the runs: `on-settle` of a..c leaves
 * the tables `on-settle` of a..b then of b + 1..c leaves.
 */
export interface PointCallbacks {
  "on-start-db"(p: ProcessContext, w: SchemaWriteHandle): Promise<void>;
  "on-start-api"(p: ProcessContext, api: ApiRegistry): Promise<void>;
  "on-best-block"(p: ProcessContext, header: BlockHeader): Promise<void>;
  "on-fetch"(p: ProcessContext, b: BlockContext, out: ItemSink): Promise<void>;
  "on-parse"(p: ProcessContext, b: BlockContext, out: ItemSink): Promise<void>;
  "on-rollback"(p: ProcessContext, dropped: BlockHeader[]): Promise<void>;
  "on-finalized"(p: ProcessContext, head: { height: bigint; hash: Uint8Array }, read: ReadHandle): Promise<void>;
  "on-start-height"(p: ProcessContext, e: { entryId: string; height: bigint }, read: ReadHandle): Promise<void>;
  "on-compute"(p: ProcessContext, b: BlockContext, read: ReadHandle, out: ItemSink): Promise<void>;
  "on-db-write"(p: ProcessContext, b: BlockContext, w: BlockWriteHandle, topics: TopicSink): Promise<void>;
  "on-settle"(p: ProcessContext, run: BlockRun, w: BlockWriteHandle): Promise<void>;
  "on-after-db-write"(p: ProcessContext, b: BlockContext, read: ReadHandle): Promise<void>;
  "on-stop-height"(p: ProcessContext, e: { entryId: string; height: bigint }, read: ReadHandle): Promise<void>;
}

/**
 * The part of {@link defineModule}'s parameter that refuses a callback under a name that is not a point: each such
 * name must hold a value of a type no callback has, whose name is the compiler's message.
 */
export type KnownPointsOnly<D extends ModuleDeclaration> = {
  readonly points: {
    readonly [K in Exclude<keyof D["points"], PointName>]: `${K & string} is not a point name (unknown-point)`;
  };
};

/** What `defineModule` returns: the same declaration, with its `entry` builder added. */
export type DefinedModule<D extends ModuleDeclaration> = D & {
  /**
   * Builds the module's configuration entry for one revision: `{ id, start, stop?, version, config }`. The id and
   * version come from the declaration, and `config` is typed by the module's settings schema. A module package exports
   * this builder.
   */
  readonly entry: EntryBuilder<D>;
};

/**
 * Declares a module. Returns `declaration` itself, with its `entry` builder added as a non-enumerable, read-only
 * property, so `Object.keys`, spreads, JSON and the validation in `./validation.ts` see the declaration unchanged.
 *
 * The parameter type checks the declaration and rejects a callback under a name that is not a point, even when the
 * declaration was built first and passed in later (`ModuleDeclaration` alone would accept it). Startup checks the
 * declaration again at run time.
 *
 * Throws a `TypeError` if the declaration cannot take a new property (frozen, sealed or not extensible); freeze it
 * after calling `defineModule`, not before.
 */
export function defineModule<D extends ModuleDeclaration>(declaration: D & KnownPointsOnly<D>): DefinedModule<D> {
  if (!Object.isExtensible(declaration)) {
    throw new TypeError(
      `defineModule adds the entry builder to the declaration of ${String(declaration.id)}, which is frozen, sealed ` +
        "or not extensible: freeze the declaration after defineModule, not before",
    );
  }
  Object.defineProperty(declaration, "entry", {
    value: moduleEntryBuilder<D>(declaration),
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return declaration as DefinedModule<D>;
}
