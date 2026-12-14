import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAdminServer } from "../../src/admin/server.js";
import { runProcess } from "../../src/cli/run.js";
import { startUmbraDB, type UmbraDBHandle, type UmbraDBOptions } from "../../src/library/start-umbradb.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import type { ProcessHandle } from "../../src/runner/process.js";
import { ask } from "../admin/admin-harness.js";
import { schemaFile, validatorOf } from "../admin/json-schema.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { startProcess } from "../runner/process-build.js";
import { libraryData, rowsModule } from "./library-fixtures.js";
import { mountHandlers } from "./mounted-fixtures.js";

/**
 * Where a library process listens, from its network plan `[CI]`, on PostgreSQL 18 (Docker) and PGlite:
 * - With `port: 0` on the module API and admin, each bound address is in `status().listening` as it binds: admin's in
 *   the very call that logs its bind, before the database opens (while `on-start-db` is held), the module API's at
 *   `started`'s first reaction, not yet at `on-start-api`; after a class-B refusal admin's stays and answers, the module
 *   API's (never bound) is null; after `closed`, both are null.
 * - `/config` of a library process shows its revision's `listen` as the plan's addresses as bound, absent where nothing
 *   listens at an address (admin mounted, the module API mounted), and `network` naming each surface's mode
 *   (`mounted`, `listening`, `none`); the command's keeps its `listen` as written and gains `network`, through the
 *   engine's `"configured"` mode and through `umbradb run` itself. Each body validates against the schema.
 */

const CONFIG_SCHEMA = validatorOf(schemaFile(new URL("../backbone/core-config/config.schema.json", import.meta.url)));

/** How long a backend may take to start or stop. */
const BACKEND_MS = 180_000;

/** Whether `port` on 127.0.0.1 is free: nothing listens there. */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/** Whether a TCP connection to `port` on 127.0.0.1 opens. */
function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Waits until `holds` is true, or rejects after `ms`. */
async function until(holds: () => boolean, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${ms} ms`);
    await sleep(20);
  }
}

/** `/config` at `origin` once `wanted` holds of it, checked against the schema. */
async function configWhen(origin: string, wanted: (config: Record<string, any>) => boolean): Promise<Record<string, any>> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const answer = await ask(origin, "/config");
    const config = answer.json as Record<string, any> | undefined;
    if (answer.status === 200 && config !== undefined && wanted(config)) {
      expect(CONFIG_SCHEMA.problems(config), JSON.stringify(config)).toEqual([]);
      return config;
    }
    if (Date.now() > deadline) throw new Error(`/config never matched: ${answer.status} ${answer.text}`);
    await sleep(100);
  }
}

/** The origin of `handle`'s admin listener. */
function adminOrigin(handle: UmbraDBHandle): string {
  const admin = handle.status().listening.admin;
  if (admin === null) throw new Error("its admin does not listen");
  return `http://127.0.0.1:${admin.port}`;
}

/** A library process with an in-memory chain of `head` blocks, the core settings `extra`, and `rest`. */
function libraryCore(db: ProcessDatabase, head: bigint, extra: Readonly<Record<string, unknown>>, rest: Partial<UmbraDBOptions>): UmbraDBHandle {
  const modules = (rest.modules ?? []) as readonly ModuleDeclaration[];
  return startUmbraDB({
    config: { data: libraryData(db.setting, modules, extra) },
    source: new InMemoryBlockSource({ head }),
    ...rest,
  });
}

describe.each(PROCESS_BACKENDS)("listeners at port 0 and what /config shows of them, on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), BACKEND_MS);
  afterAll(() => backend.stop(), BACKEND_MS);

  const everywhere = { api: { port: 0 }, admin: { port: 0 } } as const;

  it("each address in status().listening as it binds, /config's listen as bound; after closed all are null", async () => {
    const db = await backend.database();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseApi!: () => void;
    const apiGate = new Promise<void>((resolve) => {
      releaseApi = resolve;
    });
    let reached = false;
    let reachedApi = false;
    const held = rowsModule("held", undefined, {
      points: {
        async "on-start-db"() {
          reached = true;
          await gate;
        },
        async "on-start-api"() {
          reachedApi = true;
          await apiGate;
        },
        async "on-db-write"(_p, b, w) {
          await w.execute("INSERT INTO held.rows (height) VALUES ($1)", [b.height]);
        },
      },
    });
    // Admin logs its address once bound: status().listening is read in that same line's call.
    const bound: { readonly line: string; readonly listening: unknown }[] = [];
    let handle: UmbraDBHandle | undefined;
    const log = (line: string): void => {
      if (line.startsWith("admin endpoints listening on ")) {
        bound.push({ line, listening: handle?.status().listening ?? null });
      }
    };
    handle = libraryCore(db, 3n, {}, { modules: [held], network: everywhere, log });
    // The module API's address as `started` resolves: its first reaction reads status().listening.
    const atStarted = handle.started.then(() => (handle as UmbraDBHandle).status().listening);
    try {
      await until(() => reached, "the held on-start-db");
      // Admin listens once the configuration and the plan are validated, before the database's migrations end; the
      // module API binds later.
      const during = handle.status().listening;
      expect(during.admin).toEqual({ host: "127.0.0.1", port: expect.any(Number) });
      expect(during.api).toBeNull();
      expect((await ask(adminOrigin(handle), "/health/live")).status).toBe(200);
      release();
      // At on-start-api the module API has not bound yet.
      await until(() => reachedApi, "the held on-start-api");
      expect(handle.status().listening.api).toBeNull();
      releaseApi();
      await handle.started;
      const up = handle.status().listening;
      expect(await atStarted).toEqual(up);
      // Admin's address was there when its bind was logged, the line naming it.
      expect(bound.map((one) => one.line)).toEqual([`admin endpoints listening on 127.0.0.1:${up.admin?.port}`]);
      expect(bound[0]?.listening).toEqual({ api: null, admin: up.admin });
      for (const [surface, address] of Object.entries(up)) {
        expect(address, surface).toEqual({ host: "127.0.0.1", port: expect.any(Number) });
        expect(address?.port, surface).toBeGreaterThan(0);
        expect(await connects(address?.port as number), surface).toBe(true);
      }
      expect(up.api?.port).not.toBe(up.admin?.port);
      const config = await configWhen(adminOrigin(handle), (shown) => shown.core?.settings?.listen?.api !== undefined);
      expect(config.core.settings.listen).toEqual({
        api: `127.0.0.1:${up.api?.port}`,
        admin: `127.0.0.1:${up.admin?.port}`,
      });
      expect(config.network).toEqual({ api: "listening", admin: "listening" });
      // The entries in effect show the revision as validated: it writes no listen address.
      expect(config.entries[0].settings.listen).toEqual({ admin: "0.0.0.0:8081" });
      await handle.stop();
      await handle.closed;
      expect(handle.status().listening).toEqual({ api: null, admin: null });
      for (const address of Object.values(up)) expect(await portFree(address?.port as number)).toBe(true);
    } finally {
      release();
      releaseApi();
      await handle.stop();
    }
  }, 240_000);

  it("after a class-B refusal admin's address stays and answers, the unbound module API's is null", async () => {
    const db = await backend.database();
    const failing = rowsModule("failing", undefined, {
      points: {
        async "on-start-api"() {
          throw new Error("x");
        },
        async "on-db-write"(_p, b, w) {
          await w.execute("INSERT INTO failing.rows (height) VALUES ($1)", [b.height]);
        },
      },
    });
    const handle = libraryCore(db, 3n, {}, { modules: [failing], network: everywhere });
    try {
      await expect(handle.started).rejects.toMatchObject({ code: "callback-error", details: { module: "failing", point: "on-start-api" } });
      const after = handle.status().listening;
      expect(after.admin).toEqual({ host: "127.0.0.1", port: expect.any(Number) });
      expect(after.api).toBeNull();
      const origin = adminOrigin(handle);
      expect((await ask(origin, "/health/live")).status).toBe(200);
      const status = await ask(origin, "/status");
      expect(status.status).toBe(200);
      expect(status.json).toMatchObject({ state: "refused", reason: { code: "callback-error", module: "failing" } });
      // /config: no address where nothing listens any more.
      const config = await configWhen(origin, (shown) => shown.network !== null);
      expect(config.core.settings.listen).toEqual({ admin: `127.0.0.1:${after.admin?.port}` });
      expect(await Promise.race([handle.closed.then(() => true), sleep(1_500, false)])).toBe(false);
    } finally {
      await handle.stop();
    }
    await handle.closed;
    expect(handle.status().listening).toEqual({ api: null, admin: null });
  }, 240_000);

  it("mounted module API, listening admin: /config's listen holds admin's only", async () => {
    const db = await backend.database();
    const handle = libraryCore(db, 3n, {}, { network: { admin: { port: 0 } } });
    try {
      await handle.started;
      expect(handle.status().listening.api).toBeNull();
      const admin = handle.status().listening.admin;
      const config = await configWhen(adminOrigin(handle), (shown) => shown.network !== null);
      expect(config.network).toEqual({ api: "mounted", admin: "listening" });
      expect(config.core.settings.listen).toEqual({ admin: `127.0.0.1:${admin?.port}` });
    } finally {
      await handle.stop();
    }
  }, 240_000);

  it("mounted admin and module API: /config's listen holds no address, network names each mounted", async () => {
    const db = await backend.database();
    const handle = libraryCore(db, 3n, {}, {});
    const host = await mountHandlers(handle);
    try {
      await handle.started;
      expect(handle.status().listening).toEqual({ api: null, admin: null });
      const config = await configWhen(host.admin, (shown) => shown.network !== null);
      expect(config.network).toEqual({ api: "mounted", admin: "mounted" });
      // Admin mounted listens nowhere: its address, written as the default or not, is absent.
      expect(config.core.settings.listen).toEqual({});
    } finally {
      await handle.stop();
      await host.close();
    }
  }, 240_000);

  it("the command's /config keeps its listen as written and gains network", async () => {
    const db = await backend.database();
    const listen = { api: "127.0.0.1:0", admin: "127.0.0.1:0" };
    const handle: ProcessHandle = startProcess({
      config: { data: libraryData(db.setting, [], { listen }) },
      userModules: { modules: [] },
      source: new InMemoryBlockSource({ head: 3n }),
      network: "configured",
      adminListener: startAdminServer,
    });
    try {
      await handle.started;
      const admin = handle.listening().admin;
      const config = await configWhen(`http://127.0.0.1:${admin?.port}`, (shown) => shown.network !== null);
      expect(config.core.settings.listen).toEqual(listen);
      expect(config.network).toEqual({ api: "listening", admin: "listening" });
    } finally {
      await handle.stop();
    }
    // The same through umbradb run itself (runProcess): its configuration file, its admin listener, SIGTERM to end it.
    const dir = mkdtempSync(join(tmpdir(), "umbradb-l22-command-"));
    const signals = new EventEmitter();
    let command: ProcessHandle | undefined;
    try {
      const other = await backend.database();
      writeFileSync(join(dir, "umbradb.config.ts"), `export default ${JSON.stringify(libraryData(other.setting, [], { listen }))};\n`);
      const run = runProcess({ cwd: dir, log: () => undefined }, { signals, backupSignals: new EventEmitter(), started: (started) => (command = started) });
      try {
        await until(() => command?.listening().admin != null, "umbradb run's admin listener");
        const admin = command?.listening().admin;
        const config = await configWhen(`http://127.0.0.1:${admin?.port}`, (shown) => shown.network !== null);
        expect(config.core.settings.listen).toEqual(listen);
        expect(config.network).toEqual({ api: "listening", admin: "listening" });
      } finally {
        signals.emit("SIGTERM");
        await run;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});
