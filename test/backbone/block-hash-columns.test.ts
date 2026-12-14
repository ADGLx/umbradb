import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_CONTRACT_LOGS_FAST } from "../../src/backbone/core-contract-logs-fast/core-contract-logs-fast.js";
import { CORE_MODULES } from "../../src/cli/build-modules.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../runner/process-backends.js";
import { a109Scenario, runRange } from "./contract-data-checks.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * A block's hash is stored once, in `core_block_commit.blocks.hash`: no other table holds the hashes of the stored
 * blocks. A process with every core module, the full log provider among them, runs a synthetic chain from 0 to its
 * head; then every `bytea` column of every table is searched for the hash of each stored block.
 *
 * Left out of the search:
 * - `core_chain.identity`: it holds the chain's genesis hash and block S's parent hash, one row for the database and not
 *   a row per height, and at S = 0 its genesis hash is block 0's;
 * - `watch.rows`: the ingest harness's own user module, which records each block's hash; it is no core table.
 */

/** The tables every search leaves out (see the module comment). */
const LEFT_OUT = ["core_chain.identity", "watch.rows"];

/** Every core module the command's build ships, with the full log provider and not the fast one. */
const EVERY_CORE = CORE_MODULES.filter((part) => part.id !== CORE_CONTRACT_LOGS_FAST.id);

/** Every `bytea` column of every table, the system catalogs left out. */
const COLUMNS_SQL = `SELECT c.table_schema AS s, c.table_name AS t, c.column_name AS c FROM information_schema.columns c
  JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
  WHERE t.table_type = 'BASE TABLE' AND c.data_type = 'bytea'
    AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
  ORDER BY 1, 2, 3`;

const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * The columns holding the hash of a stored block, as `schema.table.column: rows`, `skip` left out of the search (by
 * `schema.table.column`, or `schema.table` for a whole table).
 */
async function holders(db: ProcessDatabase, skip: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const row of await db.query(COLUMNS_SQL)) {
    const [schema, table, column] = [row.s, row.t, row.c] as [string, string, string];
    if (skip.includes(`${schema}.${table}`) || skip.includes(`${schema}.${table}.${column}`)) continue;
    const [count] = await db.query(
      `SELECT count(*)::int AS n FROM ${quoted(schema)}.${quoted(table)} x ` +
        `WHERE x.${quoted(column)} IN (SELECT hash FROM core_block_commit.blocks)`,
    );
    const n = Number(count?.n ?? 0);
    if (n > 0) found.push(`${schema}.${table}.${column}: ${n}`);
  }
  return found;
}

describe.each(PROCESS_BACKENDS)("the block hashes on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("after a run of every core module, no column but core_block_commit.blocks.hash holds a stored block's hash", async () => {
    const expected = await a109Scenario();
    const { head } = expected.scenario;
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, head, { core: EVERY_CORE });
    expect(ran.halt).toBeUndefined();
    expect(ran.status.cursor).toBe(head);
    expect(await db.query("SELECT count(*)::int AS n FROM core_block_commit.blocks")).toEqual([{ n: Number(head) + 1 }]);
    // The search finds the blocks table's own column, one row per stored block.
    expect(await holders(db, LEFT_OUT)).toEqual([`core_block_commit.blocks.hash: ${Number(head) + 1}`]);
    expect(await holders(db, [...LEFT_OUT, "core_block_commit.blocks.hash"])).toEqual([]);
  }, PATIENCE_MS * 3);
});
