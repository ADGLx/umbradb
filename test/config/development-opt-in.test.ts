import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseOptions, databaseTarget, openConfiguredDatabase } from "../../src/config/database.js";
import { checkHistory, graphInputOf } from "../../src/config/history.js";
import { loadConfig } from "../../src/config/load.js";
import { processCoreEntry } from "../../src/config/process.js";
import { validateConfig } from "../../src/config/validate.js";
import type { CommittedHeight } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import { resolveGraph } from "../../src/modules/graph.js";
import { REPOSITORY } from "./config-fixtures.js";
import { build, DEVTOOL } from "./history-fixtures.js";

/**
 * The development-only features refuse without the `core` entry's `developmentOptIn`, naming the feature (`[CI]`).
 * Each goes through a configuration file, loaded, validated and taken to where the refusal is made:
 *
 * - PGlite: the `database` setting of the process's `core` revision (the latest of the build's version) opens the
 *   database (`openConfiguredDatabase`), and `openPglite` refuses without the opt-in before anything is created;
 * - a development-only module: the requirement graph refuses it (`development-opt-in-required`), given the history
 *   check's opt-in;
 * - `sweep: "off"`: the history check refuses it. This is the configuration side only; the sweep itself is tested
 *   elsewhere.
 *
 * Backups of a private database, the fourth development-only feature, are tested elsewhere, and so is "startup
 * refuses" through the runner's refused state.
 */

/** The configuration's builders and the test modules, imported by absolute path as an operator's file imports them. */
const CONFIG = join(REPOSITORY, "src", "config", "index.js");
const MODULES = join(REPOSITORY, "test", "config", "history-fixtures.js");

let directory = "";

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "umbradb-4-3-"));
  writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
});

afterAll(() => {
  if (directory !== "") rmSync(directory, { recursive: true, force: true });
});

let files = 0;

/** A configuration file whose entries are `entries` (TypeScript source), written and loaded as startup loads it. */
async function load(entries: string) {
  const file = join(directory, `umbradb-${++files}.config.ts`);
  writeFileSync(
    file,
    [
      `import { coreEntry, defineConfig } from ${JSON.stringify(CONFIG)};`,
      `import { DEVTOOL } from ${JSON.stringify(MODULES)};`,
      "",
      'const settings = { network: "preprod", node: "ws://127.0.0.1:9944" } as const;',
      "",
      `export default defineConfig({ entries: [${entries}] });`,
      "",
    ].join("\n"),
  );
  return loadConfig({ file, cwd: globalThis.process.cwd() });
}

const noHeight: CommittedHeight = async () => null;

/** The `UmbraError` `run` rejects with; fails the test otherwise. */
async function refusal(run: () => Promise<unknown>): Promise<UmbraError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(UmbraError);
    return error as UmbraError;
  }
  return expect.unreachable("expected a refusal");
}

describe("PGlite refuses without developmentOptIn, through a configuration file", () => {
  it("refuses a PGlite path naming PGlite and the opt-in, creating nothing; opens it with the opt-in", async () => {
    const dataDir = join(directory, "pglite-data");
    const coreOf = (optIn: string) =>
      `coreEntry({ start: 0, config: { ...settings, database: ${JSON.stringify({ kind: "pglite", path: dataDir })}${optIn} } })`;
    const declarations = build([]);
    const without = processCoreEntry(validateConfig({ config: await load(coreOf("")), declarations }));
    const error = await refusal(() => openConfiguredDatabase(without, { committedHeight: noHeight, cwd: globalThis.process.cwd() }));
    expect(error.code).toBe("development-opt-in-required");
    expect(error.details).toEqual({ feature: "pglite" });
    for (const words of ["PGlite", "developmentOptIn: true"]) expect(error.message).toContain(words);
    expect(existsSync(dataDir)).toBe(false);
    const withOptIn = processCoreEntry(
      validateConfig({ config: await load(coreOf(", developmentOptIn: true")), declarations }),
    );
    const db = await openConfiguredDatabase(withOptIn, { committedHeight: noHeight, cwd: globalThis.process.cwd() });
    try {
      expect(await db.read((read) => read.query("SELECT 1 AS one"))).toEqual([{ one: 1 }]);
    } finally {
      await db.close();
    }
    expect(existsSync(dataDir)).toBe(true);
  });

  it("refuses PGlite in memory, and takes the opt-in of the latest core revision (option A)", async () => {
    const declarations = build([]);
    const process = async (entries: string) =>
      processCoreEntry(validateConfig({ config: await load(entries), declarations }));
    const earlierOnly = await process(
      'coreEntry({ start: 0, config: { ...settings, database: { kind: "pglite", memory: true }, developmentOptIn: true } }), ' +
        'coreEntry({ start: 10, config: { ...settings, database: { kind: "pglite", memory: true } } })',
    );
    expect((await refusal(() => openConfiguredDatabase(earlierOnly, { committedHeight: noHeight, cwd: globalThis.process.cwd() }))).details).toEqual({ feature: "pglite" });
    const latest = await process(
      'coreEntry({ start: 0, config: { ...settings, database: { kind: "pglite", memory: true } } }), ' +
        'coreEntry({ start: 10, config: { ...settings, database: { kind: "pglite", memory: true }, developmentOptIn: true } })',
    );
    const db = await openConfiguredDatabase(latest, { committedHeight: noHeight, cwd: globalThis.process.cwd() });
    await db.close();
  });

  it("maps the database parts to a backend: PGlite in memory, a PGlite directory, PostgreSQL (the note)", () => {
    expect(databaseTarget({ kind: "pglite", memory: true })).toEqual({ backend: "pglite", dataDir: "memory://" });
    expect(databaseTarget({ kind: "pglite", path: "/var/lib/umbradb" })).toEqual({ backend: "pglite", dataDir: "/var/lib/umbradb" });
    expect(databaseTarget({ kind: "pglite", path: "data/db" })).toEqual({ backend: "pglite", dataDir: "data/db" });
    const parts = { host: "db", port: 5432, user: "u", password: "p", name: "x", ssl: "require" } as const;
    expect(databaseTarget({ kind: "postgres", ...parts })).toEqual({ backend: "postgres", connection: parts });
    const { password: _password, ...withoutPassword } = parts;
    expect(databaseTarget({ kind: "postgres", ...withoutPassword })).toEqual({ backend: "postgres", connection: withoutPassword });
  });

  it("passes the revision's developmentOptIn to PGlite and its fullPageWritesOffAllowed to PostgreSQL", async () => {
    const declarations = build([]);
    const process = async (config: string) =>
      processCoreEntry(validateConfig({ config: await load(`coreEntry({ start: 0, config: { ...settings, ${config} } })`), declarations }));
    const options = { committedHeight: noHeight, cwd: globalThis.process.cwd() };
    expect(databaseOptions(await process('database: { kind: "pglite", memory: true }'), options)).toEqual({
      backend: "pglite",
      options: { dataDir: "memory://", committedHeight: noHeight, developmentOptIn: false },
    });
    expect(databaseOptions(await process('database: { kind: "pglite", memory: true }, developmentOptIn: true'), options).options).toMatchObject({
      developmentOptIn: true,
    });
    const postgres = 'database: { kind: "postgres", host: "db", user: "u", name: "x" }';
    expect(databaseOptions(await process(`${postgres}, developmentOptIn: true`), options)).toEqual({
      backend: "postgres",
      options: {
        connection: { host: "db", port: 5432, user: "u", name: "x", ssl: "require" },
        committedHeight: noHeight,
        fullPageWritesOffAllowed: false,
      },
    });
    expect(
      databaseOptions(await process(`${postgres}, fullPageWritesOffAllowed: true`), options).options,
    ).toMatchObject({ fullPageWritesOffAllowed: true });
  });

  it("does not ask PostgreSQL for the opt-in (it is no development-only feature)", async () => {
    const declarations = build([]);
    const entry = processCoreEntry(
      validateConfig({
        config: await load(
          'coreEntry({ start: 0, config: { ...settings, database: { kind: "postgres", host: "127.0.0.1", port: 1, ' +
            'user: "u", name: "none" } } })',
        ),
        declarations,
      }),
    );
    // No connection is made until one is needed (`openPostgres`): opening succeeds, and closing it is harmless.
    const db = await openConfiguredDatabase(entry, { committedHeight: noHeight, cwd: globalThis.process.cwd() });
    await db.close();
  });
});

describe("a development-only module refuses without developmentOptIn, through a configuration file", () => {
  /** Loads `entries`, validates them and resolves the graph on a new database, as startup does. */
  async function resolve(entries: string) {
    const declarations = build([DEVTOOL]);
    const config = validateConfig({ config: await load(entries), declarations });
    const check = checkHistory({ config, cursor: null, declarations, history: [], process: processCoreEntry(config) });
    return resolveGraph(graphInputOf(check, declarations));
  }

  const devtool = "DEVTOOL.entry({ start: 0, config: {} })";

  it("refuses it naming the module and the feature, and accepts it with the opt-in", async () => {
    const error = await refusal(() => resolve(`coreEntry({ start: 0, config: { ...settings, database: { kind: "pglite", memory: true } } }), ${devtool}`));
    expect(error.code).toBe("development-opt-in-required");
    expect(error.details).toEqual({ feature: "development-only-module", module: "devtool" });
    for (const words of ["devtool", "developmentOptIn: true"]) expect(error.message).toContain(words);
    const graph = await resolve(
      `coreEntry({ start: 0, config: { ...settings, database: { kind: "pglite", memory: true }, developmentOptIn: true } }), ${devtool}`,
    );
    expect(graph.segments.get("devtool")).toEqual([{ from: 0n, to: null }]);
  });

  it("takes the opt-in of the latest core revision of the build's version (option A)", async () => {
    const earlierOnly =
      'coreEntry({ start: 0, config: { ...settings, database: { kind: "pglite", memory: true }, developmentOptIn: true } }), ' +
      `coreEntry({ start: 10, config: { ...settings, database: { kind: "pglite", memory: true } } }), ${devtool}`;
    expect((await refusal(() => resolve(earlierOnly))).details).toEqual({ feature: "development-only-module", module: "devtool" });
  });
});

describe("sweep: off refuses without developmentOptIn, through a configuration file", () => {
  it("refuses it naming the feature, and accepts it with the opt-in", async () => {
    const declarations = build([]);
    const check = async (optIn: string) => {
      const config = validateConfig({
        config: await load(`coreEntry({ start: 0, config: { ...settings, database: { kind: "pglite", memory: true }, sweep: "off"${optIn} } })`),
        declarations,
      });
      return checkHistory({ config, cursor: null, declarations, history: [], process: processCoreEntry(config) });
    };
    const error = await refusal(() => check(""));
    expect(error.code).toBe("development-opt-in-required");
    expect(error.details.feature).toBe("sweep-off");
    expect((await check(", developmentOptIn: true")).writes).toHaveLength(1);
  });
});
