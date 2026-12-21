import { existsSync, readdirSync } from "node:fs";
import { UNVALIDATED_CONFIG } from "../../../src/admin/configuration.js";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { moduleFacts, ProcessAdmin } from "../../../src/admin/process-admin.js";
import { DIGEST_ROWS_SQL as DIGESTS_SQL } from "../../../src/backbone/core-digest/sql.js";
import { ADMIN_PARTS, ADMIN_ROUTES, answerAdmin } from "../../../src/admin/routes.js";
import type { AdminServer, AdminStartOptions } from "../../../src/admin/server.js";
import { snapshotOf, type SnapshotFacts, tableKey, utcText } from "../../../src/admin/snapshot.js";
import type { AdminSnapshot } from "../../../src/admin/types.js";
import { CORE_BLOCK_COMMIT } from "../../../src/backbone/core-block-commit/core-block-commit.js";
import { CORE_CHAIN } from "../../../src/backbone/core-chain/index.js";
import { CORE_DIGEST } from "../../../src/backbone/core-digest/index.js";
import { CORE_HEALTH } from "../../../src/backbone/core-health/index.js";
import { CORE_STATUS, CORE_STATUS_ENDPOINTS } from "../../../src/backbone/core-status/index.js";
import { buildCoreVersion, UMBRADB_VERSION } from "../../../src/config/build.js";
import { coreEntry } from "../../../src/config/entries.js";
import { validateConfig } from "../../../src/config/validate.js";
import type { Revision } from "../../../src/modules/declaration.js";
import { BACKBONE_ORDER, resolveGraph } from "../../../src/modules/graph.js";
import { validateDeclarations } from "../../../src/modules/validation.js";
import { resolveDeclarations } from "../../../src/runner/resolve.js";
import { type StatusFacts, statusOf } from "../../../src/runner/process.js";
import { adminCoreSettings, adminSnapshot, ask, startWithAdmin, statusSnapshot, statusWhen, writtenAdmin } from "../../admin/admin-harness.js";
import { LOOP_BACKBONE } from "../../runner/loop-harness.js";
import { loggingModule } from "../../runner/process-build.js";

/**
 * The backbone part `core-status`.
 *
 * This file tests:
 * - its declaration: a backbone part with no points and no items, after `core-health` in the fixed backbone order and
 *   in the command's build;
 * - its endpoint: the published status and the uptime at the request;
 * - what the runner's side publishes for it: the node, with its best head, connection state and queue
 *   depth as the process reports them; every part of the database with its digest rows; and the last commit's time as
 *   RFC 3339 UTC text;
 * - that `/status` comes from this part, whose code and tests sit in its own folder, is mounted as the part gives it,
 *   and is answered by a refused process.
 *
 * Other files test:
 * - its JSON schema: `./status-schema.test.ts`;
 * - its redaction of secrets: `./secrets.test.ts`;
 * - the node's fields through a core against a tape node: `./node-fields.test.ts`.
 */

/** `status()` of a process running at 3 with the finalized head 9. */
function status(facts: Partial<StatusFacts> = {}) {
  return statusOf({
    phase: "running",
    start: 1n,
    cursor: 3n,
    head: 9n,
    followingThreshold: 3,
    readinessLag: null,
    conditions: [],
    ended: null,
    reason: null,
    ...facts,
  });
}

/** What `ProcessAdmin.opened` takes besides the parts and the database (what `/config` uses). */
const OPENED = { check: { entries: [], writes: [] }, history: [], genesisHash: new Uint8Array(32) };

/** The facts of a core process before startup resolved its parts. */
const FACTS: SnapshotFacts = {
  livenessTimeoutMs: 30_000,
  readinessLag: null,
  redactor: null,
  config: UNVALIDATED_CONFIG,
  startedNs: 5_000_000n,
  configured: true,
  tipCap: 600,
  lastCommitMs: null,
  modules: null,
  digests: new Map(),
};

const DIGEST = new Uint8Array(32).map((_, index) => index);
const DIGEST_HEX = `0x${Array.from(DIGEST, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

describe("core-status's declaration", () => {
  it("is a backbone part with no points, no items and no migrations, after core-health in the order and the build", () => {
    expect(CORE_STATUS).toMatchObject({
      id: "core-status",
      version: UMBRADB_VERSION,
      requires: [],
      provides: [],
      startsMidChain: true,
      migrations: [],
      points: {},
    });
    // `toMatchObject` takes `points: {}` as a subset: no callback at all is checked here.
    expect(Object.keys(CORE_STATUS.points)).toEqual([]);
    expect(Object.isFrozen(CORE_STATUS)).toBe(true);
    expect(BACKBONE_ORDER).toContain(CORE_STATUS.id);
    const declarations = validateDeclarations({ backbone: [CORE_STATUS, CORE_HEALTH, ...[...LOOP_BACKBONE].reverse()], core: [], user: [] });
    const ids = resolveGraph({ declarations, start: 1n, entries: [], developmentOptIn: false, cursor: null }).modules.map((part) => part.id);
    expect(ids.indexOf("core-status")).toBe(ids.indexOf("core-health") + 1);
    const build = resolveDeclarations({ userModules: [] }).backbone;
    expect(build.find((part) => part.id === "core-status")).toBe(CORE_STATUS);
    expect(build.map((part) => part.id).indexOf("core-status")).toBe(build.map((part) => part.id).indexOf("core-health") + 1);
  });
});

describe("/status: the published status and the uptime at the request", () => {
  it("answers 200 with the status and the milliseconds since the process started, by the monotonic clock", () => {
    const given = adminSnapshot({ startedNs: "1000000000", status: statusSnapshot({ cursor: "7" }) });
    const answer = answerAdmin(ADMIN_ROUTES, "GET", "/status", { snapshot: given, beatAgeMs: 0, nowNs: 3_500_999_999n });
    expect(answer).toEqual({ status: 200, body: { ...given.status, uptimeMs: 2_500 } });
    // A clock read before the start was published: 0, never negative.
    expect(answerAdmin(ADMIN_ROUTES, "GET", "/status", { snapshot: given, beatAgeMs: 0, nowNs: 999_000_000n }).body).toMatchObject({
      uptimeMs: 0,
    });
  });
});

describe("what /status shows besides status()", () => {
  it("the node as the loop reads it, null where nothing reports yet", () => {
    const retry = { code: "node-retrying" as const, attempts: 3, height: 4n };
    const shown = snapshotOf(status({ conditions: [retry] }), { ...FACTS, tipCap: 25 });
    expect(shown.startedNs).toBe("5000000");
    expect(shown.status).toMatchObject({
      lastCommitAt: null,
      node: { finalizedHead: "9", bestHead: null, connection: null, retries: 3, queueDepth: null, tipCap: 25, finalityStall: false },
      modules: null,
      ledger: null,
    });
    const stalled = snapshotOf(status({ conditions: [{ code: "finality-stall", tipCap: 25, height: 40n } as never] }), FACTS);
    expect(stalled.status.node).toMatchObject({ retries: 0, finalityStall: true });
    expect(snapshotOf(status({ head: null }), FACTS).status.node?.finalizedHead).toBeNull();
  });

  it("on the core: the best head the node announced last, the connection's state, the queue's depth, the call counts", () => {
    const calls = { chain_getBlock: { calls: 2, attempts: 3, frames: 3, failures: {} } };
    const node = { bestHead: 103n, connection: "connected" as const, queueDepth: 2, calls };
    expect(snapshotOf(status(), { ...FACTS, node }).status.node).toEqual({
      finalizedHead: "9",
      bestHead: "103",
      connection: "connected",
      retries: 0,
      queueDepth: 2,
      tipCap: 600,
      finalityStall: false,
      calls,
      batches: null,
    });
    // The frames and the batch refusal (FR-019 of the node call budget), as the process reports them.
    const batches = { frames: 2, refused: true };
    expect(snapshotOf(status(), { ...FACTS, node: { ...node, batches } }).status.node?.batches).toEqual(batches);
    for (const connection of ["connecting", "connected", "retrying", "closed"] as const) {
      expect(snapshotOf(status(), { ...FACTS, node: { ...node, connection } }).status.node?.connection).toBe(connection);
    }
    // What the process does not know yet: null (a source without a queue, a best head not announced, no client yet).
    const unknown = { bestHead: null, connection: null, queueDepth: null, calls: null };
    expect(snapshotOf(status(), { ...FACTS, node: unknown }).status.node).toMatchObject(unknown);
    expect(snapshotOf(status(), { ...FACTS, node: { ...node, queueDepth: 0 } }).status.node?.queueDepth).toBe(0);
    expect(Object.isFrozen(snapshotOf(status(), { ...FACTS, node }).status.node)).toBe(true);
  });

  it("the last commit's wall-clock time as RFC 3339 UTC text, the fraction only when it has one", () => {
    expect(utcText(Date.UTC(2025, 4, 21, 14, 30, 0, 0))).toBe("2025-05-21T14:30:00Z");
    expect(utcText(Date.UTC(2025, 4, 21, 14, 30, 0, 120))).toBe("2025-05-21T14:30:00.12Z");
    expect(utcText(Date.UTC(2025, 4, 21, 14, 30, 0, 100))).toBe("2025-05-21T14:30:00.1Z");
    expect(utcText(Date.UTC(2025, 4, 21, 14, 30, 0, 5))).toBe("2025-05-21T14:30:00.005Z");
    expect(utcText(Date.UTC(2025, 4, 21, 14, 30, 7, 999))).toBe("2025-05-21T14:30:07.999Z");
    const at = Date.UTC(2026, 9, 26, 12, 0, 1, 250);
    expect(snapshotOf(status(), { ...FACTS, lastCommitMs: at }).status.lastCommitAt).toBe("2026-10-26T12:00:01.25Z");
  });

  it("every part with its revisions' start and stop, whether the cursor reached the stop, and its digest rows", () => {
    const modules = [
      { id: "core-chain", version: "0.9.5" as const, origin: "backbone" as const, start: 1n, stop: null, tables: [{ schema: "core_chain", table: "identity" }] },
      { id: "m", version: "1.0.0" as const, origin: "user" as const, start: 1n, stop: 3n, tables: [{ schema: "m", table: "rows" }, { schema: "m", table: "more" }] },
      { id: "n", version: "2.0.0" as const, origin: "core" as const, start: 2n, stop: 4n, tables: [{ schema: "n", table: "rows" }] },
    ];
    const digests = new Map([[tableKey({ schema: "m", table: "rows" }), { schema: "m", table: "rows", height: 3n, digest: DIGEST }]]);
    const shown = snapshotOf(status(), { ...FACTS, modules, digests });
    expect(shown.status.modules).toEqual([
      { id: "core-chain", version: "0.9.5", origin: "backbone", start: "1", stop: null, stopped: false, tables: [{ schema: "core_chain", table: "identity", height: null, digest: null }] },
      {
        id: "m",
        version: "1.0.0",
        origin: "user",
        start: "1",
        stop: "3",
        stopped: true,
        tables: [
          { schema: "m", table: "rows", height: "3", digest: DIGEST_HEX },
          { schema: "m", table: "more", height: null, digest: null },
        ],
      },
      // A table of the same name in another schema is another table: no digest row of its own yet.
      { id: "n", version: "2.0.0", origin: "core", start: "2", stop: "4", stopped: false, tables: [{ schema: "n", table: "rows", height: null, digest: null }] },
    ]);
    // Nothing committed yet: no part is stopped.
    expect(snapshotOf(status({ cursor: null }), { ...FACTS, modules }).status.modules?.map((part) => part.stopped)).toEqual([false, false, false]);
    expect(Object.isFrozen(shown.status.modules) && Object.isFrozen(shown.status.modules?.[1]?.tables)).toBe(true);
  });

  it("moduleFacts: each part's origin, its first revision's start, its last's stop and its table items' tables", () => {
    const m = loggingModule("m", [], ["on-db-write"]);
    const core = { ...loggingModule("c", [], []), provides: [] };
    const declarations = validateDeclarations({ backbone: [CORE_CHAIN, CORE_BLOCK_COMMIT, CORE_DIGEST], core: [core], user: [m] });
    const revision = (start: bigint, stop: bigint | null): Revision => ({ start, stop, version: "1.0.0", settings: {} });
    const revisions: Record<string, Revision[]> = { m: [revision(2n, 4n), revision(5n, 9n)], c: [], "core-chain": [revision(1n, null)] };
    const facts = moduleFacts({
      declarations,
      modules: [CORE_CHAIN, CORE_DIGEST, core, m],
      revisionsOf: (id) => revisions[id] ?? [revision(1n, null)],
    });
    expect(facts).toEqual([
      { id: "core-chain", version: CORE_CHAIN.version, origin: "backbone", start: 1n, stop: null, tables: [{ schema: "core_chain", table: "identity" }] },
      {
        id: "core-digest",
        version: CORE_DIGEST.version,
        origin: "backbone",
        start: 1n,
        stop: null,
        tables: [
          { schema: "core_digest", table: "tables" },
          { schema: "core_digest", table: "checkpoints" },
        ],
      },
      { id: "c", version: "1.0.0", origin: "core", start: null, stop: null, tables: [] },
      { id: "m", version: "1.0.0", origin: "user", start: 2n, stop: 9n, tables: [{ schema: "m", table: "rows" }] },
    ]);
  });
});

describe("ProcessAdmin's /status facts: the digests read, the last commit", () => {
  /** A fake admin server that records what it is published. */
  function recording() {
    const published: AdminSnapshot[] = [];
    const start = async (options: AdminStartOptions): Promise<AdminServer> => {
      published.push(options.snapshot);
      return { host: "127.0.0.1", port: 10_002, threadId: null, publish: (snapshot) => published.push(snapshot), close: async () => undefined };
    };
    return { published, start };
  }

  const checked = () =>
    validateConfig({
      config: {
        data: {
          entries: [
            coreEntry({
              start: 1,
              config: { ...adminCoreSettings({ kind: "pglite", memory: true }), tipCap: 40, listen: { admin: "127.0.0.1:0" } } as never,
            }) as never,
          ],
        },
      },
      declarations: { backbone: [], core: [], user: [] },
    });

  it("reads core_digest.tables after startup resolved the parts and after each commit, one read at a time, and publishes them", async () => {
    const fake = recording();
    let cursor: bigint | null = null;
    const admin = new ProcessAdmin({ status: () => status({ cursor }), log: () => undefined, start: fake.start });
    const config = checked();
    await admin.serve(config, config.entries[0] as never, writtenAdmin(config));
    expect(fake.published.at(-1)?.status).toMatchObject({ node: { tipCap: 40 }, modules: null });
    const queries: string[] = [];
    let release!: () => void;
    let rows: Record<string, unknown>[] = [];
    const db = {
      read: async <T>(body: (read: { query(sql: string): Promise<Record<string, unknown>[]> }) => Promise<T>): Promise<T> =>
        body({
          query: async (sql: string) => {
            // The server's version (for `/config`) is answered at once; the digest reads wait for the test.
            if (sql !== DIGESTS_SQL) return [{ version: "18.6" }];
            queries.push(sql);
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return rows;
          },
        }),
    };
    const m = loggingModule("m", [], ["on-db-write"]);
    const declarations = validateDeclarations({ backbone: [CORE_CHAIN, CORE_BLOCK_COMMIT, CORE_DIGEST], core: [], user: [m] });
    admin.opened({ declarations, modules: [CORE_CHAIN, CORE_BLOCK_COMMIT, CORE_DIGEST, m], revisionsOf: () => [], db: db as never, ...OPENED });
    await sleep(10);
    expect(queries).toEqual([DIGESTS_SQL]);
    expect(fake.published.at(-1)?.status.modules?.map((part) => part.id)).toEqual(["core-chain", "core-block-commit", "core-digest", "m"]);
    // While the read runs, a commit and a publication start no other.
    cursor = 1n;
    const before = Date.now();
    admin.committed();
    admin.publish();
    expect(queries).toHaveLength(1);
    rows = [{ schema: "m", table: "rows", height: 1n, digest: DIGEST }];
    release();
    await sleep(10);
    // The read that was running saw no rows; the commit made the digests stale, so the publication after it reads again.
    expect(queries).toHaveLength(2);
    release();
    await sleep(10);
    const last = fake.published.at(-1);
    expect(last?.status.modules?.find((part) => part.id === "m")?.tables).toEqual([{ schema: "m", table: "rows", height: "1", digest: DIGEST_HEX }]);
    const at = Date.parse(last?.status.lastCommitAt as string);
    expect(at).toBeGreaterThanOrEqual(before - 1);
    expect(at).toBeLessThanOrEqual(Date.now());
    // Nothing committed since: a publication reads nothing.
    admin.publish();
    expect(queries).toHaveLength(2);
    await admin.close();
    admin.committed();
    admin.publish();
    expect(queries).toHaveLength(2);
  });

  it("a read that fails keeps the rows as last read, and reads again only after the next commit", async () => {
    const fake = recording();
    const admin = new ProcessAdmin({ status: () => status(), log: () => undefined, start: fake.start });
    const config = checked();
    await admin.serve(config, config.entries[0] as never, writtenAdmin(config));
    let reads = 0;
    let fail = false;
    const db = {
      read: async <T>(body: (read: { query(sql: string): Promise<Record<string, unknown>[]> }) => Promise<T>): Promise<T> =>
        body({
          query: async (sql) => {
            if (sql !== DIGESTS_SQL) return [{ version: "18.6" }];
            reads += 1;
            if (fail) throw new Error("handle-closed");
            return [{ schema: "core_digest", table: "tables", height: 2n, digest: DIGEST }];
          },
        }),
    };
    admin.opened({ declarations: validateDeclarations({ backbone: [CORE_DIGEST], core: [], user: [] }), modules: [CORE_DIGEST], revisionsOf: () => [], db: db as never, ...OPENED });
    await sleep(10);
    const tables = () => fake.published.at(-1)?.status.modules?.[0]?.tables;
    expect(tables()?.[0]).toMatchObject({ height: "2", digest: DIGEST_HEX });
    fail = true;
    admin.committed();
    admin.publish();
    await sleep(10);
    expect(reads).toBe(2);
    expect(tables()?.[0]).toMatchObject({ height: "2", digest: DIGEST_HEX });
    admin.publish();
    await sleep(10);
    expect(reads).toBe(2);
    await admin.close();
  });

  it("reads no digests when the parts have no core-digest", async () => {
    const fake = recording();
    const admin = new ProcessAdmin({ status: () => status(), log: () => undefined, start: fake.start });
    const config = checked();
    await admin.serve(config, config.entries[0] as never, writtenAdmin(config));
    const queries: string[] = [];
    const db = {
      read: async <T>(body: (read: { query(sql: string): Promise<Record<string, unknown>[]> }) => Promise<T>): Promise<T> =>
        body({ query: async (sql: string) => (queries.push(sql), []) }),
    };
    admin.opened({ declarations: validateDeclarations({ backbone: [CORE_CHAIN], core: [], user: [] }), modules: [CORE_CHAIN], revisionsOf: () => [], db: db as never, ...OPENED });
    admin.committed();
    admin.publish();
    await sleep(10);
    expect(queries).not.toContain(DIGESTS_SQL);
    await admin.close();
  });

  it("asks the process for its node at each snapshot: the best head, the connection's state, the queue's depth (8.3a)", async () => {
    const node = { bestHead: null as bigint | null, connection: "connecting" as "connecting" | "connected" | "retrying" | "closed", queueDepth: 0, calls: {} };
    let asked = 0;
    const fake = recording();
    const admin = new ProcessAdmin({ status: () => status(), log: () => undefined, start: fake.start, node: () => (asked++, node) });
    const config = checked();
    await admin.serve(config, config.entries[0] as never, writtenAdmin(config));
    expect(fake.published.at(-1)?.status.node).toMatchObject({ bestHead: null, connection: "connecting", queueDepth: 0 });
    const before = asked;
    node.bestHead = 104n;
    node.connection = "connected";
    node.queueDepth = 3;
    admin.publish();
    expect(asked).toBeGreaterThan(before);
    expect(fake.published.at(-1)?.status.node).toMatchObject({ bestHead: "104", connection: "connected", queueDepth: 3 });
    node.connection = "closed";
    admin.publish();
    expect(fake.published.at(-1)?.status.node).toMatchObject({ connection: "closed" });
    await admin.close();

    // Without it, nothing is known of the node beyond status(): the three are null.
    const bare = recording();
    const plain = new ProcessAdmin({ status: () => status(), log: () => undefined, start: bare.start });
    await plain.serve(config, config.entries[0] as never, writtenAdmin(config));
    expect(bare.published.at(-1)?.status.node).toMatchObject({ bestHead: null, connection: null, queueDepth: null });
    await plain.close();
  });
});

describe("for /status: core-status's, from its own folder, its tests beside it", () => {
  it("the admin route table mounts core-status's endpoint as the part gives it", () => {
    expect(ADMIN_PARTS.find((part) => part.id === "core-status")).toBe(CORE_STATUS_ENDPOINTS);
    expect(CORE_STATUS_ENDPOINTS.endpoints.map((endpoint) => endpoint.path)).toEqual(["/status"]);
    expect(ADMIN_ROUTES.get("/status")).toBe(CORE_STATUS_ENDPOINTS.endpoints[0]);
    expect(Object.isFrozen(CORE_STATUS_ENDPOINTS) && Object.isFrozen(CORE_STATUS_ENDPOINTS.endpoints)).toBe(true);
  });

  it("a refused process answers /status: refused, its reason; its parts not yet known", async () => {
    // Refused once the configuration is validated (PGlite without the development opt-in), before the database opens.
    // A refusal of the configuration itself would end the process instead, serving nothing.
    const run = startWithAdmin({ database: { kind: "pglite", memory: true }, extra: { developmentOptIn: false } });
    await expect(run.handle.started).rejects.toMatchObject({ code: "development-opt-in-required" });
    const body = await statusWhen(await run.origin(), (each) => each.state === "refused");
    expect(body).toMatchObject({
      state: "refused",
      ready: false,
      reason: { code: "development-opt-in-required", point: null },
      modules: null,
      lastCommitAt: null,
      cursor: null,
    });
    expect((await ask(await run.origin(), "/status")).json).toMatchObject({ uptimeMs: expect.any(Number) });
    await run.handle.stop();
  });

  it("lives in src/backbone/core-status/, with its tests and its JSON schema in test/backbone/core-status/", () => {
    const source = fileURLToPath(new URL("../../../src/backbone/core-status/", import.meta.url));
    for (const file of ["core-status.ts", "endpoints.ts", "index.ts"]) expect(existsSync(`${source}${file}`), file).toBe(true);
    const here = readdirSync(fileURLToPath(new URL(".", import.meta.url)));
    expect(here.filter((file) => file.endsWith(".test.ts")).sort()).toEqual([
      "core-status.test.ts",
      "node-calls.test.ts",
      "node-fields.negative-control.test.ts",
      "node-fields.test.ts",
      "paused.negative-control.test.ts",
      "paused.test.ts",
      "secrets.test.ts",
      "status-schema.test.ts",
    ]);
    expect(here).toContain("status.schema.json");
    expect(buildCoreVersion().umbradb).toBe(UMBRADB_VERSION);
  });
});
