import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_BLOCK_COMMIT } from "../../../src/backbone/core-block-commit/core-block-commit.js";
import { insertBlockRow, insertRuntimeRow } from "../../../src/backbone/core-block-commit/sql.js";
import { CORE_BLOCK_PARSED } from "../../../src/backbone/core-block-parsed/core-block-parsed.js";
import { insertTransactionRows } from "../../../src/backbone/core-block-parsed/sql.js";
import { CORE_CHAIN_MIGRATION } from "../../../src/backbone/core-chain/sql.js";
import { CORE_CONTRACT_STATES } from "../../../src/backbone/core-contract-states/core-contract-states.js";
import { CORE_LEDGER_STATE } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CORE_UNSHIELDED } from "../../../src/backbone/core-unshielded/core-unshielded.js";
import type { Database, ReadHandle } from "../../../src/db/api.js";
import { type MigrationPart, startDatabase } from "../../../src/db/migrate.js";
import { planSchemas, type SchemaModule } from "../../../src/db/roles.js";
import { TABLE_INDEX_PREFIX } from "../../../src/db/table-indexes.js";
import { contractsOf, partsOf } from "../../../src/features/mod-chain/blocks.js";
import type { ChainRouteOptions } from "../../../src/features/mod-chain/handlers.js";
import { MOD_CHAIN } from "../../../src/features/mod-chain/mod-chain.js";
import { coveredEnd, type PartNeed } from "../../../src/features/mod-chain/parts.js";
import { routesOf } from "../../../src/features/mod-chain/routes.js";
import { tableIndexRequests } from "../../../src/modules/adapters.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { DEFAULT_RANGE_BOUNDS, type RangeBounds, RouteError } from "../../../src/modules/route.js";
import { BACKENDS } from "../../db/backends.js";

/**
 * `mod-chain`'s `getBlocks` over the core tables as their own migrations create them, on PostgreSQL and PGlite, with
 * the module's indexes built from its declaration: a chain S = 100 to 105 written with the core's own statements, read
 * through the route's handler with its input schema and a context whose range bounds each test sets.
 * - the span: `from` to the smallest of `to`, the committed height and `apiRangeHeights`; `to` and `next`;
 * - the byte bound: the answer stops after the block that reaches it, and holds at least one;
 * - each block is `getBlock`'s; `skip=empty` leaves out empty blocks but the answer's last;
 * - the refusals, and the parts' coverage by the configuration history (`coveredEnd`);
 * - the indexes the module declares on `core_unshielded.outputs` and `core_contract_states.states`.
 */

const bytes = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (b: Uint8Array): string => `0x${Buffer.from(b).toString("hex")}`;
const S = 100n;
const blockHash = (height: bigint): Uint8Array => bytes(Number(height));
const START_PARENT = bytes(0xee);
const timeMs = (height: bigint): bigint => 1_764_680_000_000n + height * 6_000n;
const SPEC = 2_001_100;

type Tx = { index: number; hash: Uint8Array; kind: "regular" | "system"; size: number; outcome: "success" | "partial" | "failure"; segments: boolean[] };
/** The chain: each block's transactions. Blocks 102 and 104 have none. */
const CHAIN: readonly (readonly [bigint, readonly Tx[]])[] = [
  [100n, [{ index: 0, hash: bytes(0x50), kind: "system", size: 40, outcome: "success", segments: [] }]],
  [101n, [
    { index: 0, hash: bytes(0xa1), kind: "regular", size: 2201, outcome: "success", segments: [true, true] },
    { index: 1, hash: bytes(0xd2), kind: "regular", size: 86, outcome: "partial", segments: [true, false] },
  ]],
  [102n, []],
  [103n, [{ index: 0, hash: bytes(0xb3), kind: "regular", size: 300, outcome: "success", segments: [true] }]],
  [104n, []],
  [105n, [{ index: 0, hash: bytes(0xc4), kind: "regular", size: 300, outcome: "success", segments: [true] }]],
];

type TestPart = MigrationPart & SchemaModule;
const CORE = [CORE_BLOCK_COMMIT, CORE_BLOCK_PARSED, CORE_LEDGER_STATE, CORE_CONTRACT_STATES, CORE_UNSHIELDED] as ModuleDeclaration[];
const partOf = (module: ModuleDeclaration, tableIndexes?: MigrationPart["tableIndexes"]): TestPart => ({
  id: module.id,
  version: module.version,
  requires: module.id === MOD_CHAIN.id ? ["blocks", "block-parsed"] : [],
  provides: module.provides.map((item) => ({ name: item.name, ...(item.table === undefined ? {} : { table: { schema: item.table.schema, tables: [...item.table.tables] } }) })),
  migrations: module.migrations,
  ...(tableIndexes === undefined ? {} : { tableIndexes }),
});

/** A history row of `core_chain.config`: an entry providing `provides` from `start` to `stop`. */
const HISTORY_SQL = `INSERT INTO core_chain.config (entry_id, start, stop, version, provides) VALUES ($1, $2, $3, '1.0.0', $4::text[])`;

describe.each(BACKENDS)("mod-chain's getBlocks on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  /** A database with the core tables, the module's indexes, the history of `history` and the chain. */
  async function withChain<T>(body: (db: Database) => Promise<T>, history: readonly (readonly [string, bigint, bigint | null, readonly string[]])[] = []): Promise<T> {
    const db = (await backend.database("SELECT 1")).db;
    try {
      const parts = [...CORE.map((module) => partOf(module)), partOf(MOD_CHAIN as ModuleDeclaration, tableIndexRequests(MOD_CHAIN as ModuleDeclaration, CORE))];
      await startDatabase(db, { plan: planSchemas(parts), parts, committedVersions: new Map(), handles: { height: null } });
      await db.transaction(async (tx) => {
        for (const statement of CORE_CHAIN_MIGRATION.sql.split(/;\n/)) if (statement.trim() !== "") await tx.execute(statement);
        await tx.execute("INSERT INTO core_chain.identity (id, genesis_hash, start_height, start_parent_hash) VALUES (1, $1, $2, $3)", [bytes(0x01), S, START_PARENT]);
        for (const [entry, start, stop, provides] of history) await tx.execute(HISTORY_SQL, [entry, start, stop, [...provides]]);
        for (const [height, transactions] of CHAIN) {
          await insertBlockRow(tx, { height, hash: blockHash(height), timestampMs: timeMs(height) });
          if (height === S) await insertRuntimeRow(tx, { height, specVersion: SPEC, ledgerVersion: "9.0.0" });
          if (transactions.length > 0) {
            await insertTransactionRows(
              tx,
              height,
              transactions.map((t, i) => ({ index: t.index, size: t.size, eventIndex: i, phaseIndex: t.kind === "system" ? null : i, hash: t.hash, kind: t.kind, outcome: t.outcome })),
            );
          }
          for (const t of transactions) {
            for (const [segment, success] of t.segments.entries()) {
              await tx.execute("INSERT INTO core_ledger_state.segment_results (height, tx_index, segment, success) VALUES ($1, $2, $3, $4)", [height, t.index, segment, success]);
            }
          }
        }
      });
      return await body(db);
    } finally {
      await db.close();
    }
  }

  const OPTIONS: ChainRouteOptions = { segments: true, firstHeight: S, provided: () => true, addressPrefix: "mn_addr_preprod" };
  const { getBlocks, getBlock } = routesOf(OPTIONS);
  /** `getBlocks`' answer to `input` read at committed height `at` with bounds `range`, as its output schema writes it. */
  const ask = (db: Database, input: Record<string, unknown>, at = 105n, range: RangeBounds = DEFAULT_RANGE_BOUNDS, options = OPTIONS): Promise<any> =>
    db.read(async (read) => {
      const route = options === OPTIONS ? getBlocks : routesOf(options).getBlocks;
      const answer = await route.handle(route.input.parse(input), { read, height: at, hash: hex(blockHash(at)), range });
      return z.encode(route.output, answer);
    });
  const refusal = async (db: Database, input: Record<string, unknown>, at = 105n, options = OPTIONS): Promise<RouteError> => {
    const error = await ask(db, input, at, DEFAULT_RANGE_BOUNDS, options).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(RouteError);
    return error as RouteError;
  };
  const heightsOf = (answer: { blocks: { height: string }[] }) => answer.blocks.map((block) => block.height);
  const written = (block: unknown): number => Buffer.byteLength(JSON.stringify(block), "utf8");

  it("FR-020, FR-022: covers from to to, every height once in order, with the height and hash read and next null at the request's to", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105" });
      expect({ ...answer, blocks: undefined }).toEqual({ height: "105", hash: hex(blockHash(105n)), from: "100", to: "105", next: null, blocks: undefined });
      expect(heightsOf(answer)).toEqual(["100", "101", "102", "103", "104", "105"]);
      // A block without transactions: its header and an empty list.
      expect(answer.blocks[2]).toEqual({
        height: "102",
        hash: hex(blockHash(102n)),
        parentHash: hex(blockHash(101n)),
        blockTime: expect.any(String),
        protocolVersion: SPEC,
        transactions: [],
      });
      // Block S's parent is the identity's.
      expect(answer.blocks[0].parentHash).toBe(hex(START_PARENT));
    });
  });

  it("FR-021, FR-022: ends at the committed height without to, and gives next after it when to is above it", async () => {
    await withChain(async (db) => {
      expect(await ask(db, { from: "103" }, 104n)).toMatchObject({ height: "104", from: "103", to: "104", next: null });
      const above = await ask(db, { from: "103", to: "200" }, 104n);
      expect(above).toMatchObject({ height: "104", to: "104", next: "105" });
      expect(heightsOf(above)).toEqual(["103", "104"]);
      // Nothing above the read's height, even though block 105 is stored.
      expect(heightsOf(await ask(db, { from: "100" }, 101n))).toEqual(["100", "101"]);
    });
  });

  it("FR-002, FR-021: covers at most the context's range.heights heights, next the height after the last", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105" }, 105n, { heights: 2, bytes: DEFAULT_RANGE_BOUNDS.bytes });
      expect(answer).toMatchObject({ from: "100", to: "101", next: "102" });
      expect(heightsOf(answer)).toEqual(["100", "101"]);
      const again = await ask(db, { from: answer.next, to: "105" }, 105n, { heights: 2, bytes: DEFAULT_RANGE_BOUNDS.bytes });
      expect(again).toMatchObject({ from: "102", to: "103", next: "104" });
      expect(await ask(db, { from: "104", to: "105" }, 105n, { heights: 2, bytes: DEFAULT_RANGE_BOUNDS.bytes })).toMatchObject({ to: "105", next: null });
    });
  });

  it("FR-021: stops after the block with which the written bytes reach range.bytes, and holds at least one block", async () => {
    await withChain(async (db) => {
      const whole = await ask(db, { from: "100", to: "105" });
      const [b100, b101] = whole.blocks.map(written) as [number, number];
      const bounded = (limit: number) => ask(db, { from: "100", to: "105" }, 105n, { heights: 1_000, bytes: limit });
      // Reached exactly by the first block: that block alone.
      expect(heightsOf(await bounded(b100))).toEqual(["100"]);
      // One byte more: the second block passes the bound, and the answer stops after it.
      const two = await bounded(b100 + 1);
      expect([heightsOf(two), two.to, two.next]).toEqual([["100", "101"], "101", "102"]);
      expect(two.blocks.map(written).reduce((a: number, b: number) => a + b, 0)).toBe(b100 + b101);
      // A first block larger than the bound by itself: that block alone.
      expect(heightsOf(await bounded(1))).toEqual(["100"]);
      // A bound no answer reaches: the whole span.
      expect(heightsOf(await bounded(b100 * 100))).toHaveLength(6);
    });
  });

  it("FR-023: gives each block in getBlock's shape, and no field for a part not requested", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105" });
      for (const block of answer.blocks) {
        const single = await db.read(async (read) =>
          z.encode(getBlock.output, await getBlock.handle(getBlock.input.parse({ height: block.height }), { read, height: 105n, hash: hex(blockHash(105n)), range: DEFAULT_RANGE_BOUNDS })),
        );
        expect(block).toEqual(single.block);
      }
    });
  });

  it("FR-020a: with skip=empty leaves out blocks with nothing in them, keeps the answer's last block, and counts only the blocks given", async () => {
    await withChain(async (db) => {
      const skipped = await ask(db, { from: "100", to: "105", skip: "empty" });
      expect([heightsOf(skipped), skipped.to, skipped.next]).toEqual([["100", "101", "103", "105"], "105", null]);
      // The last block of the span is given though it is empty.
      const last = await ask(db, { from: "101", to: "104", skip: "empty" });
      expect([heightsOf(last), last.to, last.next]).toEqual([["101", "103", "104"], "104", null]);
      expect(heightsOf(await ask(db, { from: "102", to: "102", skip: "empty" }))).toEqual(["102"]);
      // Cut by range.heights at an empty block: it is the answer's last, so it is given, and next follows it.
      const cut = await ask(db, { from: "101", to: "105", skip: "empty" }, 105n, { heights: 4, bytes: DEFAULT_RANGE_BOUNDS.bytes });
      expect([heightsOf(cut), cut.next]).toEqual([["101", "103", "104"], "105"]);
      // The byte bound counts the blocks given only: the empty 102 does not count towards it.
      const whole = await ask(db, { from: "101", to: "105" });
      const [b101, , b103] = whole.blocks.map(written) as [number, number, number];
      const bounded = await ask(db, { from: "101", to: "105", skip: "empty" }, 105n, { heights: 1_000, bytes: b101 + b103 });
      expect([heightsOf(bounded), bounded.next]).toEqual([["101", "103"], "104"]);
      // Without skip, every height.
      expect(heightsOf(await ask(db, { from: "101", to: "105" }))).toEqual(["101", "102", "103", "104", "105"]);
    });
  });

  it("FR-024: refuses from above the committed height (height-ahead), below mod-chain's first height (before-start), and a malformed request (invalid-request)", async () => {
    await withChain(async (db) => {
      expect(await refusal(db, { from: "106" })).toMatchObject({ kind: "out-of-range", code: "height-ahead" });
      expect(await refusal(db, { from: "102" }, 105n, { ...OPTIONS, firstHeight: 103n })).toMatchObject({ kind: "out-of-range", code: "before-start" });
      for (const input of [
        { from: "104", to: "103" },
        { from: "100", include: "zswap,bogus" },
        { from: "100", include: "" },
        { from: "100", include: "zswap,zswap" },
        { from: "100", contract: hex(bytes(0x3f)) },
        { from: "100", include: "contracts", contract: `${hex(bytes(0x3f))},0x12` },
        { from: "100", include: "contracts", contract: Array.from({ length: 101 }, (_, i) => hex(bytes(i))).join(",") },
      ]) {
        expect(await refusal(db, input), JSON.stringify(input).slice(0, 80)).toMatchObject({ kind: "invalid-argument", code: "invalid-request" });
      }
      for (const input of [{}, { from: "-1" }, { from: "abc" }, { from: "100", to: "1.5" }, { from: "100", skip: "all" }, { from: "100", other: "1" }]) {
        expect(getBlocks.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
      }
    });
  });

  it("FR-025: refuses part-unavailable for contracts and for mints, naming the part, before anything is read", async () => {
    const read = new Proxy({}, { get: () => { throw new Error("the refusal read"); } }) as ReadHandle;
    const context = { read, height: 105n, hash: hex(blockHash(105n)), range: DEFAULT_RANGE_BOUNDS };
    for (const include of ["contracts", "mints", "zswap,mints"]) {
      const error = await getBlocks.handle(getBlocks.input.parse({ from: "100", include }), context).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(RouteError);
      expect(error).toMatchObject({ kind: "failed-precondition", code: "part-unavailable" });
    }
    const mints = (await getBlocks.handle(getBlocks.input.parse({ from: "100", include: "mints" }), context).catch((thrown: unknown) => thrown)) as RouteError;
    expect(mints.message).toBe("the part mints needs the core module core-token-mints, which this instance does not run");
    // With contracts asked, a contract filter is taken, and the part is refused.
    const filtered = await getBlocks.handle(getBlocks.input.parse({ from: "100", include: "contracts", contract: hex(bytes(0x3f)) }), context).catch((thrown: unknown) => thrown);
    expect(filtered).toMatchObject({ code: "part-unavailable" });
  });

  describe("FR-025, FR-025a: a part's coverage by the configuration history", () => {
    const NEED: PartNeed = { part: "mints", item: "token-mints", module: "core-token-mints" };
    const HISTORY = [
      ["core-token-mints", 102n, 103n, ["token-mints"]],
      ["core-token-mints", 105n, null, ["token-mints"]],
      ["core-other", 100n, 103n, ["other-item"]],
    ] as const;
    const covered = (db: Database, from: bigint, end: bigint, needs: readonly PartNeed[] = [NEED], provided = (_item: string) => true, committed = 105n) =>
      db.read((read) => coveredEnd(read, needs, provided, from, end, committed)).then(
        (value) => value,
        (thrown: unknown) => thrown as RouteError,
      );

    it("cuts the span before the first height a part's module was not active at, as the byte bound cuts it", async () => {
      await withChain(async (db) => {
        expect(await covered(db, 102n, 105n)).toBe(103n);
        expect(await covered(db, 102n, 102n)).toBe(102n);
        expect(await covered(db, 105n, 105n)).toBe(105n);
      }, HISTORY);
    });

    it("refuses not-recorded a from the module was not active at, naming the heights it covers up to the committed height", async () => {
      await withChain(async (db) => {
        for (const from of [100n, 104n]) {
          const error = await covered(db, from, 105n);
          expect(error).toMatchObject({ kind: "out-of-range", code: "not-recorded" });
          expect((error as RouteError).message).toBe("from: the part mints needs core-token-mints, active at heights 102–103, 105–105");
        }
      }, HISTORY);
    });

    it("refuses part-unavailable a part whose item no part of the process provides, or no revision provides at the committed height", async () => {
      await withChain(async (db) => {
        const notRun = await covered(db, 102n, 105n, [NEED], () => false);
        expect(notRun).toMatchObject({ kind: "failed-precondition", code: "part-unavailable" });
        expect((notRun as RouteError).message).toBe("the part mints needs the core module core-token-mints, which this instance does not run");
        const stopped = await covered(db, 100n, 103n, [{ part: "zswap", item: "other-item", module: "core-other" }]);
        expect(stopped).toMatchObject({ code: "part-unavailable" });
        expect((stopped as RouteError).message).toBe("the part zswap needs the core module core-other, which is not active at the committed height");
      }, HISTORY);
    });

    it("joins revisions that touch, and takes the smallest end over every part", async () => {
      await withChain(async (db) => {
        expect(await covered(db, 100n, 105n, [{ part: "zswap", item: "joined", module: "core-joined" }])).toBe(105n);
        const both = [{ part: "zswap", item: "joined", module: "core-joined" }, { part: "unshielded", item: "short", module: "core-short" }] as const;
        expect(await covered(db, 100n, 105n, both)).toBe(101n);
      }, [
        ["core-joined", 100n, 101n, ["joined"]],
        ["core-joined", 102n, null, ["joined"]],
        ["core-short", 100n, 101n, ["short"]],
        ["core-short", 103n, null, ["short"]],
      ]);
    });
  });

  it("FR-010: builds the module's indexes on core_unshielded.outputs and core_contract_states.states where their modules run", async () => {
    await withChain(async (db) => {
      const indexes = await db.read((read) =>
        read.query(
          `SELECT n.nspname AS "schema", t.relname AS "table", pg_get_indexdef(c.oid) AS definition FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE starts_with(c.relname, $1) ORDER BY n.nspname, pg_get_indexdef(c.oid)`,
          [TABLE_INDEX_PREFIX],
        ),
      );
      const shown = indexes.map((row) => `${row.schema}.${row.table} ${(row.definition as string).replace(/^.* USING btree /, "")}`);
      expect(shown).toEqual([
        "core_block_parsed.transactions (tx_hash)",
        "core_contract_states.states (height, contract_address)",
        "core_unshielded.outputs (height, tx_index, seq)",
        "core_unshielded.outputs (spent_height, spent_tx_index) WHERE (spent_height IS NOT NULL)",
      ]);
    });
    // Without the modules that provide them, mod-chain asks for its index on transactions only.
    expect(tableIndexRequests(MOD_CHAIN as ModuleDeclaration, [CORE_BLOCK_COMMIT, CORE_BLOCK_PARSED] as ModuleDeclaration[])).toHaveLength(1);
  });
});

describe("getBlocks' lists", () => {
  it("FR-020: include names each part once, from contracts, zswap, unshielded, zswap-root and mints", () => {
    expect(partsOf(undefined)).toEqual([]);
    expect(partsOf("zswap-root,zswap,unshielded,contracts,mints")).toEqual(["zswap-root", "zswap", "unshielded", "contracts", "mints"]);
    for (const include of ["", "zswap,", "ZSWAP", "zswap,zswap", "logs"]) expect(() => partsOf(include), include).toThrow(RouteError);
  });

  it("FR-020: contract names 1 to 100 addresses, each 0x and 64 lowercase hex digits", () => {
    const address = (i: number) => hex(bytes(i));
    expect(contractsOf(undefined)).toBeUndefined();
    expect(contractsOf(address(1))).toEqual([address(1)]);
    expect(contractsOf(Array.from({ length: 100 }, (_, i) => address(i)).join(","))).toHaveLength(100);
    for (const contract of ["", `${address(1)},`, address(1).toUpperCase(), address(1).slice(2), Array.from({ length: 101 }, (_, i) => address(i)).join(",")]) {
      expect(() => contractsOf(contract), contract.slice(0, 20)).toThrow(RouteError);
    }
  });
});
