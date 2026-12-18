import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CONTRACT_LOGS_ITEM, contractLogsItem } from "../../src/backbone/contract-logs/contract-logs.js";
import { CONTRACT_LOGS_MIGRATIONS } from "../../src/backbone/contract-logs/sql.js";
import type { Database } from "../../src/db/api.js";
import type { UmbraError } from "../../src/db/errors.js";
import { defineModule } from "../../src/modules/declaration.js";
import { CORE_BLOCK_PARSED } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { CORE_CHAIN_EVENTS } from "../../src/backbone/core-chain-events/core-chain-events.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { stateLogScenario, TRANSCRIPT_CORE } from "./contract-data-checks.js";
import { ingest, PATIENCE_MS, until } from "./ingest-harness.js";
import { BACKENDS } from "../db/backends.js";
import { declaration } from "../modules/declarations.js";
import { CORE } from "../config/history-fixtures.js";
import { migrationRows, rejection, startup } from "../config/history-startup.js";

/**
 * `[CI]`, on PostgreSQL 18 and PGlite (the spec's User Story 4, FR-013): a database whose history records
 * `core-contract-logs-full` or `core-contract-logs-fast`, the two modules `core-contract-logs` replaces, is refused
 * before any migration, through the real startup steps (`../config/history-startup.ts`: the configuration and history
 * checks, then `startDatabase`): with `missing-entry` when the configuration names `core-contract-logs` instead, and as
 * an unknown id while it still names the earlier one.
 *
 * The modules are stand-ins that provide the real `contract-logs` item. The earlier ones have the migrations those
 * builds applied (`002` also allowed the reason `partial-transaction`), pinned by their SHA-256 at `main` 6bb1d54b1.
 */

type Migrations = readonly { readonly id: string; readonly sql: string }[];

/** A provider of `contract-logs` named `id`, with `migrations`. */
const logsProvider = (id: string, migrations: Migrations) =>
  defineModule({
    ...declaration(id),
    provides: [contractLogsItem()],
    configSchema: z.object({}),
    migrations: migrations.map(({ id: migration, sql }) => ({ id: migration, sql })),
  });

/** The item's migrations as the earlier modules' builds had them: `001` and `002`, before `003` existed. */
const EARLIER_MIGRATIONS: Migrations = CONTRACT_LOGS_MIGRATIONS.filter(({ id }) => id === "001" || id === "002").map(({ id, sql }) => ({
  id,
  sql: sql.replace("'not-a-literal', 'conditional')", "'not-a-literal', 'conditional', 'partial-transaction')"),
}));

describe("the stand-ins' migrations", () => {
  it("are the earlier builds', byte for byte (their SHA-256 at main 6bb1d54b1)", () => {
    expect(EARLIER_MIGRATIONS.map(({ id, sql }) => [id, createHash("sha256").update(sql).digest("hex")])).toEqual([
      ["001", "cd466715cc5bea5f2b1dc6b2992fc9db9fad4ba2e946c7d199653b21fa9c9468"],
      ["002", "937a384f33c37bdf59ef664df756cfe190eb20f5243bde6c9d2e986c56a10d3c"],
    ]);
  });
});

const EARLIER_FULL = logsProvider("core-contract-logs-full", EARLIER_MIGRATIONS);
const EARLIER_FAST = logsProvider("core-contract-logs-fast", EARLIER_MIGRATIONS);
const MERGED = logsProvider("core-contract-logs", CONTRACT_LOGS_MIGRATIONS);

/** One unresolved row of `reason` at height 5, log `index`. */
const UNRESOLVED_SQL = `INSERT INTO contract_logs.unresolved
  (height, tx_index, log_index, contract_address, entry_point, reason, segment, fallible, call_index, op_index)
  VALUES (5, 0, $1, decode(repeat('ab', 32), 'hex'), '\\x656d6974'::bytea, $2, 1, false, 0, 1)`;

async function insertUnresolved(db: Database, index: number, reason: string): Promise<void> {
  await db.transaction((tx) => tx.execute(UNRESOLVED_SQL, [index, reason]).then(() => undefined));
}

async function reasons(db: Database): Promise<string[]> {
  const rows = await db.read((read) => read.query("SELECT reason FROM contract_logs.unresolved ORDER BY log_index"));
  return rows.map((row) => row.reason as string);
}

describe.each(BACKENDS)("databases of the two earlier log modules, on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop());

  const fresh = async (): Promise<Database> => (await backend.database("SELECT 1")).db;

  it.each([EARLIER_FULL, EARLIER_FAST])("a database whose history records $id is refused before any migration: missing-entry, or an unknown id while the configuration names it", async (earlier) => {
    const db = await fresh();
    await startup(db, { entries: [CORE, earlier.entry({ start: 0, config: {} })], user: [], core: [earlier], cursor: null });
    await insertUnresolved(db, 0, "partial-transaction");
    const before = await migrationRows(db);

    const renamed = await rejection(startup(db, { entries: [CORE, MERGED.entry({ start: 0, config: {} })], user: [], core: [MERGED], cursor: 10n }));
    expect((renamed as UmbraError).code).toBe("missing-entry");
    expect((renamed as UmbraError).details.missing).toEqual([{ id: earlier.id, start: 0 }]);

    const named = await rejection(startup(db, { entries: [CORE, earlier.entry({ start: 0, config: {} })], user: [], core: [MERGED], cursor: 10n }));
    expect((named as UmbraError).code).toBe("invalid-configuration");
    const findings = (named as UmbraError).details.findings as readonly { rule: string; message: string }[];
    expect(findings.map((finding) => finding.rule)).toEqual(["entry-id"]);
    expect(findings[0]?.message).toContain(earlier.id);

    // Neither ran a migration or changed the item's rows.
    expect(await migrationRows(db)).toEqual(before);
    expect(await reasons(db)).toEqual(["partial-transaction"]);
  });
});

/**
 * The refusal through the real process startup (`src/runner/process.ts`), not the test's stand-in: a process with a
 * stand-in `core-contract-logs-fast` (the item's earlier migrations, no points) runs a scenario to its head; the same
 * database started with this build's modules is refused with `missing-entry`, and
 * its recorded migrations stay as they were.
 */
describe.each(PROCESS_BACKENDS)("a core-contract-logs-fast database through the process, on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("is refused at startup with missing-entry, and its recorded migrations stay as they were", async () => {
    const expected = await stateLogScenario();
    const db = await backend.database();
    const fast = defineModule({ ...EARLIER_FAST, requires: ["block-parsed"] });
    const earlier = await ingest(db, expected.scenario.records, { start: 0n, core: [CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED, fast] });
    try {
      await until(earlier, () => earlier.handle.status().cursor === expected.scenario.head || ["halted", "refused"].includes(earlier.handle.status().state), "the head", PATIENCE_MS);
      expect(earlier.handle.status()).toMatchObject({ cursor: expected.scenario.head, reason: null });
    } finally {
      await earlier.close();
    }
    const migrations = async () =>
      (await db.query(`SELECT module || '/' || migration_id AS m FROM core_chain.migrations WHERE module = '${CONTRACT_LOGS_ITEM}' ORDER BY position`)).map((row) => row.m as string);
    expect(await migrations()).toEqual([`${CONTRACT_LOGS_ITEM}/001`, `${CONTRACT_LOGS_ITEM}/002`]);

    const merged = await ingest(db, expected.scenario.records, { start: 0n, core: TRANSCRIPT_CORE });
    try {
      const refusal = await merged.handle.started.then(() => null, (error: unknown) => error);
      expect(refusal).toMatchObject({ code: "missing-entry" });
      expect(merged.handle.status()).toMatchObject({ state: "refused", reason: { code: "missing-entry" } });
    } finally {
      await merged.close();
    }
    expect(await migrations()).toEqual([`${CONTRACT_LOGS_ITEM}/001`, `${CONTRACT_LOGS_ITEM}/002`]);
  }, PATIENCE_MS * 2);
});
