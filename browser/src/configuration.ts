/**
 * What a browser build's configuration module gives. The page bundles its configuration, just as `umbradb run` takes
 * the configuration file and the file's `modules` export as its user modules. But some of it is known only when the
 * page runs: the node it was pointed at, where its database lives, and S.
 *
 * So the module's default export makes each process's configuration data from the run ({@link BrowserRun}), together
 * with the user modules its build carries. The process worker hands the data to the runner, which requires it to be
 * plain data and validates it as it would a file.
 */

import type { PgliteMemoryParts, PglitePathParts } from "../../src/config/database-parts.js";

/** What the page knows when it starts a process (see the module comment). */
export interface BrowserRun {
  /** The node's WebSocket URL: the page's `node` parameter. */
  readonly node: string;
  /** Where the database lives: `memory`, or a name in the origin's private file system (OPFS). */
  readonly storage: string;
  /**
   * S: the node's finalized head when this database was created, kept by the page for an OPFS database, or the
   * restored backup's S.
   */
  readonly start: number;
  /** Every parameter of the page's address, as text (a configuration may read its own). */
  readonly params: Readonly<Record<string, string>>;
}

/** One process's configuration: its data (`{ entries }`, as a file's default export) and its user modules. */
export interface ProcessConfiguration {
  readonly data: unknown;
  readonly modules: readonly unknown[];
}

/** A configuration module's default export (see the module comment). */
export interface BrowserConfiguration {
  /** The process's. */
  core(run: BrowserRun): ProcessConfiguration;
}

/**
 * The `database` setting of `storage`, as parts: PGlite in memory, or a `path` that names a database in the origin's
 * private file system.
 */
export function databaseOf(storage: string): PgliteMemoryParts | PglitePathParts {
  return storage === "memory" ? { kind: "pglite", memory: true } : { kind: "pglite", path: storage };
}

/** `data` with the development opt-in set on every `core` entry, since the browser build always sets it. */
export function withDevelopmentOptIn(data: unknown): unknown {
  if (data === null || typeof data !== "object" || !Array.isArray((data as { entries?: unknown }).entries)) return data;
  const entries = (data as { entries: unknown[] }).entries.map((entry) => {
    if (entry === null || typeof entry !== "object" || (entry as { id?: unknown }).id !== "core") return entry;
    const config = (entry as { config?: unknown }).config;
    const settings = config !== null && typeof config === "object" ? config : {};
    return { ...entry, config: { ...settings, developmentOptIn: true } };
  });
  return { ...data, entries };
}
