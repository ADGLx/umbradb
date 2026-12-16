import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_CHAIN_MIGRATIONS } from "../../src/backbone/core-chain/sql.js";
import { UmbraError } from "../../src/db/errors.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../runner/process-backends.js";
import { core, settle, startProcess, testBuild } from "../runner/process-build.js";
import { CATALOG_SQL, EARLIER_CORE_CHAIN_SQL, EARLIER_STORAGE, earlierStorageSql, MIGRATION_ROWS_SQL } from "./earlier-build.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * Startup checks `core-chain`'s recorded `001` against the build's before it reads anything else of the database, on
 * PostgreSQL 18 and PGlite 0.5.10.
 *
 * A database an earlier build wrote (`./earlier-build.ts`, {@link earlierStorageSql}: `core_chain.identity` without
 * `start_parent_hash`, `core_block_commit.blocks` with `parent_hash` beside a `hashes` table) is refused with
 * `migration-checksum-changed`, naming `core-chain`'s `001` and both checksums: the reads that come after the check
 * (the cursor's parent hash, the identity) name columns that database lacks, and would fail it as a `database-error`.
 * Nothing in it changes. A new database passes the check and commits its blocks.
 */

/** S of the earlier database and of the runs. */
const START = 1n;

/** The rows of `core_chain.migrations` and every schema and table of `db`, from outside the process. */
async function stateOf(db: ProcessDatabase): Promise<{ readonly rows: string[]; readonly catalog: string[] }> {
  const rows = (await db.query(MIGRATION_ROWS_SQL)).map((row) => row.row as string);
  const catalog = (await db.query(CATALOG_SQL)).map((row) => row.name as string);
  return { rows, catalog };
}

/** Starts the test build on `db` from S over an in-memory chain whose head is S + 2; how its startup ended. */
async function startOn(db: ProcessDatabase): Promise<{ readonly error: unknown; readonly settled: unknown; readonly status: unknown }> {
  const source = new InMemoryBlockSource({ head: START + 2n });
  const handle = startProcess({
    declarations: testBuild([]).declarations,
    config: { data: { entries: [core(db.setting, Number(START))] } },
    source,
    log: () => undefined,
  });
  try {
    const error = await handle.started.then(
      () => null,
      (caught: unknown) => caught,
    );
    const settled = error === null ? await settle(handle, source, START + 2n) : null;
    return { error, settled, status: handle.status() };
  } finally {
    await handle.stop();
  }
}

describe("the fixture of a database an earlier build wrote", () => {
  it("records core-chain's 001 with the checksum of that build's text, which is not this build's", () => {
    expect(createHash("sha256").update(EARLIER_CORE_CHAIN_SQL, "utf8").digest("hex")).toBe(EARLIER_STORAGE["core-chain"]);
    expect(createHash("sha256").update(CORE_CHAIN_MIGRATIONS[0]!.sql, "utf8").digest("hex")).not.toBe(EARLIER_STORAGE["core-chain"]);
  });
});

describe.each(PROCESS_BACKENDS)("the early migration checksum check on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it(
    "refuses a database whose tables an earlier build created with migration-checksum-changed naming core-chain's 001, " +
      "never a database-error, and changes nothing in it",
    async () => {
      const db = await backend.database();
      for (const statement of earlierStorageSql(START)) await db.query(statement);
      const before = await stateOf(db);
      expect(before.catalog).toEqual(expect.arrayContaining(["core_block_commit.blocks", "core_block_commit.hashes", "core_chain.identity"]));
      const { error, status } = await startOn(db);
      expect(error).toBeInstanceOf(UmbraError);
      expect((error as UmbraError).code).toBe("migration-checksum-changed");
      const build = createHash("sha256").update(CORE_CHAIN_MIGRATIONS[0]!.sql, "utf8").digest("hex");
      expect((error as UmbraError).details).toMatchObject({
        module: "core-chain",
        migration: "001",
        position: 1,
        applied: EARLIER_STORAGE["core-chain"],
        build,
      });
      expect((error as UmbraError).message).toContain(EARLIER_STORAGE["core-chain"]);
      expect((error as UmbraError).message).toContain(build);
      expect(status).toMatchObject({ state: "refused", reason: { code: "migration-checksum-changed", module: "core-chain" } });
      expect(await stateOf(db)).toEqual(before);
    },
    PATIENCE_MS * 2,
  );

  it("passes a new database: the process starts and commits its blocks", async () => {
    const db = await backend.database();
    const { error, settled } = await startOn(db);
    expect(error).toBeNull();
    expect(settled).toBe("waiting");
    expect(await db.query("SELECT max(height)::int AS h FROM core_block_commit.blocks")).toEqual([{ h: Number(START) + 2 }]);
  }, PATIENCE_MS * 2);
});
