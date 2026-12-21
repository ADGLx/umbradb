import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_LEDGER_STATE } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CORE_LEDGER_STATE_MIGRATIONS } from "../../../src/backbone/core-ledger-state/sql.js";
import type { Database, ReadHandle } from "../../../src/db/api.js";
import { type MigrationPart, startDatabase } from "../../../src/db/migrate.js";
import { planSchemas, type SchemaModule } from "../../../src/db/roles.js";
import { TABLE_INDEX_PREFIX } from "../../../src/db/table-indexes.js";
import { HOLDINGS_PASSPORT, readEvents } from "../../../src/features/holdings-passport/holdings-passport.js";
import { PASSPORT_EVENTS_SQL } from "../../../src/features/holdings-passport/sql.js";
import { tableIndexRequests } from "../../../src/modules/adapters.js";
import { BACKENDS } from "../../db/backends.js";

/**
 * `holdings-passport`'s indexes on the ledger event tables, as a database builds them at startup from the module's
 * declaration (`tableIndexes` on item `ledger-events`), on PostgreSQL and PGlite:
 * - `zswap_inputs` and `zswap_outputs` each get one partial index `(contract_address, height) WHERE contract_address IS
 *   NOT NULL`, and no other table gets one;
 * - with 100,000 synthetic rows in each table, a few of them contract-owned, the module's query reads each table
 *   through its index (`EXPLAIN`), and answers the account's outputs and inputs among the coins asked: none of another
 *   account's, none above the height.
 */

type TestPart = MigrationPart & SchemaModule;

const ledgerState: TestPart = {
  id: CORE_LEDGER_STATE.id,
  version: CORE_LEDGER_STATE.version,
  requires: [],
  provides: CORE_LEDGER_STATE.provides.map((item) => ({ name: item.name, ...(item.table === undefined ? {} : { table: { schema: item.table.schema, tables: [...item.table.tables] } }) })),
  migrations: CORE_LEDGER_STATE_MIGRATIONS,
};
const passport: TestPart = {
  id: HOLDINGS_PASSPORT.id,
  version: HOLDINGS_PASSPORT.version,
  requires: ["ledger-events"],
  provides: [],
  migrations: [],
  tableIndexes: tableIndexRequests(HOLDINGS_PASSPORT, [CORE_LEDGER_STATE]),
};

const ROWS = 100_000;
/** Every 50th row is contract-owned, by one of 20 contracts: 2,000 rows a table, 100 a contract. */
const owner = (g: string) => `CASE WHEN ${g} % 50 = 0 THEN sha256(int8send((${g} / 50) % 20)) END`;
const SYNTHETIC = [
  `INSERT INTO core_ledger_state.zswap_outputs (height, tx_index, event_index, logical_segment, physical_segment, commitment, tree_index,
     contract_address, evidence) SELECT g / 10, g % 10, 0, 0, 0, sha256(int8send(g)), g, ${owner("g")}, 'none' FROM generate_series(0, ${ROWS - 1}) g`,
  `INSERT INTO core_ledger_state.zswap_inputs (height, tx_index, event_index, logical_segment, physical_segment, nullifier, contract_address)
     SELECT g / 10, g % 10, 0, 0, 0, sha256(int8send(-1 - g)), ${owner("g")} FROM generate_series(0, ${ROWS - 1}) g`,
  "ANALYZE core_ledger_state.zswap_outputs",
  "ANALYZE core_ledger_state.zswap_inputs",
];

const digest = (n: bigint): Uint8Array => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(n);
  return new Uint8Array(createHash("sha256").update(bytes).digest());
};
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe.each(BACKENDS)("holdings-passport's indexes on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  async function database(withIndexes: boolean): Promise<Database> {
    const db = (await backend.database("SELECT 1")).db;
    const parts = withIndexes ? [ledgerState, passport] : [ledgerState];
    await startDatabase(db, { plan: planSchemas(parts), parts, committedVersions: new Map(), handles: { height: null } });
    await db.transaction(async (tx) => {
      for (const sql of SYNTHETIC) await tx.execute(sql);
    });
    return db;
  }

  /** The index scans of the plan of the module's query for contract `n`'s coins up to `height`. */
  async function plan(db: Database, n: bigint, height: bigint): Promise<string[]> {
    const params = [digest(n), height, [digest(50n * n)], [digest(-1n - 50n * n)]];
    const [row] = await db.read((read) => read.query(`EXPLAIN (FORMAT JSON) ${PASSPORT_EVENTS_SQL}`, params));
    const found: string[] = [];
    const walk = (node: Record<string, unknown>) => {
      if (typeof node["Index Name"] === "string") found.push(`${node["Node Type"] as string} ${node["Relation Name"] ?? ""} ${node["Index Name"]}`.replace(/\s+/g, " "));
      if (node["Node Type"] === "Seq Scan") found.push(`Seq Scan ${node["Relation Name"] as string}`);
      for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
    };
    const json = (typeof row?.["QUERY PLAN"] === "string" ? JSON.parse(row["QUERY PLAN"] as string) : row?.["QUERY PLAN"]) as { Plan: Record<string, unknown> }[];
    walk((json[0] as { Plan: Record<string, unknown> }).Plan);
    return found;
  }

  it("builds one partial index (contract_address, height) on zswap_inputs and one on zswap_outputs, and the query reads each through its own", async () => {
    const db = await database(true);
    try {
      const indexes = await db.read((read) =>
        read.query(
          `SELECT t.relname AS "table", c.relname AS name, pg_get_indexdef(c.oid) AS definition FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = 'core_ledger_state' AND starts_with(c.relname, $1) ORDER BY 1`,
          [TABLE_INDEX_PREFIX],
        ),
      );
      expect(indexes.map((row) => row.table)).toEqual(["zswap_inputs", "zswap_outputs"]);
      for (const row of indexes) expect(row.definition as string).toMatch(/\(contract_address, height\) WHERE \(contract_address IS NOT NULL\)$/);
      const scans = await plan(db, 3n, BigInt(ROWS));
      const names = new Map(indexes.map((row) => [row.table as string, row.name as string]));
      expect(scans.filter((scan) => scan.startsWith("Seq Scan"))).toEqual([]);
      for (const table of ["zswap_inputs", "zswap_outputs"]) {
        expect(scans.some((scan) => /Index Scan|Bitmap Index Scan/.test(scan) && scan.endsWith(names.get(table) as string)), `${table}: ${scans.join("; ")}`).toBe(true);
      }
    } finally {
      await db.close();
    }
  }, 300_000);

  it("answers the account's outputs and inputs among the coins asked, none of another account's, none above the height", async () => {
    const db = await database(true);
    try {
      // Contract 3 owns rows 150, 1150, 2150, … (heights 15, 115, 215, …).
      const asked = [150n, 1_150n, 2_150n, 200n];
      const read = (height: bigint) =>
        db.read((r) => readEvents(r as ReadHandle, `0x${hex(digest(3n))}`, height, asked.map(digest), asked.map((g) => digest(-1n - g))));
      const all = await read(BigInt(ROWS));
      expect([...all.outputs].sort()).toEqual([150n, 1_150n, 2_150n].map((g) => hex(digest(g))).sort());
      expect([...all.inputs].sort()).toEqual([150n, 1_150n, 2_150n].map((g) => hex(digest(-1n - g))).sort());
      const early = await read(115n);
      expect([...early.outputs].sort()).toEqual([150n, 1_150n].map((g) => hex(digest(g))).sort());
      expect(early.inputs.size).toBe(2);
    } finally {
      await db.close();
    }
  }, 300_000);

  it("without the module's declaration, no index is built and the query scans the tables (the control of the plan check)", async () => {
    const db = await database(false);
    try {
      const scans = await plan(db, 3n, BigInt(ROWS));
      expect(scans.filter((scan) => scan.startsWith("Seq Scan")).sort()).toEqual(["Seq Scan zswap_inputs", "Seq Scan zswap_outputs"]);
    } finally {
      await db.close();
    }
  }, 300_000);
});
