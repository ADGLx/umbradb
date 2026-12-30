import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXIT } from "../../src/cli/command.js";
import { skippedText } from "../../src/config/recorded-history.js";
import { type CliProject, cliProject, inProcess } from "../cli/cli-fixtures.js";
import {
  BACKUP_BACKENDS,
  type BackupBackend,
  type BackupDatabase,
  catalogOf,
  startTicker,
  type TickerConfig,
  tickerModule,
  writeTickerConfig,
} from "./backup-fixtures.js";
import { backupAt, chain, codeIn, emptied, restoreRun } from "./restore-fixtures.js";

/**
 * A module the backup's history records and the configuration does not enable is skipped, on PostgreSQL 18.6 and PGlite
 * 0.5.10. `ticker` ran up to the backup's height. The configuration names a history file and lists only the core, with:
 * - a build that has no `ticker`;
 * - a build that has it, with a required operational setting nobody gave.
 *
 * Each restores, starts, follows the chain, stops and starts again, naming the module once per command, with the
 * module's tables, owners and record as they were. `ticker` enabled after that goes on in its own tables.
 */

const TEST_TIMEOUT_MS = 900_000;
/** The backup's height. */
const H = 12n;
const SKIPPED = skippedText(["ticker"]) as string;

let project: CliProject;
let dir: string;
let files = 0;

beforeAll(async () => {
  project = await cliProject();
  project.write("ticker.ts", tickerModule(project.builders));
  project.write("ticker-needy.ts", tickerModule(project.builders, { requiredSetting: "folder" }));
  dir = mkdtempSync(join(tmpdir(), "umbradb-skipped-"));
  await Promise.all(BACKUP_BACKENDS.map((backend) => backend.start()));
  process.env.UMBRADB_PG_DUMP = (BACKUP_BACKENDS[0] as BackupBackend).env().UMBRADB_PG_DUMP;
}, 300_000);

afterAll(async () => {
  delete process.env.UMBRADB_PG_DUMP;
  await Promise.all(BACKUP_BACKENDS.map((backend) => backend.stop()));
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  project?.remove();
}, 120_000);

/** Runs the process of `config` to `stop`, where its core stops; its log. */
async function runTo(config: string, stop: bigint): Promise<readonly string[]> {
  const ticker = await startTicker(config, stop + 5n);
  try {
    const ended = await ticker.handle.ended;
    expect(ended, ticker.lines.join("\n")).toMatchObject({ kind: "stopped", height: stop });
  } finally {
    await ticker.handle.stop();
  }
  return ticker.lines;
}

/** The lines of `ticker`'s schema in the catalogs, owners and privileges. */
const catalogLines = async (db: BackupDatabase) => (await catalogOf(db)).filter((line) => / ticker\./.test(line));

/**
 * `ticker`'s tables whole, the capture triggers on them, and the owner of everything in its schema. The other roles'
 * read grants are left out: a restore gives them back to the enabled modules' schemas, and a start that enables the
 * module makes them.
 */
async function tickerOf(db: BackupDatabase): Promise<Record<string, unknown>> {
  return {
    rows: await db.query("SELECT height::text, note FROM ticker.rows ORDER BY height"),
    tally: await db.query("SELECT height::text, total::text FROM ticker.tally"),
    log: await db.query("SELECT id, height::text FROM ticker.log ORDER BY id"),
    triggers: await db.query(
      `SELECT t.tgrelid::regclass::text AS "table", t.tgname::text AS name FROM pg_trigger t
         WHERE NOT t.tgisinternal AND t.tgrelid::regclass::text LIKE 'ticker.%' ORDER BY 1, 2`,
    ),
    owned: (await catalogLines(db)).filter((line) => !line.startsWith("default ")).map((line) => line.replace(/ acl=.*$/, "")),
  };
}

/** The core's and `ticker`'s recorded revisions. */
const recordOf = (db: BackupDatabase) =>
  db.query("SELECT entry_id AS id, start::text, stop::text, provides FROM core_chain.config ORDER BY 1, 2, start");

const PROVIDES = ["ticker-log", "ticker-rows"];

describe.each(BACKUP_BACKENDS)("a recorded module the configuration does not enable, on $name", (backend) => {
  it.each([
    ["which the build does not have", { carried: false }],
    ["which the build has, its required operational setting not given", { module: "./ticker-needy.ts" }],
  ] as const)(
    "%s: the backup restores, starts, stops and starts again with its tables as they were, and it can be enabled later",
    async (_what, build) => {
      const { file, source } = await backupAt(project, backend, H, join(dir, `${++files}.backup`));
      const before = await tickerOf(source);
      expect(before.triggers).not.toEqual([]);
      const catalog = await catalogLines(source);
      const routine = catalog.filter((line) => line.startsWith("routine "));
      const db = await backend.database();
      const history = `skipped-${files}.json`;
      const config = (options: Partial<TickerConfig> = {}) =>
        writeTickerConfig(project, { database: db.setting, history, entry: null, ...build, ...options });

      const restored = await restoreRun(project, file, config(), chain(H + 10n));
      expect(restored.code, restored.stderr).toBe(EXIT.ok);
      expect(restored.stdout.split("\n").filter((line) => line.includes(SKIPPED))).toHaveLength(1);
      expect(await tickerOf(db)).toEqual(before);
      // No role the module did not name may run its routine.
      expect((await catalogLines(db)).filter((line) => line.startsWith("routine "))).toEqual(routine);

      for (const stop of [H + 5n, H + 8n]) {
        const lines = await runTo(config({ stop: Number(stop) }), stop);
        expect(lines.filter((line) => line.includes(SKIPPED))).toHaveLength(1);
        expect(await tickerOf(db)).toEqual(before);
        expect((await recordOf(db)).filter((row) => row.id === "ticker")).toEqual([
          { id: "ticker", start: "1", stop: String(H), provides: PROVIDES },
        ]);
      }

      const exported = await inProcess(["history", "export", "--config", config()], project.dir);
      expect(exported, exported.stderr).toMatchObject({ code: EXIT.ok });
      const later = H + 12n;
      const enabled = writeTickerConfig(project, { database: db.setting, history, entry: "ticker.entry({ start: 0, config: {} })", stop: Number(later) });
      expect((await runTo(enabled, later)).filter((line) => line.includes("skipping"))).toEqual([]);
      expect((await recordOf(db)).filter((row) => row.id === "ticker")).toEqual([
        { id: "ticker", start: "1", stop: String(H), provides: PROVIDES },
        { id: "ticker", start: String(H + 9n), stop: null, provides: PROVIDES },
      ]);
      const heights = (await db.query("SELECT height::text FROM ticker.rows ORDER BY rows.height")).map((row) => Number(row.height));
      expect(heights).toEqual([...Array.from({ length: Number(H) }, (_, i) => i + 1), 21, 22, 23, 24]);
      expect(await catalogLines(db)).toEqual(catalog);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "is refused when it is enabled and the build does not have it, and when the configuration names no history file",
    async () => {
      const { file } = await backupAt(project, backend, H, join(dir, `${++files}.backup`));
      const db = await backend.database();
      const refused = async (options: Partial<TickerConfig>) => {
        const config = writeTickerConfig(project, { database: db.setting, carried: false, entry: null, ...options });
        const result = await restoreRun(project, file, config, chain(H + 10n));
        expect(result.code).toBe(EXIT.failed);
        expect(await emptied(backend, db)).toBe(true);
        return result.stderr;
      };
      const enabled = await refused({ history: `refused-${files}.json`, entry: 'versionEntry({ id: "ticker", start: 0, version: "1.0.0", config: {} })' });
      expect(codeIn(enabled)).toBe("invalid-configuration");
      expect(enabled).toContain("this build has no module ticker");
      const unnamed = await refused({});
      expect(codeIn(unnamed)).toBe("backup-history-mismatch");
      expect(unnamed).toContain("leave it out by naming a history file");
    },
    TEST_TIMEOUT_MS,
  );
});
