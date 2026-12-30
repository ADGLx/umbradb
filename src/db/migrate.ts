/**
 * Migrations and setup at startup, refactored from 0.9.5's `src/postgres/migrate.ts`. Each migration runs once, in its
 * module's order, in a transaction of its own together with its record. A run stops at the first failure and keeps the
 * migrations before it.
 *
 * What changed from 0.9.5:
 * - the record is `core_chain.migrations`, with a SHA-256 checksum and a position, checked before anything runs;
 * - the SQL runs under the module's role;
 * - there is no migration advisory lock: the writer lock is taken before any migration, so one process migrates a
 *   database at a time.
 *
 * **The input.** {@link startDatabase} takes:
 * - the schema plan of the database's modules (`./roles.ts`, `planSchemas`);
 * - the backbone parts and modules in the fixed callback order ({@link MigrationPart}: what the declarations give)
 *;
 * - the versions of each part whose revisions cover a committed height, read from the configuration history and the
 *   cursor.
 *
 * The plan and the parts come from the same declarations.
 *
 * **Who runs a part's SQL.** A module of the plan runs its migrations and its `on-start-db` under its write role (a
 * shared item's provider under the item's role). UmbraDB's own parts whose schemas are reserved ({@link OWN_PARTS}:
 * `core_chain`, `core_digest`) run as the writer's login, which owns those schemas. No `search_path` is set: module SQL
 * names its schema.
 *
 * **Order.**
 * 1. One bootstrap transaction. It runs `prepareSchemas` (`core_chain`, the roles, the schemas, their grants), creates
 *    the table `core_chain.migrations`, grants `USAGE` and `SELECT` on `core_chain` to every role of the plan, and sets
 *    up the `TRUNCATE` guard (`./truncate-guard.ts`). It also creates (or replaces) the functions of the `jsonb` and
 *    `numeric` `CHECK`s in `core_chain` (`./module-rules.ts`). Then every check runs, for every part, before any
 *    migration runs: `requires-resync`, `migration-checksum-changed`, and `migration-missing` (also for a pending
 *    migration declared before an applied one, `reason: out-of-order`). A refusal rolls the whole bootstrap back.
 * 2. For each part, in order:
 *    - Each pending migration, in its own transaction: the migration mark first (`markMigration`, which lets
 *      `TRUNCATE` through in this transaction only), the part's role, the SQL through the multi-statement path
 *      (`./multi-statement.ts`), a check that the SQL did not end the transaction, the login's role again, the
 *      determinism check of the part's tables, and the record last. A migration that leaves a table the determinism
 *      rules reject rolls back, and startup fails with the rule's code (`./module-rules.ts`).
 *    - If the part applied any migration, the `TRUNCATE` guard again, so its new tables are guarded.
 *    - At every startup, in a transaction of its own: the determinism check of the part's tables again (for a table of
 *      an earlier startup, or one an opt-out no longer covers), their `CHECK`s, and their change capture for the
 *      digests (`./change-capture.ts`). Capture starts once `core-digest`'s migrations have created its schemas (the
 *      parts before it are captured then), together with `SELECT` on `core_digest` for every role of the plan.
 *    - The indexes it declares on its required items' tables (`./table-indexes.ts`), in a transaction of their own.
 *    - Its `on-start-db`, in a further transaction under its role, unmarked, with a schema write handle that closes when
 *      it returns (`./write-handles.ts`).
 * 3. When every part has run, in a last transaction: the shadow tables of change capture are emptied of what the
 *    parts' `on-start-db` wrote (no block's changes), and those no table uses are dropped, as are the declared indexes
 *    no part declares any more.
 *
 * A migration that fails rolls back with its record. The ones before it stay applied, its part's `on-start-db` and
 * every later part do not run, and startup fails with `migration-failed`, or with the determinism rule's code when the
 * migration left a table the rules reject. A lost connection is passed on as it is (`connection-lost`, retryable): a
 * migration and its record commit together, so a retried startup finds either both or neither.
 */

import { keyOrderTerm, quoteIdentifier } from "../deterministic-postgresql/index.js";
import type { Database, ReadHandle, SchemaWriteHandle, Transaction } from "./api.js";
import { UmbraError } from "./errors.js";
import { captureReady, captureTables, finishCapture } from "./change-capture.js";
import { attachIntegerChecks, createCheckFunctions, partSchemas, refuseNonDeterministic } from "./module-rules.js";
import { runMultiStatement } from "./multi-statement.js";
import { buildTableIndexes, dropUnusedTableIndexes, type TableIndexRequest } from "./table-indexes.js";
import {
  migrationChecksum,
  OWN_PARTS,
  type PlannedSchema,
  prepareSchemas,
  type SchemaMigration,
  type SchemaPlan,
  setModuleRole,
  type SkippedModule,
} from "./roles.js";
import { guardTables, markMigration, stillMarked } from "./truncate-guard.js";
import { runOnStartDb, type WriteHandleOptions } from "./write-handles.js";

/** UmbraDB's own parts, which run as the writer's login (`./roles.ts`); re-exported for the runner. */
export { OWN_PARTS };

/** What the runner needs of one backbone part or module. */
export interface MigrationPart {
  readonly id: string;
  /** The version this build carries (semver). */
  readonly version: string;
  /** True when this version may run only on a database no other version of the part wrote. */
  readonly requiresResync?: boolean;
  /** Cumulative: every migration of the versions before, then this version's. */
  readonly migrations: readonly SchemaMigration[];
  /**
   * `on-start-db`: idempotent setup after the part's migrations, at every startup, in a transaction of its own under
   * the part's role, with a schema write handle that closes when it returns (`./write-handles.ts`). Its error is passed
   * on as it is.
   */
  readonly onStartDb?: (w: SchemaWriteHandle) => Promise<void>;
  /** Indexes it declares on tables of items it requires (`./table-indexes.ts`), built before its `on-start-db`. */
  readonly tableIndexes?: readonly TableIndexRequest[];
}

/** The input of {@link startDatabase}. */
export interface StartupInput {
  /** The schemas and roles of the database's modules (`planSchemas`). */
  readonly plan: SchemaPlan;
  /** Every backbone part and module, in the fixed callback order. */
  readonly parts: readonly MigrationPart[];
  /**
   * For each part's id, the versions of its revisions that cover at least one committed height. A part not in the map
   * has none, as on an empty database.
   */
  readonly committedVersions: ReadonlyMap<string, readonly string[]>;
  /**
   * The modules the history records and the configuration does not enable, none of them among `parts`: their recorded
   * migrations are not asked of the build, and nothing of theirs is migrated, checked or set up.
   */
  readonly skipped?: readonly SkippedModule[];
  /**
   * What each `on-start-db`'s schema write handle reports as `height` (the cursor at startup, null before any height
   * commits), and whom it tells of a use after its callback ended (`./write-handles.ts`).
   */
  readonly handles: WriteHandleOptions;
}

/** A migration applied by this startup, under the name it is recorded with. */
export interface AppliedMigration {
  /** The module's id, or a shared item's name for its providers' migrations. */
  readonly module: string;
  readonly migration: string;
  /** Its place in the part's list, from 1. */
  readonly position: number;
}

const MIGRATIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS core_chain.migrations (
  module text NOT NULL,
  migration_id text NOT NULL,
  checksum bytea NOT NULL CHECK (octet_length(checksum) = 32),
  position integer NOT NULL CHECK (position >= 1),
  PRIMARY KEY (module, migration_id),
  UNIQUE (module, position)
)`;

const APPLIED_SQL = `SELECT module, migration_id, encode(checksum, 'hex') AS checksum, position
  FROM core_chain.migrations ORDER BY module, position`;
const MIGRATIONS_PRESENT_SQL = "SELECT to_regclass('core_chain.migrations') IS NOT NULL AS present";
/** {@link APPLIED_SQL} with modules in byte order (`keyOrderTerm`), as a backup's manifest records them. */
const APPLIED_IN_KEY_ORDER_SQL = `SELECT module, migration_id, encode(checksum, 'hex') AS checksum, position
  FROM core_chain.migrations ORDER BY ${keyOrderTerm("module", "text")}, position`;
const FIRST_APPLIED_SQL = `SELECT module, migration_id, encode(checksum, 'hex') AS checksum, position
  FROM core_chain.migrations WHERE module = $1 AND position = 1`;

const RECORD_SQL = `INSERT INTO core_chain.migrations (module, migration_id, checksum, position)
  VALUES ($1, $2, decode($3, 'hex'), $4::integer)`;

/** A row of `core_chain.migrations`, its checksum in hex. */
export interface AppliedRow {
  readonly module: string;
  readonly migration_id: string;
  readonly checksum: string;
  readonly position: number;
}

/** A part as the runner runs it. */
interface Runnable {
  readonly part: MigrationPart;
  /** The name its migrations are recorded under. */
  readonly name: string;
  /** How refusals name it. */
  readonly label: string;
  /** False for UmbraDB's own parts, which run as the login. */
  readonly underRole: boolean;
}

function runnable(part: MigrationPart, plan: SchemaPlan): Runnable {
  const own = plan.schemas.find((schema) => "module" in schema.of && schema.of.module === part.id);
  if (own === undefined) {
    if (!OWN_PARTS.includes(part.id)) {
      throw new Error(
        `startDatabase: the part ${part.id} is neither in the schema plan nor one of UmbraDB's own parts (` +
          `${OWN_PARTS.join(", ")})`,
      );
    }
    return { part, name: part.id, label: `module ${part.id}`, underRole: false };
  }
  const written = plan.schemas.find((schema) => schema.name === plan.writeSchema(part.id)) as PlannedSchema;
  if ("item" in written.of) {
    const item = written.of.item;
    return { part, name: item, label: `the shared item ${item} (provided by ${part.id})`, underRole: true };
  }
  return { part, name: part.id, label: `module ${part.id}`, underRole: true };
}

/**
 * Every row of `core_chain.migrations`, by module (in UTF-8 byte order) and position; none while the table does not
 * exist. Takes any handle that reads.
 */
export async function readAppliedRows(read: Pick<ReadHandle, "query">): Promise<AppliedRow[]> {
  const [table] = await read.query(MIGRATIONS_PRESENT_SQL);
  if (table?.present !== true) return [];
  return (await read.query(APPLIED_IN_KEY_ORDER_SQL)) as unknown as AppliedRow[];
}

/**
 * The first migration `part` recorded, checked against the build's as {@link startDatabase} checks it, through `read`
 * and before anything else of the database is read: `migration-checksum-changed` (or `migration-missing`) with the same
 * message and details. A database without `core_chain.migrations` (a new one), or that recorded no migration of
 * `part`, passes; the full check runs when the database starts.
 *
 * Startup runs it on `core-chain`, whose `001` every database records first, so a database whose tables an earlier
 * build created is refused by name before a read names a column it lacks.
 */
export async function checkFirstApplied(
  read: Pick<ReadHandle, "query">,
  part: Pick<MigrationPart, "id" | "migrations">,
): Promise<void> {
  const [table] = await read.query(MIGRATIONS_PRESENT_SQL);
  if (table?.present !== true) return;
  const rows = (await read.query(FIRST_APPLIED_SQL, [part.id])) as unknown as AppliedRow[];
  const runner = { part: part as MigrationPart, name: part.id, label: `module ${part.id}`, underRole: false };
  checkApplied(runner, rows);
}

/**
 * Rejects a part that requires a resync, on a database whose committed heights another of its versions covers.
 */
function checkResync(part: MigrationPart, committed: readonly string[]): void {
  if (part.requiresResync !== true) return;
  const others = committed.filter((version) => version !== part.version);
  if (others.length === 0) return;
  throw new UmbraError(
    "requires-resync",
    `module ${part.id} ${part.version} requires a resync (requiresResync: true), and committed heights of this ` +
      `database are covered by its version ${others.join(", ")}: a version that changes stored values runs only on a ` +
      "database built with it from its first revision; sync it into a new database",
    { module: part.id, version: part.version, committedVersions: others },
  );
}

/**
 * A migration recorded as applied under `name` that the build does not declare (`label` names it in the message).
 */
function missing(label: string, name: string, row: AppliedRow): UmbraError {
  return new UmbraError(
    "migration-missing",
    `${label}: the database applied migration ${row.migration_id} (position ${row.position}, checksum ` +
      `${row.checksum}), which the build does not declare: migrations are forward-only and cumulative, so a build ` +
      "declares every migration a database applied; restore it to the build",
    { module: name, migration: row.migration_id, position: row.position, applied: row.checksum, build: null },
  );
}

/**
 * Checks that the rows recorded under a name are exactly the first migrations of the build's list, at their positions
 * and with their checksums.
 */
function checkApplied(runner: Runnable, rows: readonly AppliedRow[]): void {
  const declared = runner.part.migrations;
  for (const [index, row] of rows.entries()) {
    const at = { module: runner.name, migration: row.migration_id, position: row.position, applied: row.checksum };
    const same = declared.find((migration) => migration.id === row.migration_id);
    if (same === undefined) throw missing(runner.label, runner.name, row);
    const build = migrationChecksum(same.sql);
    if (build !== row.checksum) {
      throw new UmbraError(
        "migration-checksum-changed",
        `${runner.label}: migration ${row.migration_id} (position ${row.position}) was applied with checksum ` +
          `${row.checksum}, and the build declares it with checksum ${build}: an applied migration never changes; ` +
          "restore its SQL exactly, and put the change in a new migration at the end of the list",
        { ...at, build },
      );
    }
    const expected = declared[index] as SchemaMigration;
    if (expected.id !== row.migration_id || row.position !== index + 1) {
      throw new UmbraError(
        "migration-missing",
        `${runner.label}: the database applied migration ${row.migration_id} at position ${row.position}, where the ` +
          `build's migration ${index + 1} is ${expected.id}: the applied migrations must be the first of the build's ` +
          "list, in its order — a build adds migrations at the end of its list only, so that every database applies " +
          "them in one order",
        { ...at, build: migrationChecksum(expected.sql), reason: "out-of-order", declared: expected.id },
      );
    }
  }
}

/**
 * Grants every role of the plan `USAGE` on one of UmbraDB's own schemas (`core_chain`, or `core_digest` once
 * `core-digest`'s migrations created it), and `SELECT` on its tables, now and later.
 */
async function grantReads(tx: Transaction, plan: SchemaPlan, schema: "core_chain" | "core_digest"): Promise<void> {
  if (plan.schemas.length === 0) return;
  const to = plan.schemas.map((planned) => quoteIdentifier(planned.role)).join(", ");
  await tx.execute(`GRANT USAGE ON SCHEMA ${schema} TO ${to}`);
  await tx.execute(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${to}`);
  await tx.execute(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT ON TABLES TO ${to}`);
}

/** What the steps after each part's migrations carry from one part to the next within one startup. */
interface Settling {
  /** The schemas of the parts settled before the shadow schema existed: captured once it does. */
  deferred: string[];
  /** Whether this startup granted the reading of `core_digest` already. */
  digestsGranted: boolean;
}

/**
 * The steps after a part's migrations, before its `on-start-db`, in one transaction (see the module comment): the
 * determinism check of its tables, and their `CHECK`s. Once `core-digest`'s migrations have created the shadow schema,
 * also the change capture of its tables and of every part settled before that, with the reading of `core_digest` for
 * the plan's roles.
 */
async function settle(tx: Transaction, input: StartupInput, part: MigrationPart, settling: Settling): Promise<void> {
  const schemas = partSchemas(input.plan, part.id);
  await refuseNonDeterministic(tx, input.plan, part.id, schemas);
  await attachIntegerChecks(tx, input.plan, schemas);
  if (!(await captureReady(tx))) {
    settling.deferred.push(...schemas);
    return;
  }
  await captureTables(tx, input.plan, [...settling.deferred, ...schemas]);
  settling.deferred = [];
  if (!settling.digestsGranted) {
    await grantReads(tx, input.plan, "core_digest");
    settling.digestsGranted = true;
  }
}

/** Runs one migration and writes its record, in one transaction. */
async function apply(
  db: Database,
  input: StartupInput,
  runner: Runnable,
  migration: SchemaMigration,
  position: number,
): Promise<void> {
  const at = { module: runner.name, migration: migration.id, position };
  try {
    await db.transaction(async (tx) => {
      await markMigration(tx);
      if (runner.underRole) await setModuleRole(tx, input.plan, runner.part.id);
      await runMultiStatement(tx, migration.sql);
      if (!(await stillMarked(tx))) {
        throw new UmbraError(
          "migration-failed",
          `${runner.label}: migration ${migration.id} (position ${position}) ended its own transaction (a COMMIT or ` +
            "ROLLBACK in its SQL), so it cannot be recorded together with its changes; remove the " +
            "transaction control from its SQL",
          { ...at, reason: "transaction-ended" },
        );
      }
      if (runner.underRole) {
        await tx.execute("RESET ROLE");
        // The determinism check at migration time: a migration that leaves a table the rules reject rolls back, and is
        // not recorded.
        const schemas = partSchemas(input.plan, runner.part.id);
        await refuseNonDeterministic(tx, input.plan, runner.part.id, schemas, { id: migration.id, position });
      }
      await tx.execute(RECORD_SQL, [runner.name, migration.id, migrationChecksum(migration.sql), position]);
    });
  } catch (error) {
    if (error instanceof UmbraError && (error.code === "database-error" || error.code === "truncate-not-allowed")) {
      // The database's error is the cause; its details (SQLSTATE, and the names the server gave) are kept.
      throw new UmbraError(
        "migration-failed",
        `${runner.label}: migration ${migration.id} (position ${position}) failed and was rolled back; the ` +
          `migrations before it stay applied, and startup stops: ${error.message}`,
        { ...error.details, ...at },
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * The bootstrap's checks of the recorded migrations: for every part, `requires-resync`, then its rows as
 * {@link checkApplied} checks them; then a name recorded that no part of the build has (`migration-missing`), unless it
 * is a skipped module's or its shared item's. Resolves with how many migrations each name has applied.
 */
function checkRecorded(
  runners: readonly Runnable[],
  byName: ReadonlyMap<string, Runnable>,
  rows: readonly AppliedRow[],
  committedVersions: ReadonlyMap<string, readonly string[]>,
  skipped: readonly SkippedModule[],
): Map<string, number> {
  const recorded = new Map<string, AppliedRow[]>();
  for (const row of rows) recorded.set(row.module, [...(recorded.get(row.module) ?? []), row]);
  for (const runner of runners) {
    checkResync(runner.part, committedVersions.get(runner.part.id) ?? []);
    if (byName.get(runner.name) === runner) checkApplied(runner, recorded.get(runner.name) ?? []);
  }
  // Recorded under a name no part of the build has: a module (or shared item) the build dropped.
  const kept = new Set(skipped.flatMap(({ id, items }) => [id, ...items]));
  for (const [name, list] of recorded) {
    if (!byName.has(name) && !kept.has(name)) throw missing(`the module or shared item ${name}`, name, list[0] as AppliedRow);
  }
  return new Map([...recorded].map(([name, list]) => [name, list.length]));
}

/** The parts as the runner runs them, and the first of each record name (a shared item's providers declare alike). */
function runnersOf(parts: readonly MigrationPart[], plan: SchemaPlan): { runners: Runnable[]; byName: Map<string, Runnable> } {
  const runners = parts.map((part) => runnable(part, plan));
  const byName = new Map<string, Runnable>();
  for (const runner of runners) if (!byName.has(runner.name)) byName.set(runner.name, runner);
  return { runners, byName };
}

/**
 * A restore's check of a backup's recorded migrations against the build. It runs the bootstrap's own checks
 * ({@link startDatabase}) on `rows`, the backup's `core_chain.migrations` (each name's rows in position order), without
 * a database: `requires-resync`, `migration-checksum-changed`, `migration-missing`, as startup would raise them. The
 * `skipped` modules' migrations are left out, as {@link StartupInput.skipped}.
 */
export function checkRecordedMigrations(
  plan: SchemaPlan,
  parts: readonly MigrationPart[],
  rows: readonly AppliedRow[],
  committedVersions: ReadonlyMap<string, readonly string[]>,
  skipped: readonly SkippedModule[] = [],
): void {
  const { runners, byName } = runnersOf(parts, plan);
  checkRecorded(runners, byName, rows, committedVersions, skipped);
}

/**
 * The grants of a restored database, in the restore's transaction, once its objects belong to their schemas' roles
 * (`restoreOwnership`). `pg_dump --no-privileges` writes no grant, so this makes again what startup's bootstrap grants:
 * 1. as each schema's owner, `USAGE`, `SELECT`, `EXECUTE` and their default privileges (`prepareSchemas`), which also
 *    creates, empty, the schema of a module the configuration starts above the backup's height, so the backup holds
 *    none;
 * 2. `EXECUTE` on every routine of a module schema is taken from `PUBLIC` (a routine its migration made after the
 *    owner's default privilege revoked it never had it; an empty schema has none). The grants of step 1 name roles,
 *    not `PUBLIC`, so this takes none of them back. `skipped`, the schemas of the modules the configuration does not
 *    enable (`skippedSchemas`), get this step alone: a start that enables one makes its grants;
 * 3. `USAGE` and `SELECT` on `core_chain`, and on `core_digest` once `core-digest`'s migrations made it, for every role
 *    of the plan.
 */
export async function restoreGrants(
  tx: Transaction,
  plan: SchemaPlan,
  skipped: readonly PlannedSchema[] = [],
): Promise<void> {
  await prepareSchemas(tx, plan);
  for (const schema of [...plan.schemas, ...skipped]) {
    await tx.execute(`SET LOCAL ROLE ${quoteIdentifier(schema.role)}`);
    await tx.execute(`REVOKE EXECUTE ON ALL ROUTINES IN SCHEMA ${quoteIdentifier(schema.name)} FROM PUBLIC`);
    await tx.execute("RESET ROLE");
  }
  await grantReads(tx, plan, "core_chain");
  if (await captureReady(tx)) await grantReads(tx, plan, "core_digest");
}

/**
 * Bootstraps the database, checks every part's applied migrations, then migrates and sets up each part in order (see
 * the module comment). Resolves with the migrations this startup applied; rejects with the first refusal or failure,
 * with the error of an `on-start-db` as it is, or with `connection-lost`.
 */
export async function startDatabase(db: Database, input: StartupInput): Promise<readonly AppliedMigration[]> {
  // The build's list for each record name: its first part's (a shared item's providers declare the same).
  const { runners, byName } = runnersOf(input.parts, input.plan);
  const ids = new Set<string>();
  for (const { part } of runners) {
    if (ids.has(part.id)) throw new Error(`startDatabase: the part ${part.id} is given twice`);
    ids.add(part.id);
  }

  const applied = await db.transaction(async (tx) => {
    await prepareSchemas(tx, input.plan);
    await tx.execute(MIGRATIONS_TABLE_SQL);
    await grantReads(tx, input.plan, "core_chain");
    await createCheckFunctions(tx);
    await guardTables(tx, input.plan);
    const rows = (await tx.query(APPLIED_SQL)) as unknown as AppliedRow[];
    return checkRecorded(runners, byName, rows, input.committedVersions, input.skipped ?? []);
  });

  const done: AppliedMigration[] = [];
  const settling: Settling = { deferred: [], digestsGranted: false };
  const indexes = new Set<string>();
  for (const runner of runners) {
    const { part } = runner;
    let any = false;
    for (let index = applied.get(runner.name) ?? 0; index < part.migrations.length; index++) {
      const migration = part.migrations[index] as SchemaMigration;
      await apply(db, input, runner, migration, index + 1);
      applied.set(runner.name, index + 1);
      done.push({ module: runner.name, migration: migration.id, position: index + 1 });
      any = true;
    }
    if (any) await db.transaction((tx) => guardTables(tx, input.plan));
    await db.transaction((tx) => settle(tx, input, part, settling));
    const requests = part.tableIndexes ?? [];
    if (requests.length > 0) {
      const trialRole = runner.underRole ? input.plan.writeRole(part.id) : null;
      const built = await db.transaction((tx) => buildTableIndexes(tx, input.plan, runner.label, trialRole, requests));
      for (const name of built) indexes.add(name);
    }
    if (part.onStartDb !== undefined) await runOnStartDb(db, input.plan, part.id, input.handles, part.onStartDb);
  }
  await db.transaction(async (tx) => {
    await finishCapture(tx, input.plan);
    await dropUnusedTableIndexes(tx, input.plan, indexes);
  });
  return done;
}
