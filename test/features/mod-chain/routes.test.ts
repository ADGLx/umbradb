import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_BLOCK_COMMIT } from "../../../src/backbone/core-block-commit/core-block-commit.js";
import { insertBlockRow, insertRuntimeRow } from "../../../src/backbone/core-block-commit/sql.js";
import { CORE_BLOCK_PARSED } from "../../../src/backbone/core-block-parsed/core-block-parsed.js";
import { insertTransactionRows } from "../../../src/backbone/core-block-parsed/sql.js";
import { CORE_CHAIN_MIGRATION } from "../../../src/backbone/core-chain/sql.js";
import { CORE_LEDGER_STATE } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { Database } from "../../../src/db/api.js";
import { type MigrationPart, startDatabase } from "../../../src/db/migrate.js";
import { planSchemas, type SchemaModule } from "../../../src/db/roles.js";
import { TABLE_INDEX_PREFIX } from "../../../src/db/table-indexes.js";
import { blockTimeText, type ChainRouteOptions } from "../../../src/features/mod-chain/handlers.js";
import { MOD_CHAIN } from "../../../src/features/mod-chain/mod-chain.js";
import { routesOf } from "../../../src/features/mod-chain/routes.js";
import { TRANSACTIONS_BY_HASH_SQL } from "../../../src/features/mod-chain/sql.js";
import { tableIndexRequests } from "../../../src/modules/adapters.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { DEFAULT_RANGE_BOUNDS, RouteError } from "../../../src/modules/route.js";
import { BACKENDS } from "../../db/backends.js";

/**
 * `mod-chain`'s three routes over the core tables as their own migrations create them, on PostgreSQL and PGlite, with
 * the module's index built at startup from its declaration (`tableIndexes`): a chain of six blocks, S = 100 to 105,
 * written with the core's own statements, read through each route's handler with its input schema.
 * - `getTransaction`: a hash stored at two heights gives two rows, lower first; a hash not stored, an empty list;
 *   nothing above the read's height; each row's protocol version is the runtime in force at its height; segments
 *   listed where `core-ledger-state` runs, null where it does not;
 * - `getBlock`: by height and by hash the same answer; block S's parent hash is the identity's; `transactions` null
 *   only below the module's first height for a block without a row; the refusals `invalid-request`, `height-ahead`
 *   and `no-block`;
 * - `getHead`: the read's height, hash, time and protocol version;
 * - the index: one, not unique, on `transactions (tx_hash)`, and the lookup reads it.
 */

const bytes = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (b: Uint8Array): string => `0x${Buffer.from(b).toString("hex")}`;
const S = 100n;
const blockHash = (height: bigint): Uint8Array => bytes(Number(height));
const START_PARENT = bytes(0xee);
/** A block's time: six seconds a height, block 104 a quarter of a second later. */
const timeMs = (height: bigint): bigint => 1_764_680_000_000n + height * 6_000n + (height === 104n ? 250n : 0n);
const SPEC_BEFORE = 2_001_000;
const SPEC_AFTER = 2_001_100;
const specAt = (height: bigint): number => (height >= 103n ? SPEC_AFTER : SPEC_BEFORE);

const SYSTEM = bytes(0x50);
const A = bytes(0xa1);
/** Stored twice: at 101 (partial) and at 103 (failure). */
const D = bytes(0xd2);
const B = bytes(0xb3);
const C = bytes(0xc4);

type Tx = { index: number; hash: Uint8Array; kind: "regular" | "system"; size: number; outcome: "success" | "partial" | "failure"; segments: boolean[] };
/** The chain: each block's transactions, with the segment results `core-ledger-state` stores. Block 102 has none. */
const CHAIN: readonly (readonly [bigint, readonly Tx[]])[] = [
  [100n, [{ index: 0, hash: SYSTEM, kind: "system", size: 40, outcome: "success", segments: [] }]],
  [101n, [
    { index: 0, hash: A, kind: "regular", size: 2201, outcome: "success", segments: [true, true] },
    { index: 1, hash: D, kind: "regular", size: 86, outcome: "partial", segments: [true, true, false] },
  ]],
  [102n, []],
  [103n, [{ index: 0, hash: D, kind: "regular", size: 86, outcome: "failure", segments: [false] }]],
  [104n, [{ index: 0, hash: B, kind: "regular", size: 4120, outcome: "success", segments: [true] }]],
  [105n, [{ index: 0, hash: C, kind: "regular", size: 300, outcome: "success", segments: [true] }]],
];

type TestPart = MigrationPart & SchemaModule;
const partOf = (module: ModuleDeclaration, tableIndexes?: MigrationPart["tableIndexes"]): TestPart => ({
  id: module.id,
  version: module.version,
  requires: module.id === MOD_CHAIN.id ? ["blocks", "block-parsed"] : [],
  provides: module.provides.map((item) => ({ name: item.name, ...(item.table === undefined ? {} : { table: { schema: item.table.schema, tables: [...item.table.tables] } }) })),
  migrations: module.migrations,
  ...(tableIndexes === undefined ? {} : { tableIndexes }),
});

describe.each(BACKENDS)("mod-chain's routes on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  /** A database with the core tables, the module's index, and the chain written through `through`. */
  async function withChain<T>(ledgerState: boolean, body: (db: Database) => Promise<T>, through = 105n): Promise<T> {
    const db = (await backend.database("SELECT 1")).db;
    try {
      const core = [CORE_BLOCK_COMMIT, CORE_BLOCK_PARSED, ...(ledgerState ? [CORE_LEDGER_STATE] : [])] as ModuleDeclaration[];
      const parts = [...core.map((module) => partOf(module)), partOf(MOD_CHAIN as ModuleDeclaration, tableIndexRequests(MOD_CHAIN as ModuleDeclaration, core))];
      await startDatabase(db, { plan: planSchemas(parts), parts, committedVersions: new Map(), handles: { height: null } });
      await db.transaction(async (tx) => {
        // core-chain's tables, one statement at a time (the API sends one statement a call).
        for (const statement of CORE_CHAIN_MIGRATION.sql.split(/;\n/)) if (statement.trim() !== "") await tx.execute(statement);
        await tx.execute("INSERT INTO core_chain.identity (id, genesis_hash, start_height, start_parent_hash) VALUES (1, $1, $2, $3)", [bytes(0x01), S, START_PARENT]);
        for (const [height, transactions] of CHAIN) {
          if (height > through) continue;
          await insertBlockRow(tx, { height, hash: blockHash(height), timestampMs: timeMs(height) });
          if (height === S || specAt(height) !== specAt(height - 1n)) await insertRuntimeRow(tx, { height, specVersion: specAt(height), ledgerVersion: "9.0.0" });
          if (transactions.length > 0) {
            await insertTransactionRows(
              tx,
              height,
              transactions.map((t, i) => ({ index: t.index, size: t.size, eventIndex: i, phaseIndex: t.kind === "system" ? null : i, hash: t.hash, kind: t.kind, outcome: t.outcome })),
            );
          }
          if (ledgerState) {
            for (const t of transactions) {
              for (const [segment, success] of t.segments.entries()) {
                await tx.execute("INSERT INTO core_ledger_state.segment_results (height, tx_index, segment, success) VALUES ($1, $2, $3, $4)", [height, t.index, segment, success]);
              }
            }
          }
        }
      });
      return await body(db);
    } finally {
      await db.close();
    }
  }

  const OPTIONS: ChainRouteOptions = { segments: true, firstHeight: S, provided: () => true, addressPrefix: null };
  type Routes = ReturnType<typeof routesOf>;
  type AnyRoute = Routes[keyof Routes];
  /** `route`'s answer to `input` read at committed height `at`, as its output schema writes it. */
  const ask = (db: Database, route: AnyRoute, input: Record<string, unknown>, at = 104n): Promise<any> =>
    db.read(async (read) => {
      const answer = await route.handle(route.input.parse(input) as never, { read, height: at, hash: hex(blockHash(at)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } });
      return z.encode(route.output as z.ZodType, answer);
    });
  const refusal = async (db: Database, route: AnyRoute, input: Record<string, unknown>, at = 104n): Promise<RouteError> => {
    const error = await ask(db, route, input, at).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(RouteError);
    return error as RouteError;
  };
  const segmentsOf = (t: Tx) => t.segments.map((success, segment) => ({ segment, success }));
  const located = (height: bigint, t: Tx, segments = true) => ({
    height: String(height),
    txIndex: t.index,
    blockHash: hex(blockHash(height)),
    blockTime: blockTimeText(timeMs(height)),
    protocolVersion: specAt(height),
    kind: t.kind,
    size: t.size,
    outcome: t.outcome,
    segments: segments ? segmentsOf(t) : null,
  });
  const txOf = (height: bigint, index: number): Tx => (CHAIN.find(([h]) => h === height)?.[1][index]) as Tx;

  it("getTransaction gives every stored transaction with the hash, lower height first, and an empty list for one not stored", async () => {
    await withChain(true, async (db) => {
      const { getTransaction } = routesOf(OPTIONS);
      expect(await ask(db, getTransaction, { hash: hex(A) })).toEqual({ height: "104", hash: hex(blockHash(104n)), transactions: [located(101n, txOf(101n, 0))] });
      // One hash at two heights: two rows, by height; the runtime changed between them.
      const twice = await ask(db, getTransaction, { hash: hex(D) });
      expect(twice.transactions).toEqual([located(101n, txOf(101n, 1)), located(103n, txOf(103n, 0))]);
      expect(twice.transactions.map((row: { protocolVersion: number }) => row.protocolVersion)).toEqual([SPEC_BEFORE, SPEC_AFTER]);
      // A partial success lists its failed segment; a block time with milliseconds keeps them.
      expect(twice.transactions[0].segments).toEqual([{ segment: 0, success: true }, { segment: 1, success: true }, { segment: 2, success: false }]);
      expect((await ask(db, getTransaction, { hash: hex(B) })).transactions[0].blockTime).toMatch(/\.250Z$/);
      // A system transaction has no segment: an empty list where core-ledger-state runs.
      expect((await ask(db, getTransaction, { hash: hex(SYSTEM) })).transactions).toEqual([located(100n, txOf(100n, 0))]);
      expect(txOf(100n, 0).segments).toEqual([]);
      // Not stored, and stored only above the read's height: an empty list with the height read at.
      expect(await ask(db, getTransaction, { hash: hex(bytes(0x77)) })).toEqual({ height: "104", hash: hex(blockHash(104n)), transactions: [] });
      expect(await ask(db, getTransaction, { hash: hex(C) })).toEqual({ height: "104", hash: hex(blockHash(104n)), transactions: [] });
      expect((await ask(db, getTransaction, { hash: hex(C) }, 105n)).transactions).toEqual([located(105n, txOf(105n, 0))]);
      // Read at 102, only the first of the two.
      expect((await ask(db, getTransaction, { hash: hex(D) }, 102n)).transactions).toEqual([located(101n, txOf(101n, 1))]);
    });
  });

  it("getTransaction and getBlock give null segments, and the outcome still, where no part provides segment-results", async () => {
    await withChain(false, async (db) => {
      const { getTransaction, getBlock } = routesOf({ ...OPTIONS, segments: false });
      expect((await ask(db, getTransaction, { hash: hex(D) })).transactions).toEqual([located(101n, txOf(101n, 1), false), located(103n, txOf(103n, 0), false)]);
      const block = await ask(db, getBlock, { height: "101" });
      expect(block.block.transactions.map((t: { outcome: string; segments: unknown }) => [t.outcome, t.segments])).toEqual([["success", null], ["partial", null]]);
    });
  });

  it("getBlock gives a block's header and transactions by index, the same by height and by hash", async () => {
    await withChain(true, async (db) => {
      const { getBlock } = routesOf(OPTIONS);
      const byHeight = await ask(db, getBlock, { height: "101" });
      expect(byHeight).toEqual({
        height: "104",
        hash: hex(blockHash(104n)),
        block: {
          height: "101",
          hash: hex(blockHash(101n)),
          parentHash: hex(blockHash(100n)),
          blockTime: blockTimeText(timeMs(101n)),
          protocolVersion: SPEC_BEFORE,
          transactions: [0, 1].map((i) => {
            const t = txOf(101n, i);
            return { hash: hex(t.hash), txIndex: t.index, kind: t.kind, size: t.size, outcome: t.outcome, segments: segmentsOf(t) };
          }),
        },
      });
      expect(await ask(db, getBlock, { hash: hex(blockHash(101n)) })).toEqual(byHeight);
      // Block S: its parent hash is the one the identity holds.
      const start = await ask(db, getBlock, { height: 100 });
      expect(start.block).toMatchObject({ height: "100", parentHash: hex(START_PARENT), protocolVersion: SPEC_BEFORE });
      expect(await ask(db, getBlock, { hash: hex(blockHash(100n)) })).toEqual(start);
      // An empty block at or above the module's first height: an empty list.
      expect((await ask(db, getBlock, { height: "102" })).block.transactions).toEqual([]);
      expect((await ask(db, getBlock, { height: "103" })).block).toMatchObject({ protocolVersion: SPEC_AFTER, parentHash: hex(blockHash(102n)) });
      // The head itself, by height.
      expect((await ask(db, getBlock, { height: "104" })).block).toMatchObject({ height: "104", hash: hex(blockHash(104n)) });
    });
  });

  it("getBlock gives transactions null only for a block below the module's first height with no transaction row", async () => {
    await withChain(true, async (db) => {
      const { getBlock } = routesOf({ ...OPTIONS, firstHeight: 103n });
      expect((await ask(db, getBlock, { height: "102" })).block.transactions).toBeNull();
      expect((await ask(db, getBlock, { height: "101" })).block.transactions).toHaveLength(2);
      expect((await ask(db, getBlock, { height: "103" })).block.transactions).toHaveLength(1);
    });
  });

  it("getBlock refuses neither or both of height and hash, a height above the read's, and a block not stored", async () => {
    await withChain(true, async (db) => {
      const { getBlock } = routesOf(OPTIONS);
      expect(await refusal(db, getBlock, {})).toMatchObject({ kind: "invalid-argument", code: "invalid-request" });
      expect(await refusal(db, getBlock, { height: "101", hash: hex(blockHash(101n)) })).toMatchObject({ kind: "invalid-argument", code: "invalid-request" });
      expect(await refusal(db, getBlock, { height: "105" })).toMatchObject({ kind: "out-of-range", code: "height-ahead" });
      expect(await refusal(db, getBlock, { height: "99" })).toMatchObject({ kind: "not-found", code: "no-block" });
      expect(await refusal(db, getBlock, { hash: hex(bytes(0x77)) })).toMatchObject({ kind: "not-found", code: "no-block" });
      // Block 105's hash, read at 104: not a block yet.
      expect(await refusal(db, getBlock, { hash: hex(blockHash(105n)) })).toMatchObject({ kind: "not-found", code: "no-block" });
      expect((await ask(db, getBlock, { hash: hex(blockHash(105n)) }, 105n)).block.height).toBe("105");
    });
  });

  it("getHead gives the read's height, its hash, time and protocol version", async () => {
    await withChain(true, async (db) => {
      const { getHead } = routesOf(OPTIONS);
      expect(await ask(db, getHead, {})).toEqual({ height: "104", hash: hex(blockHash(104n)), blockTime: blockTimeText(timeMs(104n)), protocolVersion: SPEC_AFTER });
      expect(await ask(db, getHead, {}, 100n)).toEqual({ height: "100", hash: hex(blockHash(100n)), blockTime: blockTimeText(timeMs(100n)), protocolVersion: SPEC_BEFORE });
    });
  });

  it("builds one index, not unique, on core_block_parsed.transactions (tx_hash), and the lookup by hash reads it", async () => {
    await withChain(false, async (db) => {
      const indexes = await db.read((read) =>
        read.query(
          `SELECT t.relname AS "table", pg_get_indexdef(c.oid) AS definition, i.indisunique AS "unique" FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = 'core_block_parsed' AND starts_with(c.relname, $1)`,
          [TABLE_INDEX_PREFIX],
        ),
      );
      expect(indexes).toHaveLength(1);
      expect(indexes[0]).toMatchObject({ table: "transactions", unique: false });
      expect(indexes[0]?.definition as string).toMatch(/\(tx_hash\)$/);
      // 50,000 more rows, so that the planner has a choice.
      await db.transaction(async (tx) => {
        await tx.execute(`INSERT INTO core_block_parsed.transactions (height, tx_index, size, event_index, phase_index, tx_hash, kind, outcome)
          SELECT 1000 + g / 10, g % 10, 100, 0, 0, sha256(int8send(g)), 'regular', 'success' FROM generate_series(0, 49999) g`);
        await tx.execute("ANALYZE core_block_parsed.transactions");
      });
      const [row] = await db.read((read) => read.query(`EXPLAIN (FORMAT JSON) ${TRANSACTIONS_BY_HASH_SQL}`, [D, 104n]));
      const nodes: string[] = [];
      const walk = (node: Record<string, unknown>) => {
        nodes.push(`${node["Node Type"] as string} ${(node["Relation Name"] as string | undefined) ?? ""} ${(node["Index Name"] as string | undefined) ?? ""}`.replace(/\s+/g, " ").trim());
        for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
      };
      const json = (typeof row?.["QUERY PLAN"] === "string" ? JSON.parse(row["QUERY PLAN"] as string) : row?.["QUERY PLAN"]) as { Plan: Record<string, unknown> }[];
      walk((json[0] as { Plan: Record<string, unknown> }).Plan);
      expect(nodes.filter((node) => node.startsWith("Seq Scan transactions")), nodes.join("; ")).toEqual([]);
      expect(nodes.some((node) => /Index Scan/.test(node) && node.includes(TABLE_INDEX_PREFIX)), nodes.join("; ")).toBe(true);
    });
  }, 120_000);
});

describe("mod-chain's input schemas", () => {
  const { getTransaction, getBlock, getHead } = routesOf({ segments: false, firstHeight: 0n, provided: () => false, addressPrefix: null });
  const hash = hex(bytes(0xab));
  it("take a hash as 0x and 64 lowercase hex digits, and a height as digits", () => {
    expect(getTransaction.input.parse({ hash })).toEqual({ hash });
    expect(getBlock.input.parse({ height: "3672993" })).toEqual({ height: 3_672_993n });
    expect(getBlock.input.parse({ hash })).toEqual({ hash });
    expect(getHead.input.parse({})).toEqual({});
  });

  it("refuse a hash in another case, without 0x or of another length, a malformed height and a parameter they do not declare", () => {
    for (const input of [{}, { hash: hash.toUpperCase() }, { hash: `0X${hash.slice(2)}` }, { hash: hash.slice(2) }, { hash: hash.slice(0, -2) }, { hash: `${hash}00` }, { hash, other: 1 }]) {
      expect(getTransaction.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
    for (const input of [{ height: "-1" }, { height: "1.5" }, { height: "abc" }, { height: "18446744073709551616" }, { hash: hash.slice(2) }, { other: 1 }]) {
      expect(getBlock.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
    expect(getHead.input.safeParse({ height: "1" }).success).toBe(false);
  });
});
