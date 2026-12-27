/**
 * `umbradb restore <file> [--config <file>] [--overwrite-history]`: restores a backup into the database the configuration file names
 * (`./configured.ts`), which must be empty, through `src/backup/restore.ts` (`restoreBackup`). This covers the checks
 * before loading, the file's SQL in one transaction on the writer connection, the owners and grants, and the contents
 * hash and the ledger state root, checked before the commit.
 *
 * A PGlite directory that is not there yet is created, with any missing parent directory, once the checks before
 * loading have passed (`openRestoreTarget`).
 *
 * - **The configuration file** (`--config`, or `umbradb.config.ts` in the working directory, as for `umbradb run`)
 *   gives the database and the opt-in (from its process's `core` revision); the history, which the backup's must equal
 *   up to its height; and the build, which must carry the backup's versions and migrations (the command's build with
 *   the file's user modules). With a `history` file, a module the backup records and the file does not enable is
 *   skipped, and a line names it: the build need not have it, and its tables are restored as they are.
 * - **The chain** the checks read is the configuration's node (`core-block-fetch`'s node source on one node client, as
 *   `umbradb run` reads it): its genesis hash, its finalized block at the backup's height and, with `core-ledger-state`
 *   in the history, its ledger state root there. The node client retries an unreachable node as a process does, each
 *   retry on stderr; Ctrl-C ends the command.
 * - **Refusals** (exit 1, nothing committed, the target left as it was): the restore's own refusal codes, the
 *   configuration's own and the database's failures. A wrong argument prints the usage (exit 2). Every text passes
 *   through the redaction of the file's secrets (the database and node URLs among them) and of any URL's credentials.
 */

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { nodeSourceOf } from "../backbone/core-block-fetch/node-source.js";
import { nodeOptionsOf } from "../backbone/core-chain/core-chain.js";
import { firstLine } from "../backup/backup.js";
import { readManifestLine } from "../backup/manifest.js";
import { type RestoreChain, type RestoreSeams, restoreBackup } from "../backup/restore.js";
import { type RecordedHistory, sameHistory, skippedText } from "../config/recorded-history.js";
import type { PlainObject } from "../config/plain-data.js";
import { redactor } from "../config/redact.js";
import { UmbraError } from "../db/errors.js";
import { NodeClient } from "../node/client.js";
import type { BlockSource } from "../runner/block-source.js";
import { type CommandConfig, commandTarget, openRestoreTarget, readCommandConfig } from "./configured.js";
import { manifestHistory, writeHistoryFile } from "./history.js";

/** The backup's recorded history; null when its manifest cannot be read, which the restore then refuses. */
async function backupHistory(file: string): Promise<RecordedHistory | null> {
  try {
    return manifestHistory(readManifestLine(await firstLine(file)));
  } catch {
    return null;
  }
}

/** `restore`'s arguments — one file, at most one `--config <file>`, nothing else —, or what is wrong with them. */
export function restoreArguments(
  args: readonly string[],
): { readonly file: string; readonly config?: string; readonly overwriteHistory?: true } | string {
  const { tokens } = parseArgs({
    args: [...args],
    options: { config: { type: "string" }, "overwrite-history": { type: "boolean" } },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const files: string[] = [];
  const configs: (string | undefined)[] = [];
  let overwriteHistory = false;
  for (const token of tokens) {
    if (token.kind === "positional") files.push(token.value);
    else if (token.kind === "option") {
      if (token.name === "overwrite-history" && token.value === undefined) overwriteHistory = true;
      else if (token.name === "config") configs.push(token.value);
      else return `unknown option ${token.rawName} of restore`;
    }
  }
  if (files.length !== 1) {
    return "restore takes one backup file: umbradb restore <file> [--config <file>] [--overwrite-history]";
  }
  if (configs.length > 1) return "restore takes --config once";
  const [config] = configs;
  if (configs.length === 1 && (config === undefined || config === "")) return "--config takes a value: the configuration file";
  return {
    file: files[0] as string,
    ...(config === undefined ? {} : { config }),
    ...(overwriteHistory ? { overwriteHistory: true as const } : {}),
  };
}

/** What the tests replace. */
export interface RestoreCommandSeams {
  /** The chain the checks read, in place of the configuration's node (an in-memory chain, a negative control's). */
  readonly source?: (config: CommandConfig) => BlockSource;
  /** The restore's own seams (`RestoreSeams`). */
  readonly restore?: RestoreSeams;
}

/** What {@link runRestore} runs. */
export interface RestoreCommandOptions {
  readonly file: string;
  readonly config?: string | undefined;
  readonly cwd: string;
  /** Where the node client's retries are told. */
  readonly log?: (line: string) => void;
  /** Where what the restore did besides restoring is told: the modules it skips, a PGlite directory it created. */
  readonly say?: (line: string) => void;
  /** Replaces a history file that holds another history than the backup's. */
  readonly overwriteHistory?: boolean;
}

/** What `umbradb restore` restored, or why it did not. */
export type RestoreOutcome =
  | { readonly restored: true; readonly line: string }
  | { readonly restored: false; readonly error: unknown; readonly line: string };

/** What a restore's chain is, and what closes it. */
interface Chain {
  readonly chain: RestoreChain;
  close(): Promise<void>;
}

/**
 * The restore's chain (see the module comment): the configuration's node — one node client, `core-block-fetch`'s node
 * source over it.
 */
function chainOf(config: CommandConfig, seams: RestoreCommandSeams, log: (line: string) => void): Chain {
  const options = nodeOptionsOf(config.core.settings as PlainObject);
  if (seams.source !== undefined) return { chain: { source: seams.source(config) }, close: async () => undefined };
  if (options === null) throw new Error("umbradb restore: the configuration's core entry has no node");
  const client = new NodeClient({
    ...options,
    onRetry: (retry) => log(`node retries in ${retry.delayMs} ms (${retry.operation}, attempt ${retry.attempt})`),
  });
  const source = nodeSourceOf(config.core, { nodeClient: client });
  return {
    chain: { source },
    async close() {
      await source.close();
      await client.close();
    },
  };
}

/** Runs the command (see the module comment); resolves with the line it prints. */
export async function runRestore(options: RestoreCommandOptions, seams: RestoreCommandSeams = {}): Promise<RestoreOutcome> {
  let redact = redactor([]);
  let close: (() => Promise<void>) | undefined;
  try {
    const file = resolve(options.cwd, options.file);
    const history = await backupHistory(file);
    const config = await readCommandConfig({ file: options.config, cwd: options.cwd, ...(history === null ? {} : { history }) });
    redact = config.redact;
    // The configuration's history file is written from the backup; one holding another history is left alone.
    const historyFile = history === null ? null : config.historyFile;
    const differs = config.existingHistory !== null && !sameHistory(config.existingHistory, history as RecordedHistory);
    if (historyFile !== null && differs && options.overwriteHistory !== true) {
      throw new UmbraError(
        "backup-history-mismatch",
        `the history file ${historyFile} holds another history than the backup's: remove it, or restore with ` +
          "--overwrite-history",
        { reason: "history-file-differs", file: historyFile },
      );
    }
    const log = (line: string) => options.log?.(redact.text(`umbradb restore: ${line}`));
    const say = (line: string) => options.say?.(redact.text(`umbradb restore: ${line}`));
    const skipping = skippedText(config.skipped);
    if (skipping !== null) say(skipping);
    const target = commandTarget(config, options.cwd);
    const { chain, close: closeChain } = chainOf(config, seams, log);
    close = closeChain;
    const { manifest } = await restoreBackup(
      {
        file,
        target: target.backend === "postgres" ? { backend: "postgres" } : { backend: "pglite", exists: target.exists },
        open: () => openRestoreTarget(target, config, say),
        config: config.checked,
        declarations: config.declarations,
        core: config.core,
        ...chain,
      },
      seams.restore,
    );
    const next = BigInt(manifest.height) + 1n;
    let line =
      `umbradb restore: restored ${file}: height ${manifest.height}; the database resumes from ${next}`;
    if (historyFile !== null) {
      try {
        await writeHistoryFile(historyFile, history as RecordedHistory);
        line += `; its history is in ${historyFile}`;
      } catch (error) {
        const why = `the database is restored, but its history could not be written to ${historyFile}: ${String(error)}; ` +
          "write it with umbradb history export";
        return { restored: false, error, line: redact.text(`umbradb restore: ${why}`) };
      }
    }
    return { restored: true, line: redact.text(line) };
  } catch (error) {
    const what = error instanceof UmbraError ? `${error.code}: ${error.message}` : `failed: ${String(error)}`;
    return { restored: false, error, line: redact.text(`umbradb restore: ${what}`) };
  } finally {
    await close?.();
  }
}
