import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAdminServer } from "../../src/admin/server.js";
import { EXIT, runProcessCommand, USAGE } from "../../src/cli/command.js";
import { startWithoutAdmin } from "../runner/process-build.js";
import type { ProcessHandle, EngineInput } from "../../src/runner/process.js";
import { ask, statusWhen } from "../admin/admin-harness.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { type CliProject, cliProject, inProcess } from "./cli-fixtures.js";
import {
  adminPortIn,
  chainNode,
  exitWithin,
  HEAD,
  runCoreSettings,
  runInChild,
  statsConfig,
  statsModule,
} from "./run-fixtures.js";

/**
 * User modules from the configuration file `[CI]`, the `umbradb run` half. `umbradb run` on a file that imports the
 * user module `stats`, exports `modules = [stats]` and lists `stats.entry({ … })` runs `stats`: every height from S to
 * the node's head commits a row of `stats` with its setting. This runs on PostgreSQL 18.6 and PGlite 0.5.10, both in
 * this process (`runProcessCommand` with the test's own signal source) and through the command itself in a child
 * process (the bundled `src/cli/main.ts`: Node.js's own type stripping, a real SIGTERM, the exit code).
 *
 * The process is what the command builds: UmbraDB's backbone, the node source (`nodeSourceOf`) on the `core` entry's
 * `node` (a tape node serving a synthetic chain, `./run-fixtures.ts`), and the admin endpoints, served by default and
 * here on `127.0.0.1:0`.
 *
 * Also covered:
 * - a file listing a module that it does not export and UmbraDB does not ship is refused, naming the module. This is
 *   a refusal of the configuration itself: the process logs it finding by finding and ends, and the command exits 1
 *   with no signal (the admin side is `test/admin/refused-configuration.test.ts`);
 * - a halted process stays up until signalled and exits 1;
 * - SIGINT stops it as SIGTERM does;
 * - `run`'s arguments;
 * - the committed negative control, a run that ignores the file's modules.
 */

/** How long a process may take to reach the head, and to exit after its signal, on a loaded machine. */
const PATIENCE_MS = Number(process.env.UMBRADB_TEST_PATIENCE_MS ?? 240_000);

let project: CliProject;

beforeAll(async () => {
  project = await cliProject({ cli: true });
  project.write("stats.ts", statsModule(project.builders));
}, 120_000);

afterAll(() => project?.remove());

let files = 0;
/** A configuration file under its own name (Node.js caches a file's first evaluation), relative to the project. */
function write(options: Parameters<typeof statsConfig>[1]): string {
  files += 1;
  const name = `run-${files}.config.ts`;
  project.write(name, statsConfig(project.builders, options));
  return name;
}

/** The rows `stats` wrote, as `height label` lines. */
async function statsRows(db: ProcessDatabase): Promise<string[]> {
  const rows = await db.query("SELECT height::int AS h, label FROM stats.rows ORDER BY height");
  return rows.map((row) => `${row.h} ${row.label}`);
}

/** Every height from S = 1 to the head, as `stats` writes them with its label `label`. */
const everyHeight = (label: string) => Array.from({ length: Number(HEAD) }, (_, i) => `${i + 1} ${label}`);

/**
 * The command's result once it ended by itself — no signal sent —, or null when it had not within `PATIENCE_MS` (it is
 * then stopped with SIGTERM, so that the test ends).
 */
async function endedByItself(running: ReturnType<typeof runHere>) {
  const result = await Promise.race([running.result, sleep(PATIENCE_MS, null)]);
  if (result === null) {
    running.signals.emit("SIGTERM");
    await running.result;
  }
  return result;
}

/** Waits until `check` holds or `patienceMs` passed (then fails with `what`). */
async function until(check: () => boolean, what: () => string, patienceMs = PATIENCE_MS): Promise<void> {
  const deadline = Date.now() + patienceMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what()}`);
    await sleep(20);
  }
}

/**
 * `umbradb run --config <file>` in this process: the command of `COMMANDS.run` with the test's signals and a view of
 * its handle; resolves once the handle exists.
 */
function runHere(args: readonly string[], seams: Parameters<typeof runProcessCommand>[0] = {}) {
  const signals = new EventEmitter();
  let handle: ProcessHandle | undefined;
  const run = runProcessCommand({
    ...seams,
    signals,
    started: (started) => {
      handle = started;
    },
  });
  const result = inProcess(["run", ...args], project.dir, { run });
  return {
    signals,
    result,
    handle: () => handle,
    async status() {
      await until(() => handle !== undefined, () => "the process was never started");
      return (handle as ProcessHandle).status();
    },
  };
}

describe.each(PROCESS_BACKENDS)("umbradb run runs the user module the file exports, on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("in this process: stats runs at every height to the head, and SIGTERM ends the command with exit 0", async () => {
    const tape = await chainNode();
    try {
      const db = await backend.database();
      const file = write({ core: runCoreSettings(db.setting, tape.url), statsConfig: '{ label: "here" }' });
      const run = runHere(["--config", file]);
      await reachHead(run);
      expect((await run.status()).state).toBe("following");
      run.signals.emit("SIGTERM");
      const result = await run.result;
      expect(result.code).toBe(EXIT.ok);
      expect(result.stdout).toBe("");
      // The admin endpoints were served by default, on the file's listen.admin.
      expect(adminPortIn(result.stderr)).not.toBeNull();
      expect(result.stderr).not.toMatch(/startup refused|processing halted/);
      expect(await statsRows(db)).toEqual(everyHeight("here"));
      // The command stopped listening for the signals once the process closed.
      expect(run.signals.listenerCount("SIGTERM") + run.signals.listenerCount("SIGINT")).toBe(0);
    } finally {
      await tape.close();
    }
  }, PATIENCE_MS * 2);

  it("through the command in a child process: stats runs, /status shows the head, SIGTERM exits 0", async () => {
    const tape = await chainNode();
    try {
      const db = await backend.database();
      const file = write({ core: runCoreSettings(db.setting, tape.url), statsConfig: '{ label: "child" }' });
      const run = runInChild(project, ["--config", file]);
      try {
        const port = await run.adminPort(PATIENCE_MS);
        const status = await headAt(port);
        expect(status.state).toBe("following");
        run.child.kill("SIGTERM");
        expect(await exitWithin(run, PATIENCE_MS)).toBe(EXIT.ok);
        expect(run.stdout()).toBe("");
        expect(run.stderr()).not.toMatch(/startup refused|processing halted/);
        // Nothing listens once it exited: the admin listener closed with the process.
        expect((await ask(`http://127.0.0.1:${port}`, "/health/live")).status).toBeNull();
      } finally {
        run.child.kill("SIGKILL");
      }
      expect(await statsRows(db)).toEqual(everyHeight("child"));
    } finally {
      await tape.close();
    }
  }, PATIENCE_MS * 2);
});

describe("umbradb run: a refusal, SIGINT, its arguments (PGlite 0.5.10)", () => {
  const backend = PROCESS_BACKENDS.find((one) => one.kind === "pglite") as ProcessBackend;
  beforeAll(() => backend.start());
  afterAll(() => backend.stop());

  it("a file listing stats that it does not export is refused naming stats: the process logs it and ends, exit 1 unsignalled", async () => {
    const db = await backend.database();
    const file = write({ core: runCoreSettings(db.setting, "ws://127.0.0.1:9/node"), modules: null });
    const run = runInChild(project, ["--config", file]);
    try {
      // A refusal of the configuration itself ends the process: no signal is sent, no admin listener opened.
      expect(await exitWithin(run, PATIENCE_MS)).toBe(EXIT.failed);
      expect(run.stderr()).toMatch(/^startup refused: invalid-configuration \(1 finding\); the process ends$/m);
      expect(run.stderr()).toMatch(
        /^startup refused: entries\[1\]\.id \(stats from 1\): this build has no module stats: .* \[invalid-configuration entry-id\]$/m,
      );
      expect(adminPortIn(run.stderr())).toBeNull();
      // The process logged the finding; the command adds none of its own.
      expect(run.stderr()).not.toContain("umbradb run:");
    } finally {
      run.child.kill("SIGKILL");
    }
    // Nothing of stats was created: startup refused before the database opened.
    expect(existsSync(db.directory as string)).toBe(false);
  }, PATIENCE_MS * 2);

  it("a process whose processing halted stays up halted until SIGTERM, then the command exits 1", async () => {
    const tape = await chainNode();
    try {
      const db = await backend.database();
      // stats's on-db-write fails: its table refuses the label it writes (a CHECK).
      project.write("refusing.ts", statsModule(project.builders).replace("label text NOT NULL", "label text NOT NULL CHECK (label <> 'boom')"));
      const file = write({ core: runCoreSettings(db.setting, tape.url), statsConfig: '{ label: "boom" }', statsFile: "./refusing.ts" });
      const run = runHere(["--config", file]);
      await until(() => run.handle()?.status().state === "halted", () => `halted: ${run.handle()?.status().state}`);
      expect(run.handle()?.status().reason).toMatchObject({ code: "database-error", module: "stats", point: "on-db-write" });
      run.signals.emit("SIGTERM");
      const result = await run.result;
      expect(result.code).toBe(EXIT.failed);
      expect(result.stderr).toMatch(/^processing halted \(database-error\)/m);
    } finally {
      await tape.close();
    }
  }, PATIENCE_MS * 2);

  it("a file that cannot be loaded is refused by startup as itself, which logs why and ends: exit 1 unsignalled", async () => {
    // The tests' startProcess, which serves no admin endpoints (none opens here anyway: the refusal ends the process
    // before any listener, which test/admin/refused-configuration.test.ts checks with the runner's own).
    const run = runHere(["--config", "no-such.config.ts"], { start: startWithoutAdmin });
    const result = await endedByItself(run);
    expect(result?.code).toBe(EXIT.failed);
    expect((await run.status()).reason?.code).toBe("invalid-configuration");
    expect(result?.stderr).toMatch(/^startup refused: invalid-configuration \(1 finding\); the process ends$/m);
    expect(result?.stderr).toMatch(
      /^startup refused: .*no-such\.config\.ts: no configuration file at .*no-such\.config\.ts.* \[invalid-configuration file-not-found\]$/m,
    );
    expect(result?.stderr).not.toContain("umbradb run:");
  }, PATIENCE_MS * 2);

  it("without --config it runs umbradb.config.ts of the working directory (here: none, refused as such)", async () => {
    const signals = new EventEmitter();
    let handle: ProcessHandle | undefined;
    const run = runProcessCommand({
      signals,
      start: startWithoutAdmin,
      started: (started) => {
        handle = started;
      },
    });
    const result = inProcess(["run"], `${project.dir}/types`, { run });
    // Refused as a file that cannot be loaded, the process ends by itself: no signal is sent.
    const ended = await Promise.race([result, sleep(PATIENCE_MS, null)]);
    if (ended === null) signals.emit("SIGTERM");
    expect(ended).not.toBeNull();
    expect(handle?.status().state).toBe("refused");
    if (ended === null) return;
    expect(ended.code).toBe(EXIT.failed);
    expect(ended.stderr).toMatch(/umbradb\.config\.ts: no configuration file at .*types\/umbradb\.config\.ts/);
  }, PATIENCE_MS * 2);

  it("SIGINT stops the process as SIGTERM does: the command exits 0", async () => {
    const tape = await chainNode();
    try {
      const db = await backend.database();
      const file = write({ core: runCoreSettings(db.setting, tape.url), statsConfig: '{ label: "int" }' });
      const run = runInChild(project, ["--config", file]);
      try {
        const port = await run.adminPort(PATIENCE_MS);
        await headAt(port);
        run.child.kill("SIGINT");
        expect(await exitWithin(run, PATIENCE_MS)).toBe(EXIT.ok);
      } finally {
        run.child.kill("SIGKILL");
      }
      expect(await statsRows(db)).toEqual(everyHeight("int"));
    } finally {
      await tape.close();
    }
  }, PATIENCE_MS * 2);

  it("the default file is umbradb.config.ts in the working directory", async () => {
    const tape = await chainNode();
    const db = await backend.database();
    const dir = `default-${files}`;
    project.write(`${dir}/stats.ts`, statsModule(project.builders));
    project.write(`${dir}/umbradb.config.ts`, statsConfig(project.builders, { core: runCoreSettings(db.setting, tape.url), statsConfig: '{ label: "dflt" }' }));
    try {
      const run = runInChild(project, [], `${project.dir}/${dir}`);
      try {
        const port = await run.adminPort(PATIENCE_MS);
        await headAt(port);
        run.child.kill("SIGTERM");
        expect(await exitWithin(run, PATIENCE_MS)).toBe(EXIT.ok);
      } finally {
        run.child.kill("SIGKILL");
      }
      expect(await statsRows(db)).toEqual(everyHeight("dflt"));
    } finally {
      await tape.close();
    }
  }, PATIENCE_MS * 2);

  it.each([
    [["extra.config.ts"], "run takes no file of its own: umbradb run [--config <file>]"],
    [["--config"], "--config takes a value: the configuration file"],
    // An empty value counts as no value.
    [["--config="], "--config takes a value: the configuration file"],
    [["--config", "a.config.ts", "--config", "b.config.ts"], "run takes --config once"],
    [["--confg", "a.config.ts"], "unknown option --confg of run"],
    [["--database", "postgres://u:pw-4-4a-RUN@h/db"], "unknown option --database of run"],
  ])("umbradb run %j prints the usage and exits 2, starting nothing", async (args, problem) => {
    let started = false;
    const result = await inProcess(["run", ...args], project.dir, {
      run: runProcessCommand({ started: () => (started = true) }),
    });
    expect(result).toEqual({ code: EXIT.usage, stdout: "", stderr: `umbradb: ${problem}\n\n${USAGE}` });
    expect(started).toBe(false);
    expect(result.stderr).not.toContain("pw-4-4a-RUN");
  });

  it("umbradb run gives the engine the command's ports: admin, the log, the threads' streams, the backups' signals and stop", async () => {
    const inputs: EngineInput[] = [];
    const result = await inProcess(["run", "--config", "absent.config.ts"], project.dir, {
      run: runProcessCommand({
        start: (input) => {
          inputs.push(input);
          return { started: Promise.resolve(), closed: Promise.resolve(), status: () => ({ ended: null }) } as unknown as ProcessHandle;
        },
      }),
    });
    expect(result.code).toBe(EXIT.ok);
    const [input] = inputs;
    expect(input).toMatchObject({ adminListener: startAdminServer, workerOutput: "inherit", backupAtStop: true });
    expect(typeof input?.log).toBe("function");
    expect(typeof input?.backupSignals?.on).toBe("function");
    // The engine's own ledger worker entry: the command's thread is Node.js's.
    expect(input?.ledgerWorkerEntry).toBeUndefined();
  });

  it("negative control (committed): a run that ignores the file's modules is refused and never runs stats", async () => {
    const tape = await chainNode();
    try {
      const db = await backend.database();
      const file = write({ core: runCoreSettings(db.setting, tape.url) });
      const ignoring = runHere(["--config", file], { userModules: { modules: [] } });
      const result = await endedByItself(ignoring);
      expect((await ignoring.status()).reason?.code).toBe("invalid-configuration");
      expect(result?.code).toBe(EXIT.failed);
      expect(result?.stderr).toMatch(/^startup refused: entries\[1\]\.id \(stats from 1\): this build has no module stats: /m);
    } finally {
      await tape.close();
    }
  }, PATIENCE_MS * 2);
});

/** Waits until the process of `running` committed the head; fails at once if it refused, halted or ended. */
async function reachHead(running: ReturnType<typeof runHere>): Promise<void> {
  const shown = () => JSON.stringify(running.handle()?.status(), (_k, v) => (typeof v === "bigint" ? `${v}` : v));
  await until(() => {
    const status = running.handle()?.status();
    if (status !== undefined && (status.state === "refused" || status.state === "halted" || status.ended !== null)) {
      throw new Error(`the process did not reach the head: ${shown()}`);
    }
    return status?.cursor === HEAD;
  }, () => `the cursor at ${HEAD}: ${shown()}`);
}


/** Waits until `/status` on `port` shows the head; fails at once if it shows a refusal or a halt. */
function headAt(port: number) {
  return statusWhen(
    `http://127.0.0.1:${port}`,
    (body) => {
      if (body.state === "refused" || body.state === "halted") throw new Error(`the process ${body.state}: ${JSON.stringify(body.reason)}`);
      return body.cursor === `${HEAD}`;
    },
    PATIENCE_MS,
  );
}
