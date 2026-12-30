/**
 * Restoring a backup into an empty database, checked before and after loading, in this order.
 *
 * **Before loading anything:**
 * 1. `restore-target-not-empty`: the target holds a schema other than PostgreSQL's own and `public`, or anything in
 *    `public`, or an extension other than `plpgsql` ({@link isEmptyDatabase}). A PGlite directory with no database in
 *    it yet is empty, and is not opened, which would create one.
 * 2. `backup-format-unknown`: the first line is no manifest of format 1 (`./manifest.ts`), or the dump after it is not
 *    one a restore runs (`./statements.ts`: a `psql` meta-command other than `\restrict`/`\unrestrict`, a file ending
 *    inside a statement or a `COPY`'s data). The whole file is read for this, and none of it is run.
 * 3. `backup-history-mismatch`: the configuration's S is not the manifest's, or its history differs from the
 *    manifest's up to the manifest's height, versions included. This is the configuration history's own check
 *    (`checkHistory`) against the manifest's rows at its height, and it names that check's refusal (`missing-entry`,
 *    `changes-past`).
 * 4. `backup-build-mismatch`, when the build does not carry one of these:
 *    - the versions of the revisions covering height + 1 (`upgrade-required` of the same check);
 *    - a version that requires a resync on heights another version covers;
 *    - every recorded migration, with the same ids, positions and checksums (`checkRecordedMigrations`).
 *    A module the history names and the configuration does not enable is skipped: none of this is asked of it.
 * 5. `backup-genesis-mismatch`: the chain's block 0 (from the block source, the node's) has another hash than the
 *    manifest's genesis hash.
 * 6. `backup-block-not-finalized`: the chain's finalized head is below the manifest's height, or its block there has
 *    another hash than the manifest's block hash.
 *
 * **Then, in one transaction on the writer connection** (on PGlite, one job of its queue), after the writer started
 * (its lock and the durability probe):
 * - the target is checked empty again;
 * - the file's statements run one by one, a `COPY … FROM stdin` with its data (`src/db/copy-in.ts`);
 * - every setting the file set is reset (`RESET ALL`);
 * - the owners and grants of a database built by migrations are given (`restoreOwnership`, `src/db/roles.ts`, and
 *   `restoreGrants`, `src/db/migrate.ts`), a skipped module's among them, and the module roles are created where the
 *   server lacks them;
 * - when `core-ledger-state` ran at the manifest's height, the state root stored there is compared with the chain's
 *   (`backup-root-mismatch`; the node's root is read before the transaction).
 *
 * Any failure rolls all of it back, so the target is as it was (empty). Only then does it commit.
 *
 * **The file** is read by its path, or as the text given (`./text.ts`). The browser page restores the file the user
 * picked, a `Blob`, with this same function (`browser/src/process-worker.ts`).
 *
 * A restore runs the file's SQL with the writer's rights, so the operator guide (`docs/operator-guide.md`) says to
 * restore only backups from a trusted source. The restored database keeps the backup's S and cursor. Its first startup
 * checks it like any other database, and resumes from the height + 1.
 */

import { createReadStream } from "node:fs";
import { isBlockLedgerSource } from "../backbone/core-block-fetch/ledger-source.js";
import { CORE_LEDGER_STATE_ID } from "../backbone/core-ledger-state/core-ledger-state.js";
import { storedStateRoot } from "../backbone/core-ledger-state/sql.js";
import { checkHistory, graphInputOf, type HistoryRow } from "../config/history.js";
import type { PlainObject } from "../config/plain-data.js";
import type { CheckedConfig, CheckedEntry } from "../config/validate.js";
import type { Database, Transaction } from "../db/api.js";
import { copyIn } from "../db/copy-in.js";
import { UmbraError } from "../db/errors.js";
import { checkRecordedMigrations, restoreGrants } from "../db/migrate.js";
import { restoreOwnership, type SchemaPlan, type SkippedModule, skippedSchemas } from "../db/roles.js";
import { startWriter } from "../db/writer-lock.js";
import { schemaPlan, skippedModules } from "../modules/adapters.js";
import type { ModuleDeclaration } from "../modules/declaration.js";
import { resolveGraph } from "../modules/graph.js";
import type { DeclarationSet } from "../modules/validation.js";
import type { BlockSource } from "../runner/block-source.js";
import { hex } from "./facts.js";
import { type Manifest, readManifestLine } from "./manifest.js";
import { checkStatements, statementsOf } from "./statements.js";
import { firstLine } from "./backup.js";
import { type BackupText, linesAfterFirst } from "./text.js";

/** Where the target is: a PGlite directory with no database in it yet is empty and opened only to load. */
export type RestoreTarget =
  | { readonly backend: "postgres" }
  | { readonly backend: "pglite"; readonly exists: boolean };

/** What every restore takes: the file, the target, and the configuration with its build. */
interface RestoreBase {
  /**
   * The backup file: its path, or its text (the browser page's file: `blobText` of `./text.ts`). It is read once for
   * its manifest and twice for its statements (checked whole before anything loads, then run).
   */
  readonly file: string | BackupText;
  readonly target: RestoreTarget;
  /** Opens the target database (called at most once; a PGlite directory's is created by it). */
  readonly open: () => Promise<Database>;
  /** The validated configuration and the build's declarations (the configuration file's). */
  readonly config: CheckedConfig;
  readonly declarations: DeclarationSet<ModuleDeclaration>;
  /**
   * The process's `core` revision (the resolver's `core`, `src/runner/resolve.ts`), whose development opt-in the
   * history's check reads.
   */
  readonly core: CheckedEntry;
}

/**
 * The chain a restore checks against: the node (`source`, its block source: genesis, finalized blocks, the ledger
 * state root).
 */
export interface RestoreChain {
  readonly source: BlockSource;
}

/** What {@link restoreBackup} restores, into what, and against which chain. */
export type RestoreInput = RestoreBase & RestoreChain;

/** What the tests replace: the committed negative controls, and the kill test of a restore. */
export interface RestoreSeams {
  /** Called after each statement of the file ran, with how many ran: where the kill test kills a restore. */
  readonly statementRan?: (count: number) => Promise<void> | void;
  /**
   * The committed negative controls only: skip the state root's check.
   */
  readonly skip?: { readonly stateRoot?: boolean };
  /**
   * For the kill test's negative control only: each statement in a transaction of its own, so a kill leaves what ran.
   */
  readonly statementByStatement?: boolean;
}

/** A restore that committed: its manifest. */
export interface Restored {
  readonly manifest: Manifest;
  /** How many statements of the file ran. */
  readonly statements: number;
}

/** Whether the database `query` reads holds nothing (see the module comment). */
const EMPTY_SQL = `SELECT
  NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema')
    AND nspname NOT LIKE 'pg\\_%') AS no_schemas,
  NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')
    AS no_relations,
  NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public')
    AS no_routines,
  NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public')
    AS no_types,
  NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql') AS no_extensions`;

/** Whether the database `read` sees is empty (see the module comment). */
export async function isEmptyDatabase(read: Pick<Transaction, "query">): Promise<boolean> {
  const [row] = await read.query(EMPTY_SQL);
  return Object.values(row ?? {}).every((value) => value === true);
}

/** `restore-target-not-empty`. */
function notEmpty(): UmbraError {
  return new UmbraError(
    "restore-target-not-empty",
    "the target database is not empty: a backup is restored into an empty database only, and nothing was " +
      "changed. Restore into a new database, or drop this one's schemas first",
  );
}

/** The manifest's history as the configuration history's rows. */
function historyRows(manifest: Manifest): HistoryRow[] {
  return manifest.history.map((row) =>
    Object.freeze({
      id: row.id,
      start: BigInt(row.start),
      stop: row.stop === null ? null : BigInt(row.stop),
      version: row.version,
      data: row.data as PlainObject | null,
      dataHash: row.dataHash === null ? null : Buffer.from(row.dataHash.slice(2), "hex"),
    }),
  );
}

/**
 * The lines of `file` from its second on (the dump), as a stream ({@link linesAfterFirst}: the text between line
 * feeds, a last line without one included). The lines are split there rather than by `node:readline`, for two reasons:
 * - its async iterator fails with `ERR_USE_AFTER_CLOSE` when the file has been read to its end while the restore,
 *   slower than the read, still takes the buffered lines (seen restoring on PostgreSQL);
 * - it also ends a line at a lone carriage return, which a dumped string may hold.
 */
export function dumpLines(file: string): AsyncGenerator<string> {
  return linesAfterFirst(createReadStream(file, { encoding: "utf8" }) as AsyncIterable<string>);
}

/** The text a restore reads: a file's, by its path, or the one given (the browser page's `Blob`, `./text.ts`). */
function textOf(file: string | BackupText): BackupText {
  if (typeof file !== "string") return file;
  return { firstLine: () => firstLine(file), lines: () => dumpLines(file) };
}

/** A refusal of the history check, as a restore names it (see the module comment). */
function historyRefusal(error: unknown, manifest: Manifest): unknown {
  if (!(error instanceof UmbraError)) return error;
  const at = `at the backup's height ${manifest.height}`;
  if (error.code === "missing-entry" || error.code === "changes-past") {
    return new UmbraError(
      "backup-history-mismatch",
      `the configuration's history differs from the backup's ${at} (${error.code}): ${error.message}`,
      { ...error.details, refusal: error.code },
      { cause: error },
    );
  }
  if (error.code === "upgrade-required" || error.code === "requires-resync") {
    return new UmbraError(
      "backup-build-mismatch",
      `this build cannot continue the backup ${at} (${error.code}): ${error.message}`,
      { ...error.details, refusal: error.code },
      { cause: error },
    );
  }
  return error;
}

/** What the checks before loading found: the plan of the backup's modules and the chain's root at its height. */
interface Checked {
  readonly manifest: Manifest;
  readonly plan: SchemaPlan;
  /** The modules the history names and the configuration does not enable. */
  readonly skipped: readonly SkippedModule[];
  /** The chain's ledger state root at the backup's height, when `core-ledger-state` ran there. */
  readonly nodeRoot: Uint8Array | null;
}

/** The restore's checks 2 to 6 before loading (see the module comment). */
async function checkBeforeLoading(input: RestoreInput): Promise<Checked> {
  const text = textOf(input.file);
  const manifest = readManifestLine(await text.firstLine());
  await checkStatements(text.lines());
  const height = BigInt(manifest.height);
  if (manifest.start !== String(input.config.start)) {
    throw new UmbraError(
      "backup-history-mismatch",
      `the configuration starts at ${input.config.start} and the backup's database at ${manifest.start}: a restored ` +
        "database keeps its S, so the configuration must have the backup's",
      { refusal: "start", configured: input.config.start, backup: manifest.start },
    );
  }
  let plan: SchemaPlan;
  let skipped: readonly SkippedModule[];
  try {
    const check = checkHistory({
      config: input.config,
      cursor: height,
      declarations: input.declarations,
      history: historyRows(manifest),
      process: input.core,
    });
    const graph = resolveGraph(graphInputOf(check, input.declarations));
    plan = schemaPlan(graph.modules);
    skipped = skippedModules(check.entries, manifest.history);
    checkRecordedMigrations(
      plan,
      graph.modules.map((part) => ({
        id: part.id,
        version: part.version,
        ...(part.requiresResync === undefined ? {} : { requiresResync: part.requiresResync }),
        migrations: part.migrations.map(({ id, sql }) => ({ id, sql })),
      })),
      manifest.migrations.map((row) => ({
        module: row.module,
        migration_id: row.migration,
        checksum: row.checksum,
        position: row.position,
      })),
      check.committedVersions,
      skipped,
    );
  } catch (error) {
    if (error instanceof UmbraError && (error.code === "migration-missing" || error.code === "migration-checksum-changed")) {
      throw new UmbraError(
        "backup-build-mismatch",
        `this build does not carry every migration the backup's database applied (${error.code}): ${error.message}`,
        { ...error.details, refusal: error.code },
        { cause: error },
      );
    }
    throw historyRefusal(error, manifest);
  }
  const source = input.source;
  const genesis = (await source.block(0n)).hash;
  if (hex(genesis) !== manifest.genesisHash) {
    throw new UmbraError(
      "backup-genesis-mismatch",
      `the node's genesis hash is ${hex(genesis)} and the backup's chain's ${manifest.genesisHash}: the node serves ` +
        "another chain",
      { node: hex(genesis), backup: manifest.genesisHash },
    );
  }
  const head = await source.finalizedHead();
  if (head.height < height) {
    throw new UmbraError(
      "backup-block-not-finalized",
      `the node's finalized head is ${head.height}, below the backup's height ${height}: its block is not finalized ` +
        "there yet; restore once the node has finalized it",
      { height: manifest.height, head: String(head.height) },
    );
  }
  const block = await source.block(height);
  if (hex(block.hash) !== manifest.blockHash) {
    throw new UmbraError(
      "backup-block-not-finalized",
      `the node's finalized block at ${height} has the hash ${hex(block.hash)}, and the backup's ${manifest.blockHash}: ` +
        "the node finalized another block there",
      { height: manifest.height, node: hex(block.hash), backup: manifest.blockHash },
    );
  }
  // A database whose core-ledger-state stopped below the height stores no root there.
  const ledger = manifest.history.some(
    (row) =>
      row.id === CORE_LEDGER_STATE_ID && BigInt(row.start) <= height && (row.stop === null || BigInt(row.stop) >= height),
  );
  let nodeRoot: Uint8Array | null = null;
  if (ledger) {
    if (!isBlockLedgerSource(source)) {
      throw new Error("restoreBackup: core-ledger-state ran at the backup's height, and the block source gives no root");
    }
    nodeRoot = await source.ledgerStateRoot(block);
  }
  return { manifest, plan, skipped, nodeRoot };
}

/**
 * The dump's statements as steps to run in a transaction, in order: a `COPY … FROM stdin` is one step with its data.
 * Each step must run before the next is asked for, since a `COPY`'s step reads its data from the same pieces.
 */
async function* steps(file: string | BackupText): AsyncGenerator<(tx: Transaction) => Promise<void>> {
  const pieces = statementsOf(textOf(file).lines());
  async function* data(): AsyncGenerator<string> {
    for (;;) {
      const next = await pieces.next();
      if (next.done === true || next.value.kind === "copy-end") return;
      if (next.value.kind === "copy-data") yield next.value.text;
    }
  }
  for (;;) {
    const next = await pieces.next();
    if (next.done === true) return;
    const piece = next.value;
    if (piece.kind === "statement") yield async (tx) => void (await tx.execute(piece.sql));
    else if (piece.kind === "copy") yield (tx) => copyIn(tx, piece.sql, data());
  }
}

/** The load and the checks after it, in `tx` (see the module comment); resolves with how many statements ran. */
async function load(tx: Transaction, input: RestoreInput, checked: Checked, seams: RestoreSeams): Promise<number> {
  if (!(await isEmptyDatabase(tx))) throw notEmpty();
  let count = 0;
  for await (const step of steps(input.file)) {
    await step(tx);
    count += 1;
    await seams.statementRan?.(count);
  }
  await tx.execute("RESET ALL");
  const kept = await skippedSchemas(tx, checked.plan, checked.skipped);
  await restoreOwnership(tx, [...checked.plan.schemas, ...kept]);
  await restoreGrants(tx, checked.plan, kept);
  const { manifest } = checked;
  if (checked.nodeRoot !== null && seams.skip?.stateRoot !== true) {
    const root = await storedStateRoot(tx, BigInt(manifest.height));
    const stored = root === null ? null : hex(root);
    if (stored !== hex(checked.nodeRoot)) {
      throw new UmbraError(
        "backup-root-mismatch",
        `the ledger state root the backup stores for height ${manifest.height} is ${stored ?? "none"}, and the node's ` +
          `is ${hex(checked.nodeRoot)}; nothing was restored`,
        { height: manifest.height, stored, node: hex(checked.nodeRoot) },
      );
    }
  }
  return count;
}

/**
 * Restores the backup `input.file` (see the module comment) and resolves once it committed. Rejects with the restore's
 * refusals, or the database's failures, having changed nothing: the target is empty, or as it was when not empty.
 */
export async function restoreBackup(input: RestoreInput, seams: RestoreSeams = {}): Promise<Restored> {
  let db: Database | undefined;
  try {
    if (input.target.backend === "postgres" || input.target.exists) {
      db = await input.open();
      if (!(await db.read((read) => isEmptyDatabase(read)))) throw notEmpty();
    }
    const checked = await checkBeforeLoading(input);
    db ??= await input.open();
    await startWriter(db);
    const opened = db;
    let statements: number;
    if (seams.statementByStatement === true) {
      statements = 0;
      for await (const step of steps(input.file)) {
        await opened.transaction(step);
        statements += 1;
        await seams.statementRan?.(statements);
      }
    } else {
      statements = await opened.transaction((tx) => load(tx, input, checked, seams));
    }
    return Object.freeze({ manifest: checked.manifest, statements });
  } finally {
    await db?.close();
  }
}
