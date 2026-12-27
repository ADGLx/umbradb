/**
 * What `umbradb backup` and `umbradb restore` read from the configuration file.
 *
 * As `umbradb run` does, the command loads the file (`--config`, or `umbradb.config.ts` in the working directory). It
 * resolves it through the resolver every caller shares (`src/runner/resolve.ts`): the command's build with the user modules the file exports (`resolveDeclarations`), and the configuration validated with
 * that build, with the process's `core` revision (`resolveConfig`): its `database` is the database the command works
 * on, and its `developmentOptIn` the opt-in. A refusal of the loading or of the configuration is the configuration's
 * own, with every finding; a fault of the build's declarations is thrown as it is.
 *
 * **The database** ({@link openCommandDatabase}).
 * - PostgreSQL is opened through the database API with one read connection, which makes no connection until it is
 *   used.
 * - PGlite is opened only under the development opt-in (`openPglite` refuses without it), from a directory relative to
 *   the working directory, taking its operating-system lock (`writer-lock-held` while a process holds it).
 * - A PGlite database in memory exists only inside its own process, so the commands refuse it
 *   (`invalid-configuration`).
 * - Only a restore's target ({@link openRestoreTarget}) is created when missing, with any missing parent directory;
 *   `umbradb backup` creates nothing.
 */

import { join, resolve } from "node:path";
import { cursorHeight } from "../backbone/core-block-commit/sql.js";
import { databaseTarget } from "../config/database.js";
import type { DatabaseParts, PglitePathParts } from "../config/database-parts.js";
import { findingText, refusalFindings } from "../config/findings.js";
import { DEFAULT_CONFIG_FILE, type LoadedConfig, loadConfig } from "../config/load.js";
import type { PlainObject } from "../config/plain-data.js";
import type { RecordedHistory } from "../config/recorded-history.js";
import { type Redactor, redactor } from "../config/redact.js";
import { type CheckedConfig, type CheckedEntry, configSecrets } from "../config/validate.js";
import type { CommittedHeight, Database } from "../db/api.js";
import { UmbraError } from "../db/errors.js";
import { openPglite } from "../db/pglite.js";
import { createdDirectoryLine, createPgliteDirectory } from "../db/pglite-lock.js";
import { openPostgres, type PostgresConnection } from "../db/postgres.js";
import type { ModuleDeclaration } from "../modules/declaration.js";
import type { DeclarationSet } from "../modules/validation.js";
import { type ResolvedConfig, resolveConfig, resolveDeclarations } from "../runner/resolve.js";
import { isRegularFile } from "./type-check.js";

/** The configuration a backup or restore command runs with. */
export interface CommandConfig {
  /** The file, absolute. */
  readonly file: string;
  readonly checked: CheckedConfig;
  readonly declarations: DeclarationSet<ModuleDeclaration>;
  /** The process's `core` revision. */
  readonly core: CheckedEntry;
  /** Its `database` setting's parts. */
  readonly database: DatabaseParts;
  readonly developmentOptIn: boolean;
  /** Hides the file's secrets — the database's password among them — and any URL's credentials. */
  readonly redact: Redactor;
  /** The history file the configuration names (`history`), absolute; null when it names none. */
  readonly historyFile: string | null;
  /** The history file's contents, read before the command: null when the file is not there. */
  readonly existingHistory: RecordedHistory | null;
  /** The modules the history names and the configuration does not enable (`ResolvedConfig.skipped`). */
  readonly skipped: readonly string[];
}

/** A refusal of the configuration file itself, with its findings in its message, each with its path. */
function configurationRefused(error: unknown, file: string): UmbraError {
  const findings = refusalFindings(error, file);
  const code = (error as UmbraError).code;
  return new UmbraError(
    code,
    `the configuration ${file} was refused (${findings.length} finding${findings.length === 1 ? "" : "s"}): ` +
      findings.map(findingText).join("; "),
    (error as UmbraError).details,
    { cause: error },
  );
}

/** Reads the configuration (see the module comment); rejects with its refusal, the redaction of its secrets with it. */
export async function readCommandConfig(options: {
  readonly file?: string | undefined;
  readonly cwd: string;
  /** Resolves with this history in place of the history file's, when the configuration names one (a restore's). */
  readonly history?: RecordedHistory;
}): Promise<CommandConfig> {
  const file = resolve(options.cwd, options.file ?? DEFAULT_CONFIG_FILE);
  let loaded: LoadedConfig;
  try {
    loaded = await loadConfig({ file, cwd: options.cwd });
  } catch (error) {
    throw configurationRefused(error, file);
  }
  const declarations = resolveDeclarations({ userModules: loaded.modules });
  const redact = redactor(configSecrets({ config: loaded, declarations }));
  let resolved: ResolvedConfig;
  try {
    const history = loaded.historyFile === null ? null : (options.history ?? loaded.history);
    resolved = resolveConfig({ data: loaded.data, file: loaded.file, declarations, history });
  } catch (error) {
    throw configurationRefused(error, loaded.file);
  }
  const { checked, core } = resolved;
  const settings = core.settings as PlainObject;
  return Object.freeze({
    file: loaded.file,
    checked,
    declarations,
    core,
    database: settings.database as unknown as DatabaseParts,
    developmentOptIn: settings.developmentOptIn === true,
    redact,
    historyFile: loaded.historyFile,
    existingHistory: loaded.history,
    skipped: resolved.skipped,
  });
}

/**
 * The committed height of a process's database: its cursor's height. It reads `blocks.height` alone, since it runs
 * before every read, the startup's check of the schema among them.
 */
export const commandCommittedHeight: CommittedHeight = cursorHeight;

/** The file whose presence tells that a PGlite directory holds a database (PGlite's own test before its `initdb`). */
export const PGLITE_DATABASE_MARK = "PG_VERSION";

/** Where a command's database is, and whether a PGlite directory holds a database yet. */
export type CommandTarget =
  | { readonly backend: "postgres"; readonly connection: PostgresConnection }
  | { readonly backend: "pglite"; readonly dataDir: string; readonly exists: boolean };

/** Where the database of `config` is (see the module comment); a PGlite database in memory refused. */
export function commandTarget(config: CommandConfig, cwd: string): CommandTarget {
  const target = databaseTarget(config.database);
  if (target.backend === "postgres") return target;
  if (target.dataDir === "memory://") {
    throw new UmbraError(
      "invalid-configuration",
      "the configuration's database is PGlite in memory, a database that exists only inside the process holding it: back " +
        "it up through that process (its backup), or configure a PGlite directory or a PostgreSQL database",
      { reason: "memory-database" },
    );
  }
  const dataDir = resolve(cwd, target.dataDir);
  return { backend: "pglite", dataDir, exists: isRegularFile(join(dataDir, PGLITE_DATABASE_MARK)) };
}

/** Opens the database of `target` (see the module comment), with `committedHeight` ({@link commandCommittedHeight}). */
export async function openCommandDatabase(
  target: CommandTarget,
  config: CommandConfig,
  committedHeight: CommittedHeight = commandCommittedHeight,
): Promise<Database> {
  if (target.backend === "postgres") {
    return openPostgres({ connection: target.connection, committedHeight, readConnections: 1 });
  }
  return openPglite({ dataDir: target.dataDir, committedHeight, developmentOptIn: config.developmentOptIn });
}

/**
 * Opens the target of `umbradb restore` as {@link openCommandDatabase} does. Under the opt-in, a PGlite directory that
 * does not exist is created first, with its missing parents, and `log` is told, naming the path as configured.
 *
 * The restore opens a target with no database only once its checks before loading have passed, so a refused restore
 * creates nothing.
 */
export async function openRestoreTarget(
  target: CommandTarget,
  config: CommandConfig,
  log: (line: string) => void = () => undefined,
): Promise<Database> {
  if (target.backend === "pglite" && config.developmentOptIn) {
    const created = createPgliteDirectory(target.dataDir);
    if (created !== null) log(createdDirectoryLine((config.database as PglitePathParts).path, created));
  }
  return openCommandDatabase(target, config);
}
