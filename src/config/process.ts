/**
 * Which `core` revision's operational settings the process uses.
 *
 * Every revision has its own settings, and a callback for height h gets the settings of the revision covering h. But
 * most of the `core` entry's fields are operational: they describe the process, not a height (`database`, `node`,
 * `listen`, `tls`, the timeouts, `fullPageWritesOffAllowed`, `developmentOptIn`). Also, the database must be opened
 * with one revision's `database` before the cursor can be read.
 *
 * So the process takes every operational field from one revision for its whole run: the latest `core` revision (by
 * start) whose version is the build's. That is the one the operator wrote last, and it is known before the database is
 * opened. An earlier revision's operational fields are validated but not used; its data fields are what the history
 * records for its heights.
 *
 * Pure: the browser build uses it as it is.
 */

import { UmbraError } from "../db/errors.js";
import { buildCoreVersion } from "./build.js";
import { CORE_ENTRY_ID } from "./entries.js";
import type { CheckedConfig, CheckedEntry } from "./validate.js";

/**
 * The `core` revision whose operational settings the process runs with: the latest by start whose version is the
 * build's, with its parsed settings (every default applied).
 *
 * Throws `invalid-configuration` (`details { file, reason: "no-build-core-revision" }`, not retryable) when the
 * configuration has no `core` revision of the build's version, i.e. every `core` entry was written with
 * `versionEntry`. Nothing then gives the process a validated `database`, `node` or any other operational field.
 */
export function processCoreEntry(config: CheckedConfig): CheckedEntry {
  const latest = latestBuildCoreEntry(config);
  if (latest !== undefined) return latest;
  const where = config.file === null ? "the configuration" : `the configuration ${config.file}`;
  throw new UmbraError(
    "invalid-configuration",
    `${where} has no core revision of this build's version (core ${buildCoreVersion().umbradb}): the process ` +
      "takes its operational settings — database, node, listen, the timeouts, developmentOptIn — from the latest " +
      "core revision of the build's version, and every core entry here is a versionEntry of " +
      "another version; add coreEntry({ start, config }) for this build",
    { file: config.file, reason: "no-build-core-revision" },
  );
}

/**
 * The revision {@link processCoreEntry} takes, or undefined when the configuration has none: for a reader of an
 * operational setting that has defaults of its own (`core-ledger-state`'s `reclamationCache`).
 */
export function latestBuildCoreEntry(config: Pick<CheckedConfig, "entries">): CheckedEntry | undefined {
  const own = config.entries.filter((entry) => entry.id === CORE_ENTRY_ID && entry.buildVersion);
  return own.reduce<CheckedEntry | undefined>((found, entry) => (found === undefined || entry.start > found.start ? entry : found), undefined);
}
