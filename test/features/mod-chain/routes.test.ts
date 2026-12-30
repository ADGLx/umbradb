import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_BLOCK_COMMIT } from "../../../src/backbone/core-block-commit/core-block-commit.js";
import { insertBlockRow, insertRuntimeRow } from "../../../src/backbone/core-block-commit/sql.js";
import { CORE_BLOCK_PARSED } from "../../../src/backbone/core-block-parsed/core-block-parsed.js";
import { insertTransactionRows } from "../../../src/backbone/core-block-parsed/sql.js";
import { CORE_CHAIN_MIGRATION } from "../../../src/backbone/core-chain/sql.js";
import { CORE_LEDGER_STATE } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CORE_TX_IDENTIFIERS, TX_IDENTIFIERS_ITEM } from "../../../src/backbone/core-tx-identifiers/core-tx-identifiers.js";
import { insertIdentifierRows } from "../../../src/backbone/core-tx-identifiers/sql.js";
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
import { outputOf } from "../../modules/route-output.js";

/**
 * `mod-chain`'s three routes over the core tables as their own migrations create them, on PostgreSQL and PGlite, with
 * the module's index built at startup from its declaration (`tableIndexes`): a chain of six blocks, S = 100 to 105,
 * written with the core's own statements, read through each route's handler with its input schema.
 * - `getTransaction`: a hash stored at two heights gives two rows, lower first; a hash not stored, an empty list;
 *   nothing above the read's height; each row's protocol version is the runtime in force at its height; segments
 *   listed where `core-ledger-state` runs, null where it does not; by identifier, every transaction holding it, whatever
 *   its hash; identifiers listed where `core-tx-identifiers` ran at the transaction's height, null elsewhere; an
 *   identifier refused where no part provides `tx-identifiers`;
 * - `getBlock`: by height and by hash the same answer; block S's parent hash is the identity's; `transactions` null
 *   only below the module's first height for a block without a row; the refusals `invalid-request`, `height-ahead`
 *   and `no-block`;
 * - `getHead`: the read's height, hash, time and protocol version;
 * - the index: one, not unique, on `transactions (tx_hash)`, and the lookup reads it.
 */

const bytes = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
/** These routes ask for no contract state. */
const rebuildState = async (): Promise<Uint8Array> => {
  throw new Error("a contract state was asked for");
};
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

/** A transaction identifier: a tag byte and 32 bytes, as the ledger serializes one. */
const id = (byte: number): Uint8Array => Uint8Array.of(0, ...new Uint8Array(32).fill(byte));
/** A's own identifier, and one B shares with D: B merged D's offer into another transaction, so its hash is not D's. */
const ID_A = id(0x1a);
const ID_SHARED = id(0x5d);
const ID_B = id(0x1b);

type Tx = { index: number; hash: Uint8Array; kind: "regular" | "system"; size: number; outcome: "success" | "partial" | "failure"; segments: boolean[]; ids: Uint8Array[] };
/** The chain: each block's transactions, with the segment results `core-ledger-state` stores. Block 102 has none. */
const CHAIN: readonly (readonly [bigint, readonly Tx[]])[] = [
  [100n, [{ index: 0, hash: SYSTEM, kind: "system", size: 40, outcome: "success", segments: [], ids: [] }]],
  [101n, [
    { index: 0, hash: A, kind: "regular", size: 2201, outcome: "success", segments: [true, true], ids: [ID_A] },
    { index: 1, hash: D, kind: "regular", size: 86, outcome: "partial", segments: [true, true, false], ids: [ID_SHARED] },
  ]],
  [102n, []],
  [103n, [{ index: 0, hash: D, kind: "regular", size: 86, outcome: "failure", segments: [false], ids: [ID_SHARED] }]],
  [104n, [{ index: 0, hash: B, kind: "regular", size: 4120, outcome: "success", segments: [true], ids: [ID_B, ID_SHARED] }]],
  [105n, [{ index: 0, hash: C, kind: "regular", size: 300, outcome: "success", segments: [true], ids: [id(0x1c)] }]],
];

/** The first height `core-tx-identifiers` ran at, as the configuration history records it: 101, above S. */
const IDENTIFIERS_FROM = 101n;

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
      const core = [CORE_BLOCK_COMMIT, CORE_BLOCK_PARSED, CORE_TX_IDENTIFIERS, ...(ledgerState ? [CORE_LEDGER_STATE] : [])] as ModuleDeclaration[];
      const parts = [...core.map((module) => partOf(module)), partOf(MOD_CHAIN as ModuleDeclaration, tableIndexRequests(MOD_CHAIN as ModuleDeclaration, core))];
      await startDatabase(db, { plan: planSchemas(parts), parts, committedVersions: new Map(), handles: { height: null } });
      await db.transaction(async (tx) => {
        // core-chain's tables, one statement at a time (the API sends one statement a call).
        for (const statement of CORE_CHAIN_MIGRATION.sql.split(/;\n/)) if (statement.trim() !== "") await tx.execute(statement);
        await tx.execute("INSERT INTO core_chain.identity (id, genesis_hash, start_height, start_parent_hash) VALUES (1, $1, $2, $3)", [bytes(0x01), S, START_PARENT]);
        await tx.execute("INSERT INTO core_chain.config (entry_id, start, stop, version, provides) VALUES ($1, $2, NULL, '1.0.0', $3::text[])", [
          CORE_TX_IDENTIFIERS.id,
          IDENTIFIERS_FROM,
          [TX_IDENTIFIERS_ITEM],
        ]);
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
          if (height >= IDENTIFIERS_FROM) {
            const rows = transactions.flatMap((t) => t.ids.map((identifier, seq) => ({ txIndex: t.index, seq, identifier })));
            if (rows.length > 0) await insertIdentifierRows(tx, height, rows);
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

  const OPTIONS: ChainRouteOptions = { segments: true, firstHeight: S, provided: () => true, addressPrefix: null, rebuildState };
  type Routes = ReturnType<typeof routesOf>;
  type AnyRoute = Routes[keyof Routes];
  /** `route`'s answer to `input` read at committed height `at`, as its output schema writes it. */
  const ask = (db: Database, route: AnyRoute, input: Record<string, unknown>, at = 104n): Promise<any> =>
    db.read(async (read) => {
      const answer = await outputOf(await route.handle(route.input.parse(input) as never, { read, height: at, hash: hex(blockHash(at)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } }));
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
  const located = (height: bigint, t: Tx, segments = true, identifiers = true) => ({
    hash: hex(t.hash),
    height: String(height),
    txIndex: t.index,
    blockHash: hex(blockHash(height)),
    blockTime: blockTimeText(timeMs(height)),
    protocolVersion: specAt(height),
    kind: t.kind,
    size: t.size,
    outcome: t.outcome,
    segments: segments ? segmentsOf(t) : null,
    // Block S is below the identifiers' first height: none stored, which is not none at all.
    identifiers: identifiers && height >= IDENTIFIERS_FROM ? t.ids.map(hex) : null,
  });
  const txOf = (height: bigint, index: number): Tx => (CHAIN.find(([h]) => h === height)?.[1][index]) as Tx;

  it("getTransaction gives every stored transaction with the hash, lower height first, and an empty list for one not stored", async () => {
    await withChain(true, async (db) => {
      const { getTransaction } = routesOf(OPTIONS);
      expect(await ask(db, getTransaction, { hash: hex(A) })).toEqual({ transactions: [located(101n, txOf(101n, 0))] });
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
      // Not stored, and stored only above the read's height: an empty list, without the read's height (the headers carry it).
      expect(await ask(db, getTransaction, { hash: hex(bytes(0x77)) })).toEqual({ transactions: [] });
      expect(await ask(db, getTransaction, { hash: hex(C) })).toEqual({ transactions: [] });
      expect((await ask(db, getTransaction, { hash: hex(C) }, 105n)).transactions).toEqual([located(105n, txOf(105n, 0))]);
      // Read at 102, only the first of the two.
      expect((await ask(db, getTransaction, { hash: hex(D) }, 102n)).transactions).toEqual([located(101n, txOf(101n, 1))]);
    });
  });

  it("getTransaction by identifier gives every stored transaction holding it, whatever its hash, lower height first", async () => {
    await withChain(true, async (db) => {
      const { getTransaction } = routesOf(OPTIONS);
      expect(await ask(db, getTransaction, { identifier: hex(ID_A) })).toEqual({ transactions: [located(101n, txOf(101n, 0))] });
      // D at 101 and 103, and B at 104, which merged D's offer: three hashes' worth of rows, each with all its identifiers.
      const shared = await ask(db, getTransaction, { identifier: hex(ID_SHARED) });
      expect(shared.transactions).toEqual([located(101n, txOf(101n, 1)), located(103n, txOf(103n, 0)), located(104n, txOf(104n, 0))]);
      expect(shared.transactions[2].identifiers).toEqual([hex(ID_B), hex(ID_SHARED)]);
      expect((await ask(db, getTransaction, { identifier: hex(ID_SHARED) }, 103n)).transactions).toHaveLength(2);
      // Not stored, and stored only above the read's height: an empty list.
      expect(await ask(db, getTransaction, { identifier: hex(id(0x77)) })).toEqual({ transactions: [] });
      expect(await ask(db, getTransaction, { identifier: hex(id(0x1c)) })).toEqual({ transactions: [] });
      // A system transaction at or above the first height has none; S is below it, so its list is null.
      expect((await ask(db, getTransaction, { hash: hex(SYSTEM) })).transactions[0].identifiers).toBeNull();
    });
  });

  it("getTransaction refuses neither or both of hash and identifier, and an identifier where no part provides tx-identifiers", async () => {
    await withChain(true, async (db) => {
      const { getTransaction } = routesOf(OPTIONS);
      expect(await refusal(db, getTransaction, {})).toMatchObject({ kind: "invalid-argument", code: "invalid-request" });
      expect(await refusal(db, getTransaction, { hash: hex(A), identifier: hex(ID_A) })).toMatchObject({ kind: "invalid-argument", code: "invalid-request" });
      const without = routesOf({ ...OPTIONS, provided: (item) => item !== TX_IDENTIFIERS_ITEM });
      expect(await refusal(db, without.getTransaction, { identifier: hex(ID_A) })).toMatchObject({ kind: "failed-precondition", code: "identifiers-unavailable" });
      // By hash it still answers, with null identifiers.
      expect((await ask(db, without.getTransaction, { hash: hex(A) })).transactions).toEqual([located(101n, txOf(101n, 0), true, false)]);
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
        block: {
          height: "101",
          hash: hex(blockHash(101n)),
          parentHash: hex(blockHash(100n)),
          blockTime: blockTimeText(timeMs(101n)),
          protocolVersion: SPEC_BEFORE,
          transactions: [0, 1].map((i) => {
            const t = txOf(101n, i);
            return { hash: hex(t.hash), txIndex: t.index, kind: t.kind, size: t.size, outcome: t.outcome, segments: segmentsOf(t), identifiers: t.ids.map(hex) };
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

  it("getBlock gives each transaction's identifiers, null below core-tx-identifiers' first height and where no part provides tx-identifiers", async () => {
    await withChain(true, async (db) => {
      const identifiersAt = async (routes: Routes, height: string) =>
        (await ask(db, routes.getBlock, { height })).block.transactions.map((t: { identifiers: unknown }) => t.identifiers);
      expect(await identifiersAt(routesOf(OPTIONS), "100")).toEqual([null]);
      expect(await identifiersAt(routesOf(OPTIONS), "104")).toEqual([[hex(ID_B), hex(ID_SHARED)]]);
      expect(await identifiersAt(routesOf({ ...OPTIONS, provided: (item) => item !== TX_IDENTIFIERS_ITEM }), "101")).toEqual([null, null]);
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
  const { getTransaction, getBlock, getHead } = routesOf({ segments: false, firstHeight: 0n, provided: () => false, addressPrefix: null, rebuildState });
  const hash = hex(bytes(0xab));
  it("take a hash as 0x and 64 lowercase hex digits, an identifier as 0x and whole bytes of hex, and a height as digits", () => {
    expect(getTransaction.input.parse({ hash })).toEqual({ hash });
    expect(getTransaction.input.parse({ identifier: hex(id(1)) })).toEqual({ identifier: hex(id(1)) });
    expect(getBlock.input.parse({ height: "3672993" })).toEqual({ height: 3_672_993n });
    expect(getBlock.input.parse({ hash })).toEqual({ hash });
    expect(getHead.input.parse({})).toEqual({});
  });

  it("refuse a hash in another case, without 0x or of another length, a malformed height and a parameter they do not declare", () => {
    const identifier = hex(id(1));
    for (const input of [
      { hash: hash.toUpperCase() },
      { hash: `0X${hash.slice(2)}` },
      { hash: hash.slice(2) },
      { hash: hash.slice(0, -2) },
      { hash: `${hash}00` },
      { hash, other: 1 },
      { identifier: "0x" },
      { identifier: identifier.slice(2) },
      { identifier: identifier.slice(0, -1) },
      { identifier: identifier.toUpperCase() },
    ]) {
      expect(getTransaction.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
    for (const input of [{ height: "-1" }, { height: "1.5" }, { height: "abc" }, { height: "18446744073709551616" }, { hash: hash.slice(2) }, { other: 1 }]) {
      expect(getBlock.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
    expect(getHead.input.safeParse({ height: "1" }).success).toBe(false);
  });
});
