import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_BLOCK_COMMIT } from "../../../src/backbone/core-block-commit/core-block-commit.js";
import { insertBlockRow, insertRuntimeRow } from "../../../src/backbone/core-block-commit/sql.js";
import { CORE_BLOCK_PARSED } from "../../../src/backbone/core-block-parsed/core-block-parsed.js";
import { insertTransactionRows } from "../../../src/backbone/core-block-parsed/sql.js";
import { CORE_CHAIN_MIGRATION } from "../../../src/backbone/core-chain/sql.js";
import { CORE_CHAIN_EVENTS } from "../../../src/backbone/core-chain-events/core-chain-events.js";
import { CORE_CONTRACT_STATES } from "../../../src/backbone/core-contract-states/core-contract-states.js";
import { CORE_CONTRACT_TX_STATES } from "../../../src/backbone/core-contract-tx-states/core-contract-tx-states.js";
import { CORE_LEDGER_STATE } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CORE_TX_IDENTIFIERS, TX_IDENTIFIERS_ITEM } from "../../../src/backbone/core-tx-identifiers/core-tx-identifiers.js";
import { insertIdentifierRows } from "../../../src/backbone/core-tx-identifiers/sql.js";
import { CORE_UNSHIELDED } from "../../../src/backbone/core-unshielded/core-unshielded.js";
import type { Database, ReadHandle } from "../../../src/db/api.js";
import { type MigrationPart, startDatabase } from "../../../src/db/migrate.js";
import { planSchemas, type SchemaModule } from "../../../src/db/roles.js";
import { TABLE_INDEX_PREFIX, tableIndexName } from "../../../src/db/table-indexes.js";
import { contractsOf, partsOf, writtenLength } from "../../../src/features/mod-chain/blocks.js";
import type { ChainRouteOptions } from "../../../src/features/mod-chain/handlers.js";
import { MOD_CHAIN } from "../../../src/features/mod-chain/mod-chain.js";
import { activeHeights, coveredEnd, type PartNeed } from "../../../src/features/mod-chain/parts.js";
import { routesOf } from "../../../src/features/mod-chain/routes.js";
import {
  CONTRACT_ACTIONS_IN_SQL,
  CONTRACT_ACTIONS_OF_SQL,
  CONTRACT_STATES_IN_SQL,
  CONTRACT_STATES_OF_SQL,
  CONTRACT_TX_STATES_IN_SQL,
  CONTRACT_TX_STATES_OF_SQL,
  UNSHIELDED_IN_SQL,
  ZSWAP_TREE_IN_SQL,
} from "../../../src/features/mod-chain/sql.js";
import { encodeUnshieldedAddress } from "../../../src/helpers/bech32m.js";
import { tableIndexRequests } from "../../../src/modules/adapters.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { AfterRead, DEFAULT_RANGE_BOUNDS, type RangeBounds, RouteError } from "../../../src/modules/route.js";
import { BACKENDS } from "../../db/backends.js";
import { outputOf } from "../../modules/route-output.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import { holdsEverySession } from "../../db/read-sessions.js";

/**
 * `mod-chain`'s `getBlocks` over the core tables as their own migrations create them, on PostgreSQL and PGlite, with
 * the module's indexes built from its declaration: a chain S = 100 to 105 written with the core's own statements, read
 * through the route's handler with its input schema and a context whose range bounds each test sets.
 * - the span: `from` to the smallest of `to`, the committed height and `apiRangeHeights`; `to` and `next`;
 * - the byte bound: the answer stops after the block that reaches it, and holds at least one; every answer is as long
 *   as `writtenLength` counts it, and its bytes at each bound are those worked out from the unbounded answer's text;
 * - each block is `getBlock`'s; `skip=empty` leaves out empty blocks but the answer's last;
 * - the refusals, and the parts' coverage by the configuration history (`coveredEnd`);
 * - the indexes the module declares on `core_unshielded.outputs`, `core_contract_states.states` and
 *   `core_contract_tx_states.states`;
 * - the part `contracts`' actions where the tapes of `./blocks-contracts.test.ts` have none (a maintenance update, a
 *   stored hash that is not the event's), and the heights at which the states after each transaction are given.
 */

const bytes = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (b: Uint8Array): string => `0x${Buffer.from(b).toString("hex")}`;
const S = 100n;
const blockHash = (height: bigint): Uint8Array => bytes(Number(height));
const START_PARENT = bytes(0xee);
const timeMs = (height: bigint): bigint => 1_764_680_000_000n + height * 6_000n;
const SPEC = 2_001_100;

const id = (byte: number): Uint8Array => new Uint8Array(40).fill(byte);
type Tx = { index: number; hash: Uint8Array; kind: "regular" | "system"; size: number; outcome: "success" | "partial" | "failure"; segments: boolean[]; ids: Uint8Array[] };
/** The chain: each block's transactions. Blocks 102 and 104 have none. */
const CHAIN: readonly (readonly [bigint, readonly Tx[]])[] = [
  [100n, [{ index: 0, hash: bytes(0x50), kind: "system", size: 40, outcome: "success", segments: [], ids: [] }]],
  [101n, [
    { index: 0, hash: bytes(0xa1), kind: "regular", size: 2201, outcome: "success", segments: [true, true], ids: [id(0x1a)] },
    { index: 1, hash: bytes(0xd2), kind: "regular", size: 86, outcome: "partial", segments: [true, false], ids: [id(0x2a), id(0x2b)] },
  ]],
  [102n, []],
  [103n, [{ index: 0, hash: bytes(0xb3), kind: "regular", size: 300, outcome: "success", segments: [true], ids: [id(0x3a)] }]],
  [104n, []],
  [105n, [{ index: 0, hash: bytes(0xc4), kind: "regular", size: 300, outcome: "success", segments: [true], ids: [id(0x5a)] }]],
];
/** The first height `core-tx-identifiers` ran at: 101, above S. */
const IDENTIFIERS_FROM = 101n;

type TestPart = MigrationPart & SchemaModule;
const CORE = [CORE_BLOCK_COMMIT, CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED, CORE_LEDGER_STATE, CORE_CONTRACT_STATES, CORE_CONTRACT_TX_STATES, CORE_UNSHIELDED, CORE_TX_IDENTIFIERS] as ModuleDeclaration[];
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
type History = readonly (readonly [string, bigint, bigint | null, readonly string[]])[];
/** The core modules every part reads, from S on, as their entries record them. */
const BASE_HISTORY: History = [
  ["core-ledger-state", S, null, ["ledger-state", "ledger-events", "segment-results"]],
  ["core-unshielded", S, null, ["unshielded-outputs"]],
  ["core-contract-states", S, null, ["contract-states"]],
  ["core-tx-identifiers", IDENTIFIERS_FROM, null, ["tx-identifiers"]],
];

const CONTRACT = bytes(0x3f);
/** Zswap inputs: height, transaction, event, logical and physical segment, nullifier, owning contract. */
const INPUTS = [
  [101n, 0, 0, 0, 0, bytes(0x91), null],
  [101n, 1, 3, 1, 1, bytes(0x92), CONTRACT],
  [103n, 0, 0, 0, 0, bytes(0x93), null],
] as const;
/** Zswap outputs: height, transaction, event, logical and physical segment, commitment, tree index, owning contract. */
const OUTPUTS = [
  [101n, 0, 1, 0, 0, bytes(0x81), 61_234n, null],
  [101n, 0, 2, 1, 1, bytes(0x82), 61_235n, CONTRACT],
  [105n, 0, 0, 0, 0, bytes(0x83), 61_236n, null],
] as const;
/** A stored root whose last byte is not zero, in the ledger's form: the length byte 0x73, then the 32 bytes. */
const storedRoot = (root: Uint8Array): Uint8Array => Uint8Array.of(0x73, ...root);
/**
 * The zswap tree where it changed: height, first free index, the root as `core-ledger-state` stores it, the root as the
 * route gives it. Block 104 changes it with no transaction. The stored form cuts a root's last zero bytes: block 104 has
 * Preprod's root at 2,449,470, stored in 32 bytes, and block 105 the zero root, stored in one.
 */
const TREE = [
  [100n, 61_234n, storedRoot(bytes(0x60)), hex(bytes(0x60))],
  [101n, 61_236n, storedRoot(bytes(0x61)), hex(bytes(0x61))],
  [104n, 61_236n, Buffer.from("6f7190d05dc31bb1f3e63262ed19b0f0116c1ab214a4a335d91d4caf57c1b560", "hex"), "0x7190d05dc31bb1f3e63262ed19b0f0116c1ab214a4a335d91d4caf57c1b56000"],
  [105n, 61_237n, Uint8Array.of(0), hex(bytes(0))],
] as const;
/**
 * Unshielded outputs: intent hash, output number, owner, value, created at (height, transaction, seq), spent at
 * (height, transaction) or not. One created and spent in block 101; one created at 103 and spent at 105.
 */
const UNSHIELDED = [
  [bytes(0x11), 0, bytes(0x0a), 1_000_000n, [100n, 0, 0], [101n, 1]],
  [bytes(0x12), 1, bytes(0x0b), 400_000n, [101n, 0, 0], null],
  [bytes(0x10), 2, bytes(0x0a), (1n << 100n) + 7n, [101n, 0, 1], [101n, 0]],
  [bytes(0x13), 0, bytes(0x0c), 5n, [103n, 0, 0], [105n, 0]],
] as const;
const NIGHT = new Uint8Array(32);

/** A node of a plan as `EXPLAIN (FORMAT JSON)` writes it: its type, and the relation and index it reads, if any. */
interface PlanNode {
  readonly type: string;
  readonly relation: string | undefined;
  readonly index: string | undefined;
}

/** Every node of the plan `EXPLAIN (FORMAT JSON)` gave as `row`, the root first. */
function planNodes(row: Record<string, unknown> | undefined): PlanNode[] {
  const value = row?.["QUERY PLAN"];
  const json = (typeof value === "string" ? JSON.parse(value) : value) as { Plan: Record<string, unknown> }[];
  const nodes: PlanNode[] = [];
  const walk = (node: Record<string, unknown>) => {
    nodes.push({ type: node["Node Type"] as string, relation: node["Relation Name"] as string | undefined, index: node["Index Name"] as string | undefined });
    for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
  };
  walk((json[0] as { Plan: Record<string, unknown> }).Plan);
  return nodes;
}

/** The plan's sequential scans of `relation`. */
const seqScans = (nodes: readonly PlanNode[], relation: string): PlanNode[] => nodes.filter((node) => node.type === "Seq Scan" && node.relation === relation);
/** The indexes the plan reads. */
const indexesOf = (nodes: readonly PlanNode[]): string[] => nodes.flatMap((node) => (node.index === undefined ? [] : [node.index]));
/** The UTF-8 length of `value` in JSON. */
const written = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
/** Contract states without a reader: one byte for every state. */
const rebuildState = async (): Promise<Uint8Array> => Uint8Array.of(0xab);

describe.each(BACKENDS)("mod-chain's getBlocks on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  /** A database with the core tables, the module's indexes, the history of `history` and the chain. */
  async function withChain<T>(body: (db: Database) => Promise<T>, history: History = BASE_HISTORY): Promise<T> {
    const db = (await backend.database("SELECT 1", async (read) => ((await read.query("SELECT to_regclass('core_block_commit.blocks') IS NOT NULL AS present"))[0]?.present === true ? 105n : null))).db;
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
          if (height >= IDENTIFIERS_FROM) {
            const rows = transactions.flatMap((t) => t.ids.map((identifier, seq) => ({ txIndex: t.index, seq, identifier })));
            if (rows.length > 0) await insertIdentifierRows(tx, height, rows);
          }
          for (const t of transactions) {
            for (const [segment, success] of t.segments.entries()) {
              await tx.execute("INSERT INTO core_ledger_state.segment_results (height, tx_index, segment, success) VALUES ($1, $2, $3, $4)", [height, t.index, segment, success]);
            }
          }
        }
        for (const [height, txIndex, eventIndex, logical, physical, nullifier, contract] of INPUTS) {
          await tx.execute(
            "INSERT INTO core_ledger_state.zswap_inputs (height, tx_index, event_index, logical_segment, physical_segment, nullifier, contract_address) VALUES ($1, $2, $3, $4, $5, $6, $7)",
            [height, txIndex, eventIndex, logical, physical, nullifier, contract],
          );
        }
        for (const [height, txIndex, eventIndex, logical, physical, commitment, treeIndex, contract] of OUTPUTS) {
          await tx.execute(
            "INSERT INTO core_ledger_state.zswap_outputs (height, tx_index, event_index, logical_segment, physical_segment, commitment, tree_index, contract_address, evidence) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'none')",
            [height, txIndex, eventIndex, logical, physical, commitment, treeIndex, contract],
          );
        }
        for (const [height, firstFree, root] of TREE) {
          await tx.execute("INSERT INTO core_ledger_state.zswap_tree (height, first_free, root) VALUES ($1, $2, $3)", [height, firstFree, root]);
        }
        for (const [intentHash, outputNo, owner, value, [height, txIndex, seq], spent] of UNSHIELDED) {
          await tx.execute(
            `INSERT INTO core_unshielded.outputs (intent_hash, output_no, owner, token_type, value, height, tx_index, seq, spent_height, spent_tx_index)
              VALUES ($1, $2, $3, $4, $5::numeric, $6, $7, $8, $9, $10)`,
            [intentHash, outputNo, owner, NIGHT, value.toString(), height, txIndex, seq, spent?.[0] ?? null, spent?.[1] ?? null],
          );
        }
      });
      return await body(db);
    } finally {
      await db.close();
    }
  }

  const OPTIONS: ChainRouteOptions = { segments: true, firstHeight: S, provided: () => true, addressPrefix: "mn_addr_preprod", rebuildState };
  const { getBlocks, getBlock } = routesOf(OPTIONS);
  /** `getBlocks`' answer to `input` read at committed height `at` with bounds `range`, as its output schema writes it. */
  const ask = (db: Database, input: Record<string, unknown>, at = 105n, range: RangeBounds = DEFAULT_RANGE_BOUNDS, options = OPTIONS): Promise<any> =>
    db
      .read((read) => (options === OPTIONS ? getBlocks : routesOf(options).getBlocks).handle(getBlocks.input.parse(input), { read, height: at, hash: hex(blockHash(at)), range, queueWrite: () => { throw new Error("the route wrote"); } }))
      .then((returned) => outputOf(returned))
      .then((answer) => {
        const encoded = z.encode(getBlocks.output, answer);
        // The length the byte bound counts is the written one, for every answer of these tests.
        expect(writtenLength(answer)).toBe(written(encoded));
        return encoded;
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
  /** The nodes of `sql`'s plan with `params`. */
  const planOf = async (db: Database, sql: string, params: unknown[]): Promise<PlanNode[]> =>
    planNodes((await db.read((read) => read.query(`EXPLAIN (FORMAT JSON) ${sql}`, params)))[0]);

  it("FR-020, FR-022: covers from to to, every height once in order, with next null at the request's to and without the read's height and hash", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105" });
      expect({ ...answer, blocks: undefined }).toEqual({ from: "100", to: "105", next: null, blocks: undefined });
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
      expect(await ask(db, { from: "103" }, 104n)).toMatchObject({ from: "103", to: "104", next: null });
      const above = await ask(db, { from: "103", to: "200" }, 104n);
      expect(above).toMatchObject({ to: "104", next: "105" });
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

  it("covers 10 heights at most without to, whose next leads to the rest, and up to range.heights with it", async () => {
    await withChain(async (db) => {
      await db.transaction(async (tx) => {
        for (let height = 106n; height <= 125n; height++) await insertBlockRow(tx, { height, hash: blockHash(height), timestampMs: timeMs(height) });
      });
      const spans: [string, string, string | null, number][] = [];
      let from: string | null = "100";
      while (from !== null) {
        const answer = await ask(db, { from }, 125n);
        spans.push([answer.from, answer.to, answer.next, answer.blocks.length]);
        from = answer.next;
      }
      expect(spans).toEqual([["100", "109", "110", 10], ["110", "119", "120", 10], ["120", "125", null, 6]]);
      // With to, above the committed height too, the operator's bound alone holds; a bound below 10 holds without to.
      expect(await ask(db, { from: "100", to: "1099" }, 125n)).toMatchObject({ to: "125", next: "126" });
      expect(await ask(db, { from: "100" }, 125n, { heights: 2, bytes: DEFAULT_RANGE_BOUNDS.bytes })).toMatchObject({ to: "101", next: "102" });
    });
  });

  it("FR-021, SC-003: stops after the block with which the whole answer's written bytes reach range.bytes, and holds at least one block", async () => {
    await withChain(async (db) => {
      const bounded = (limit: number) => ask(db, { from: "100", to: "105" }, 105n, { heights: 1_000, bytes: limit });
      // The answer that ends at 101 (to 101, next 102), and its length as written: envelope, blocks and the comma.
      const two = await ask(db, { from: "100", to: "105" }, 105n, { heights: 2, bytes: DEFAULT_RANGE_BOUNDS.bytes });
      const [b100, b101] = two.blocks.map(written) as [number, number];
      const length = written(two);
      expect(length).toBe(written({ ...two, blocks: [] }) + b100 + 1 + b101);
      // The bound counts exactly that length: reached at 101, the answer is the same one, byte for byte.
      expect(await bounded(length)).toEqual(two);
      expect(await bounded(length - 1)).toEqual(two);
      // The answer that ends at 100 is the same envelope (to and next have as many digits) without block 101 and its comma.
      const one = await bounded(length - b101 - 1);
      expect([heightsOf(one), one.to, one.next, written(one)]).toEqual([["100"], "100", "101", length - b101 - 1]);
      expect(heightsOf(await bounded(length + 1))).toEqual(["100", "101", "102"]);
      // A first block larger than the bound by itself: that block alone.
      expect(heightsOf(await bounded(1))).toEqual(["100"]);
      // Over many bounds: an answer passes the bound by at most its last block, and stops at the first block that reaches it.
      const whole = await ask(db, { from: "100", to: "105" });
      for (let limit = 1; limit <= written(whole) + 1; limit += 37) {
        const answer = await bounded(limit);
        const last = written(answer.blocks.at(-1));
        const withoutLast = written(answer) - last - (answer.blocks.length > 1 ? 1 : 0);
        if (answer.blocks.length > 1) expect(withoutLast, String(limit)).toBeLessThan(limit);
        if (answer.next !== null) expect(written(answer), String(limit)).toBeGreaterThanOrEqual(limit);
      }
      // A bound no answer reaches: the whole span.
      expect(heightsOf(await bounded(written(whole) + 1))).toHaveLength(6);
    });
  });

  /**
   * The answer the bound `limit` leaves of `whole`, the answer without one, worked out from the text of each answer on
   * the way: it ends with the block it reaches `limit` at, and at a state it has reached it before, the first block is
   * given with the state refused and a later block is not given.
   */
  const boundedBy = (whole: any, limit: number): any => {
    const ending = (blocks: any[]) => {
      const to = blocks.at(-1).height;
      return { from: whole.from, to, next: to === whole.to ? whole.next : String(BigInt(to) + 1n), blocks };
    };
    const given: any[] = [];
    for (const block of whole.blocks) {
      const states: any[] = [];
      const withStates = () => (block.contracts === undefined ? block : { ...block, contracts: { ...block.contracts, states: [...states] } });
      for (const state of block.contracts?.states ?? []) {
        const full = written(ending([...given, withStates()])) >= limit;
        if (full && given.length > 0) return ending(given);
        states.push(full ? { ...state, state: null, refused: "answer-full" } : state);
      }
      given.push(withStates());
      if (written(ending(given)) >= limit) break;
    }
    return ending(given);
  };

  /** Every length at which the bound changes the answer `whole`: up to each block, and up to each state of a block. */
  const lengthsOf = (whole: any): number[] => {
    const out = new Set<number>();
    for (const [i, block] of whole.blocks.entries()) {
      const before = whole.blocks.slice(0, i);
      const next = block.height === whole.to ? whole.next : String(BigInt(block.height) + 1n);
      for (let states = 0; states <= (block.contracts?.states.length ?? 0); states++) {
        const cut = block.contracts === undefined ? block : { ...block, contracts: { ...block.contracts, states: block.contracts.states.slice(0, states) } };
        out.add(written({ from: whole.from, to: block.height, next, blocks: [...before, cut] }));
      }
    }
    return [...out];
  };

  it("FR-021, FR-032, SC-003: with every part, skip=empty and a contract filter, an answer has the same bytes as the one worked out from the text, at the bounds around each block and each state", async () => {
    await withChain(
      async (db) => {
        // Two contracts: each block from 100 to 105 but 102 has a state of CONTRACT, 101 and 103 one of `other` too.
        const other = bytes(0x4e);
        await db.transaction(async (tx) => {
          for (const [height, contract] of [[100n, CONTRACT], [101n, CONTRACT], [101n, other], [103n, CONTRACT], [103n, other], [104n, CONTRACT], [105n, CONTRACT]] as const) {
            await tx.execute("INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key) VALUES ($1, $2, $3, $3)", [contract, height, bytes(Number(height))]);
          }
          // From 103 the states after each transaction are recorded: two of CONTRACT there.
          for (const [contract, txIndex] of [[CONTRACT, 0], [CONTRACT, 1], [other, 0]] as const) {
            await tx.execute("INSERT INTO core_contract_tx_states.states (contract_address, height, tx_index, state_key) VALUES ($1, 103, $2, $3)", [contract, txIndex, bytes(txIndex)]);
          }
          const action = "INSERT INTO core_chain_events.contract_actions (height, event_index, phase_index, tx_hash, kind, contract_address) VALUES ($1, $2, $3, $4, $5, $6)";
          await tx.execute(action, [101n, 2, 1, bytes(0xd2), "maintain", CONTRACT]);
          await tx.execute(action, [101n, 5, 0, bytes(0xa1), "call", other]);
        });
        const options: ChainRouteOptions = { ...OPTIONS, rebuildState: async (ref) => new Uint8Array(Number(ref.height)).fill(0xab) };
        const all = "contracts,zswap,unshielded,zswap-root";
        const inputs: Record<string, string>[] = [
          {},
          { skip: "empty" },
          { include: "zswap" },
          { include: "unshielded" },
          { include: "zswap-root" },
          { include: "contracts" },
          { include: "contracts", contract: hex(CONTRACT) },
          { include: "contracts", contract: hex(other), skip: "empty" },
          { include: all },
          { include: all, contract: `${hex(other)},${hex(CONTRACT)}`, skip: "empty" },
        ];
        for (const input of inputs) {
          const asked = { from: "100", to: "105", ...input };
          const bounded = (limit: number) => ask(db, asked, 105n, { heights: 1_000, bytes: limit }, options);
          const whole = await bounded(DEFAULT_RANGE_BOUNDS.bytes);
          const seen = new Set<string>();
          for (const limit of [1, ...lengthsOf(whole).flatMap((length) => [length - 1, length, length + 1])]) {
            const answer = await bounded(limit);
            expect(JSON.stringify(answer), `${JSON.stringify(input)} at ${limit}`).toBe(JSON.stringify(boundedBy(whole, limit)));
            seen.add(heightsOf(answer).join());
          }
          // The bounds cut the answer after each of its blocks, from the first alone to all of them.
          expect(seen.size, JSON.stringify(input)).toBe(whole.blocks.length);
        }
      },
      [...BASE_HISTORY, ["core-contract-tx-states", 103n, null, ["contract-tx-states"]]],
    );
  }, 60_000);

  it("FR-023: gives each block in getBlock's shape, and no field for a part not requested", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105" });
      for (const block of answer.blocks) {
        const single = await db.read(async (read) =>
          z.encode(getBlock.output, await outputOf(await getBlock.handle(getBlock.input.parse({ height: block.height }), { read, height: 105n, hash: hex(blockHash(105n)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } }))),
        );
        expect(block).toEqual(single.block);
      }
    });
  });

  it("gives each transaction's identifiers, null below core-tx-identifiers' first height and where no part provides tx-identifiers", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105" });
      const identifiersOf = (blocks: { transactions: { identifiers: unknown }[] }[]) => blocks.map((block) => block.transactions.map((t) => t.identifiers));
      expect(identifiersOf(answer.blocks)).toEqual(
        CHAIN.map(([height, transactions]) => transactions.map((t) => (height >= IDENTIFIERS_FROM ? t.ids.map(hex) : null))),
      );
      const without = await ask(db, { from: "100", to: "105" }, 105n, DEFAULT_RANGE_BOUNDS, { ...OPTIONS, provided: (item) => item !== TX_IDENTIFIERS_ITEM });
      expect(identifiersOf(without.blocks)).toEqual(CHAIN.map(([, transactions]) => transactions.map(() => null)));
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
      // The byte bound counts the blocks given only: the answer that ends at 103 holds 101 and 103, and its written
      // length, without the empty 102, is the bound that stops it there.
      const ending = await ask(db, { from: "101", to: "105", skip: "empty" }, 105n, { heights: 3, bytes: DEFAULT_RANGE_BOUNDS.bytes });
      expect([heightsOf(ending), ending.next]).toEqual([["101", "103"], "104"]);
      const bounded = await ask(db, { from: "101", to: "105", skip: "empty" }, 105n, { heights: 1_000, bytes: written(ending) });
      expect(bounded).toEqual(ending);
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

  it("FR-025: refuses part-unavailable for mints, naming the part, before anything is read", async () => {
    const read = new Proxy({}, { get: () => { throw new Error("the refusal read"); } }) as ReadHandle;
    const context = { read, height: 105n, hash: hex(blockHash(105n)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } };
    for (const include of ["mints", "zswap,mints", "contracts,mints"]) {
      const error = await getBlocks.handle(getBlocks.input.parse({ from: "100", include }), context).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(RouteError);
      expect(error).toMatchObject({ kind: "failed-precondition", code: "part-unavailable" });
    }
    const mints = (await getBlocks.handle(getBlocks.input.parse({ from: "100", include: "mints" }), context).catch((thrown: unknown) => thrown)) as RouteError;
    expect(mints.message).toBe("the part mints needs the core module core-token-mints, which this instance does not run");
    // With contracts asked, a contract filter is taken, and mints is refused.
    const filtered = await getBlocks.handle(getBlocks.input.parse({ from: "100", include: "contracts,mints", contract: hex(bytes(0x3f)) }), context).catch((thrown: unknown) => thrown);
    expect(filtered).toMatchObject({ code: "part-unavailable" });
  });

  const owner = (byte: Uint8Array) => encodeUnshieldedAddress("mn_addr_preprod", byte);

  it("FR-034, FR-038: zswap lists each block's inputs and outputs by transaction then event, with both segments, the tree index and the owning contract or null", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105", include: "zswap" });
      expect(answer.blocks[1].zswap).toEqual({
        inputs: [
          { txIndex: 0, eventIndex: 0, logicalSegment: 0, physicalSegment: 0, nullifier: hex(bytes(0x91)), contract: null },
          { txIndex: 1, eventIndex: 3, logicalSegment: 1, physicalSegment: 1, nullifier: hex(bytes(0x92)), contract: hex(CONTRACT) },
        ],
        outputs: [
          { txIndex: 0, eventIndex: 1, logicalSegment: 0, physicalSegment: 0, commitment: hex(bytes(0x81)), treeIndex: "61234", contract: null },
          { txIndex: 0, eventIndex: 2, logicalSegment: 1, physicalSegment: 1, commitment: hex(bytes(0x82)), treeIndex: "61235", contract: hex(CONTRACT) },
        ],
      });
      expect(answer.blocks.map((block: any) => [block.zswap.inputs.length, block.zswap.outputs.length])).toEqual([[0, 0], [2, 2], [0, 0], [1, 0], [0, 0], [0, 1]]);
      // Only the parts asked: no unshielded, no zswapRoot.
      expect(Object.keys(answer.blocks[1])).not.toContain("unshielded");
      expect(Object.keys(answer.blocks[1])).not.toContain("zswapRoot");
    });
  });

  it("FR-036: zswapRoot is the root, as 32 bytes, and first free index of the tree's last row at or below each block", async () => {
    await withChain(async (db) => {
      const roots = (await ask(db, { from: "100", to: "105", include: "zswap-root" })).blocks.map((block: any) => block.zswapRoot);
      const [at100, at101, at104, at105] = TREE.map(([, firstFree, , root]) => ({ root, firstFree: String(firstFree) }));
      expect(roots).toEqual([at100, at101, at101, at101, at104, at105]);
      // A span that starts between two rows reads the row below it.
      expect((await ask(db, { from: "103", to: "103", include: "zswap-root" })).blocks[0].zswapRoot).toEqual(at101);
    });
  });

  it("FR-035, FR-038: unshielded lists each block's created outputs by transaction and seq, and its spent ones by spending transaction, intent hash and output number, owners in Bech32m", async () => {
    await withChain(async (db) => {
      const answer = await ask(db, { from: "100", to: "105", include: "unshielded" });
      const night = hex(NIGHT);
      expect(answer.blocks[1].unshielded).toEqual({
        created: [
          { txIndex: 0, intentHash: hex(bytes(0x12)), outputNo: 1, owner: owner(bytes(0x0b)), tokenType: night, value: "400000" },
          { txIndex: 0, intentHash: hex(bytes(0x10)), outputNo: 2, owner: owner(bytes(0x0a)), tokenType: night, value: ((1n << 100n) + 7n).toString() },
        ],
        // Created and spent in this block: in both lists.
        spent: [
          { txIndex: 0, intentHash: hex(bytes(0x10)), outputNo: 2, owner: owner(bytes(0x0a)), tokenType: night, value: ((1n << 100n) + 7n).toString(), createdHeight: "101", createdTxIndex: 0 },
          { txIndex: 1, intentHash: hex(bytes(0x11)), outputNo: 0, owner: owner(bytes(0x0a)), tokenType: night, value: "1000000", createdHeight: "100", createdTxIndex: 0 },
        ],
      });
      expect(owner(bytes(0x0a))).toMatch(/^mn_addr_preprod1/);
      // Created at 103 and spent at 105, both in the range: in 103's created and 105's spent.
      expect(answer.blocks[3].unshielded.created.map((o: any) => o.intentHash)).toEqual([hex(bytes(0x13))]);
      expect(answer.blocks[5].unshielded).toEqual({
        created: [],
        spent: [{ txIndex: 0, intentHash: hex(bytes(0x13)), outputNo: 0, owner: owner(bytes(0x0c)), tokenType: night, value: "5", createdHeight: "103", createdTxIndex: 0 }],
      });
      expect(answer.blocks[2].unshielded).toEqual({ created: [], spent: [] });
    });
  });

  it("FR-020a: with skip=empty a block with no transaction is kept when a requested part has something in it", async () => {
    await withChain(async (db) => {
      // Block 104 has no transaction and a zswap tree row of its own.
      expect(heightsOf(await ask(db, { from: "102", to: "105", skip: "empty", include: "zswap-root" }))).toEqual(["103", "104", "105"]);
      expect(heightsOf(await ask(db, { from: "102", to: "105", skip: "empty", include: "zswap,unshielded" }))).toEqual(["103", "105"]);
      expect(heightsOf(await ask(db, { from: "102", to: "105", skip: "empty" }))).toEqual(["103", "105"]);
    });
  });

  it("FR-025: refuses part-unavailable a part whose core module the process does not run, naming the part and the module", async () => {
    await withChain(async (db) => {
      const notUnshielded: ChainRouteOptions = { ...OPTIONS, provided: (item) => item !== "unshielded-outputs" };
      const error = await refusal(db, { from: "100", include: "zswap,unshielded" }, 105n, notUnshielded);
      expect(error).toMatchObject({ kind: "failed-precondition", code: "part-unavailable" });
      expect(error.message).toBe("the part unshielded needs the core module core-unshielded, which this instance does not run");
      // The other parts are served.
      expect(heightsOf(await ask(db, { from: "100", to: "101", include: "zswap,zswap-root" }, 105n, DEFAULT_RANGE_BOUNDS, notUnshielded))).toEqual(["100", "101"]);
      const noLedger: ChainRouteOptions = { ...OPTIONS, provided: (item) => item === "unshielded-outputs" };
      expect((await refusal(db, { from: "100", include: "zswap-root" }, 105n, noLedger)).message).toBe(
        "the part zswap-root needs the core module core-ledger-state, which this instance does not run",
      );
    });
  });

  it("FR-025a: cuts a span before the height a part's core module stopped at, and refuses not-recorded a from it was not active at", async () => {
    await withChain(
      async (db) => {
        expect(await ask(db, { from: "100", to: "105", include: "zswap" })).toMatchObject({ to: "102", next: "103" });
        // Without the part, the whole span.
        expect(await ask(db, { from: "100", to: "105" })).toMatchObject({ to: "105", next: null });
        expect(await refusal(db, { from: "103", include: "zswap" })).toMatchObject({ kind: "out-of-range", code: "not-recorded" });
        expect(await ask(db, { from: "104", to: "105", include: "zswap" })).toMatchObject({ to: "105", next: null });
      },
      [
        ["core-ledger-state", S, 102n, ["ledger-state", "ledger-events", "segment-results"]],
        ["core-ledger-state", 104n, null, ["ledger-state", "ledger-events", "segment-results"]],
        ["core-unshielded", S, null, ["unshielded-outputs"]],
      ],
    );
  });

  it("FR-026, FR-010: reads a span's unshielded outputs through the module's indexes on height and on spent height", async () => {
    await withChain(async (db) => {
      // 50,000 more outputs, so that the planner has a choice.
      await db.transaction(async (tx) => {
        await tx.execute(`INSERT INTO core_unshielded.outputs (intent_hash, output_no, owner, token_type, value, height, tx_index, seq, spent_height, spent_tx_index)
          SELECT sha256(int8send(g)), 0, sha256(int8send(g + 1000000)), $1, 1, 1000 + g / 10, g % 10, 0,
            CASE WHEN g % 2 = 0 THEN 1000 + g / 10 + 5 END, CASE WHEN g % 2 = 0 THEN 0 END FROM generate_series(0, 49999) g`, [NIGHT]);
        await tx.execute("ANALYZE core_unshielded.outputs");
      });
      const nodes = await planOf(db, UNSHIELDED_IN_SQL, [2000n, 2010n]);
      expect(indexesOf(nodes).filter((name) => name.startsWith(TABLE_INDEX_PREFIX)), JSON.stringify(nodes)).toHaveLength(2);
      // The tree's read is on its primary key: no sequential scan of the table.
      const tree = await planOf(db, ZSWAP_TREE_IN_SQL, [2000n, 2010n]);
      expect(seqScans(tree, "zswap_tree"), JSON.stringify(tree)).toEqual([]);
      // The check sees one: a filter on a column no index starts with scans the table.
      expect(seqScans(await planOf(db, "SELECT * FROM core_ledger_state.zswap_tree t WHERE t.first_free = $1::bigint", [1n]), "zswap_tree")).toHaveLength(1);
    });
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

    it("ends a revision at the next revision of its entry, whatever its own stop: a later revision with a stop ends the entry there", async () => {
      const LEDGER = ["ledger-state", "ledger-events", "segment-results"];
      await withChain(
        async (db) => {
          // The revision from S has no stop of its own, and the one from 103 stops at 104: nothing provides zswap at 105.
          const stopped = await refusal(db, { from: "100", include: "zswap" });
          expect(stopped).toMatchObject({ kind: "failed-precondition", code: "part-unavailable" });
          expect(stopped.message).toBe("the part zswap needs the core module core-ledger-state, which is not active at the committed height");
          // Read at 104, both revisions cover the span.
          expect(await ask(db, { from: "100", to: "104", include: "zswap" }, 104n)).toMatchObject({ to: "104", next: null });
          expect(await covered(db, 100n, 105n, [{ part: "zswap", item: "ledger-events", module: "core-ledger-state" }], () => true, 104n)).toBe(104n);
        },
        [
          ["core-ledger-state", S, null, LEDGER],
          ["core-ledger-state", 103n, 104n, LEDGER],
          ["core-unshielded", S, null, ["unshielded-outputs"]],
        ],
      );
    });

    it("ends an item's heights where a later revision of its entry no longer provides it", async () => {
      await withChain(
        async (db) => {
          expect(await covered(db, 100n, 105n)).toBe(101n);
          const error = await covered(db, 102n, 105n);
          expect(error).toMatchObject({ kind: "out-of-range", code: "not-recorded" });
          expect((error as RouteError).message).toBe("from: the part mints needs core-token-mints, active at heights 100–101, 104–105");
          // The entry's revision at the committed height does not provide the item: the part is not served.
          const gone = await covered(db, 100n, 103n, [NEED], () => true, 103n);
          expect(gone).toMatchObject({ code: "part-unavailable" });
        },
        [
          ["core-token-mints", 100n, null, ["token-mints"]],
          ["core-token-mints", 102n, null, ["other-item"]],
          ["core-token-mints", 104n, null, ["token-mints"]],
        ],
      );
    });
  });

  /** Contract actions: height, event, phase, hash the event carries, kind, contract. */
  const ACTION_SQL = "INSERT INTO core_chain_events.contract_actions (height, event_index, phase_index, tx_hash, kind, contract_address) VALUES ($1, $2, $3, $4, $5, $6)";
  const OTHER = bytes(0x4e);

  it("FR-030, FR-033: actions name the regular transaction at their height and phase, by transaction then event, maintenance updates among them; a filter keeps its contracts' only", async () => {
    await withChain(async (db) => {
      // Block 101: transaction 0 (phase 0, hash a1) and 1 (phase 1, hash d2). The events are stored out of transaction order.
      await db.transaction(async (tx) => {
        await tx.execute(ACTION_SQL, [101n, 2, 1, bytes(0xd2), "maintain", CONTRACT]);
        await tx.execute(ACTION_SQL, [101n, 5, 0, bytes(0xa1), "call", OTHER]);
        await tx.execute(ACTION_SQL, [101n, 7, 0, bytes(0xa1), "deploy", CONTRACT]);
      });
      const answer = await ask(db, { from: "100", to: "102", include: "contracts" });
      expect(answer.blocks.map((block: any) => block.contracts)).toEqual([
        { perTransaction: false, actions: [], states: [] },
        {
          perTransaction: false,
          actions: [
            { txIndex: 0, eventIndex: 5, kind: "call", address: hex(OTHER) },
            { txIndex: 0, eventIndex: 7, kind: "deploy", address: hex(CONTRACT) },
            { txIndex: 1, eventIndex: 2, kind: "maintain", address: hex(CONTRACT) },
          ],
          states: [],
        },
        { perTransaction: false, actions: [], states: [] },
      ]);
      const filtered = await ask(db, { from: "101", to: "101", include: "contracts", contract: hex(CONTRACT) });
      expect(filtered.blocks[0].contracts.actions.map((action: any) => [action.txIndex, action.kind])).toEqual([[0, "deploy"], [1, "maintain"]]);
      // skip=empty leaves out 102: no transaction, nothing of the part.
      expect(heightsOf(await ask(db, { from: "100", to: "103", include: "contracts", contract: hex(OTHER), skip: "empty" }))).toEqual(["100", "101", "103"]);
    });
  });

  it("FR-030: an action whose stored transaction at its height and phase has another hash, or none, is a defect, not an answer", async () => {
    await withChain(async (db) => {
      await db.transaction((tx) => tx.execute(ACTION_SQL, [103n, 1, 0, bytes(0xd2), "call", CONTRACT]));
      await expect(ask(db, { from: "103", to: "103", include: "contracts" })).rejects.toThrow(/names no stored regular transaction with its hash/);
      // Below it the answer is given.
      expect(heightsOf(await ask(db, { from: "100", to: "102", include: "contracts" }))).toHaveLength(3);
    });
    await withChain(async (db) => {
      await db.transaction((tx) => tx.execute(ACTION_SQL, [104n, 1, 0, bytes(0xd2), "call", CONTRACT]));
      await expect(ask(db, { from: "104", to: "104", include: "contracts" })).rejects.toThrow(/names no stored regular transaction/);
    });
  });

  it("FR-025, FR-025a: contracts is refused part-unavailable where contract-states is not provided, or no revision provides it at the committed height", async () => {
    await withChain(async (db) => {
      const noStates: ChainRouteOptions = { ...OPTIONS, provided: (item) => item !== "contract-states" };
      const error = await refusal(db, { from: "100", include: "contracts" }, 105n, noStates);
      expect(error).toMatchObject({ kind: "failed-precondition", code: "part-unavailable" });
      expect(error.message).toBe("the part contracts needs the core module core-contract-states, which this instance does not run");
    });
    await withChain(
      async (db) => {
        expect((await refusal(db, { from: "100", include: "contracts" })).message).toBe(
          "the part contracts needs the core module core-contract-states, which is not active at the committed height",
        );
        expect(await ask(db, { from: "100", to: "102", include: "contracts" }, 102n)).toMatchObject({ to: "102", next: null });
      },
      [...BASE_HISTORY.filter(([entry]) => entry !== "core-contract-states"), ["core-contract-states", S, 102n, ["contract-states"]]],
    );
  });

  it("FR-031, FR-025a: the states after each transaction are given at the heights a revision of their module covers, each ended at the next revision of its entry", async () => {
    const TX = ["contract-tx-states"];
    /** One contract with a state after each block 100 to 105, and one after its transaction 0 there. */
    const rows = (db: Database) =>
      db.transaction(async (tx) => {
        for (let height = 100n; height <= 105n; height++) {
          await tx.execute("INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key) VALUES ($1, $2, $3, $3)", [CONTRACT, height, bytes(Number(height))]);
          await tx.execute("INSERT INTO core_contract_tx_states.states (contract_address, height, tx_index, state_key) VALUES ($1, $2, 0, $3)", [CONTRACT, height, bytes(Number(height))]);
        }
      });
    const given = async (db: Database) =>
      (await ask(db, { from: "100", to: "105", include: "contracts" })).blocks.map((block: any) => [
        block.contracts.perTransaction,
        block.contracts.states.map((state: any) => state.txIndex),
      ]);
    await withChain(
      async (db) => {
        const active = await db.read((read) => activeHeights(read, "contract-tx-states"));
        expect([100n, 101n, 102n, 103n, 104n, 105n].map(active)).toEqual([false, true, true, true, true, false]);
        await rows(db);
        expect(await given(db)).toEqual([[false, [null]], [true, [0]], [true, [0]], [true, [0]], [true, [0]], [false, [null]]]);
        // Not cut where the module was not active: the whole span.
        expect(await ask(db, { from: "100", to: "105", include: "contracts" })).toMatchObject({ to: "105", next: null });
      },
      [
        ...BASE_HISTORY,
        // From 101 with no stop of its own, ended at 102 by the revision from 103, which stops at 104.
        ["core-contract-tx-states", 101n, null, TX],
        ["core-contract-tx-states", 103n, 104n, TX],
      ],
    );
    await withChain(async (db) => {
      const active = await db.read((read) => activeHeights(read, "contract-tx-states"));
      expect([100n, 105n].map(active)).toEqual([false, false]);
      await rows(db);
      expect((await given(db)).every(([perTransaction, states]: any[]) => perTransaction === false && JSON.stringify(states) === "[null]")).toBe(true);
    });
  });

  it("FR-026, FR-010: reads a span's end-of-block states and states after each transaction through the module's indexes on height, and its contract actions on their primary key", async () => {
    await withChain(async (db) => {
      // 50,000 more rows in each, so that the planner has a choice.
      await db.transaction(async (tx) => {
        await tx.execute(`INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key)
          SELECT sha256(int8send(g % 5000)), 1000 + g / 5000 * 10 + g % 7, sha256(int8send(g)), sha256(int8send(g + 1000000)) FROM generate_series(0, 49999) g`);
        await tx.execute(`INSERT INTO core_contract_tx_states.states (contract_address, height, tx_index, state_key)
          SELECT sha256(int8send(g % 5000)), 1000 + g / 5000 * 10 + g % 7, g % 3, sha256(int8send(g)) FROM generate_series(0, 49999) g`);
        await tx.execute(`INSERT INTO core_chain_events.contract_actions (height, event_index, phase_index, tx_hash, kind, contract_address)
          SELECT 1000 + g / 50, g % 50, 0, sha256(int8send(g)), 'call', sha256(int8send(g % 5000)) FROM generate_series(0, 49999) g`);
        await tx.execute("ANALYZE core_contract_states.states");
        await tx.execute("ANALYZE core_contract_tx_states.states");
        await tx.execute("ANALYZE core_chain_events.contract_actions");
      });
      const span = [1040n, 1040n];
      const filter = [...span, [bytes(0x01), bytes(0x02)]];
      const states = tableIndexName("core_contract_states", "states", ["height", "contract_address"], null);
      const txStates = tableIndexName("core_contract_tx_states", "states", ["height"], null);
      const endOfBlock = await planOf(db, CONTRACT_STATES_IN_SQL, span);
      expect(indexesOf(endOfBlock), JSON.stringify(endOfBlock)).toContain(states);
      expect(seqScans(endOfBlock, "states")).toEqual([]);
      const afterEach = await planOf(db, CONTRACT_TX_STATES_IN_SQL, span);
      expect(indexesOf(afterEach), JSON.stringify(afterEach)).toContain(txStates);
      expect(seqScans(afterEach, "states")).toEqual([]);
      for (const [sql, params, relation] of [
        [CONTRACT_ACTIONS_IN_SQL, span, "contract_actions"],
        [CONTRACT_ACTIONS_OF_SQL, filter, "contract_actions"],
        [CONTRACT_STATES_OF_SQL, filter, "states"],
        [CONTRACT_TX_STATES_OF_SQL, filter, "states"],
      ] as const) {
        const nodes = await planOf(db, sql, [...params]);
        expect(seqScans(nodes, relation), `${sql.slice(0, 60)}: ${JSON.stringify(nodes)}`).toEqual([]);
      }
      // The checks see what they look for: a filter on a column no index starts with scans each table, and reads
      // neither index.
      for (const [table, relation] of [
        ["core_chain_events.contract_actions", "contract_actions"],
        ["core_contract_states.states", "states"],
        ["core_contract_tx_states.states", "states"],
      ] as const) {
        const nodes = await planOf(db, `SELECT * FROM ${table} t WHERE t.${relation === "contract_actions" ? "tx_hash" : "state_key"} = $1`, [bytes(0x07)]);
        expect(seqScans(nodes, relation), table).toHaveLength(1);
        expect(indexesOf(nodes), table).not.toContain(states);
        expect(indexesOf(nodes), table).not.toContain(txStates);
      }
    });
  });

  it("FR-026: the statements a request for contracts runs do not grow with the number of contracts in its span", async () => {
    const TX_HISTORY: History = [...BASE_HISTORY, ["core-contract-tx-states", S, null, ["contract-tx-states"]]];
    /** The span 100 to 105 with `count` contracts at 101 and 103, each after two transactions there, read with a counting handle. */
    const statements = (count: number) =>
      withChain(async (db) => {
        await db.transaction(async (tx) => {
          for (let i = 0; i < count; i++) {
            for (const height of [101n, 103n]) {
              await tx.execute("INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key) VALUES ($1, $2, $3, $3)", [bytes(0x80 + i), height, bytes(i)]);
              for (const txIndex of [0, 1]) {
                await tx.execute("INSERT INTO core_contract_tx_states.states (contract_address, height, tx_index, state_key) VALUES ($1, $2, $3, $4)", [bytes(0x80 + i), height, txIndex, bytes(i + txIndex)]);
              }
            }
          }
        });
        return db.read(async (read) => {
          let sent = 0;
          const counting = { height: read.height, query: (sql: never, params?: unknown[]) => (sent++, read.query(sql, params)) } as ReadHandle;
          const answer = await outputOf(await getBlocks.handle(getBlocks.input.parse({ from: "100", to: "105", include: "contracts" }), { read: counting, height: 105n, hash: hex(blockHash(105n)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } }));
          return { sent, given: answer.blocks.map((block) => [block.contracts?.perTransaction, block.contracts?.states.length]) };
        });
      }, TX_HISTORY);
    const one = await statements(1);
    const forty = await statements(40);
    expect(one.given).toEqual([[true, 0], [true, 2], [true, 0], [true, 2], [true, 0], [true, 0]]);
    expect(forty.given).toEqual([[true, 0], [true, 80], [true, 0], [true, 80], [true, 0], [true, 0]]);
    expect(forty.sent).toBe(one.sent);
  });

  it("00143 SC-001, FR-015: twenty requests for contracts that wait for their states hold no session, and another route answers; without contracts the answer is made in the read", async () => {
    await withChain(async (db) => {
      await db.transaction((tx) => tx.execute("INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key) VALUES ($1, $2, $3, $3)", [bytes(0x80), 101n, bytes(1)]));
      let letGo!: () => void;
      const held = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      let every!: () => void;
      const all = new Promise<void>((resolve) => {
        every = resolve;
      });
      let asked = 0;
      const chain = routesOf({
        ...OPTIONS,
        rebuildState: async () => {
          if (++asked === 20) every();
          await held;
          return Uint8Array.of(0xab);
        },
      });
      const routes = new ApiRoutes();
      const { registry } = routes.open("mod-chain");
      registry.route(chain.getBlocks);
      registry.route(chain.getHead);
      const api = new ModuleApi(routes, { db, timeoutMs: 30_000 });
      const blocks = (query: Record<string, string>) => api.answer({ method: "GET", path: "/chain/blocks", query: Object.entries({ from: "100", to: "105", ...query }) });
      const requests = Array.from({ length: 20 }, () => blocks({ include: "contracts" }));
      const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000));
      // On main ten of them hold every session, and neither the others nor the head are answered.
      expect(await Promise.race([all.then(() => "all asked"), late])).toBe("all asked");
      expect((await Promise.race([api.answer({ method: "GET", path: "/chain/head" }), late]))?.status).toBe(200);
      expect((await Promise.race([blocks({ include: "zswap" }), late]))?.status).toBe(200);
      expect(await holdsEverySession(db, backend.singleQueue)).toBe(true);
      letGo();
      for (const { status, body } of await Promise.all(requests)) {
        expect(status).toBe(200);
        expect(JSON.parse(body as string).blocks[1].contracts.states).toEqual([{ address: hex(bytes(0x80)), txIndex: null, ledger: "9.0.0", state: "0xab" }]);
      }
      const context = (read: ReadHandle) => ({ read, height: 105n, hash: hex(blockHash(105n)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => undefined });
      const made = await db.read((read) => getBlocks.handle(getBlocks.input.parse({ from: "100" }), context(read)));
      expect(made).not.toBeInstanceOf(AfterRead);
    });
  });

  it("FR-010: builds the module's indexes on core_unshielded.outputs, core_contract_states.states and core_contract_tx_states.states where their modules run", async () => {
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
        "core_contract_tx_states.states (height)",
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

describe("writtenLength", () => {
  it("counts every kind of value an answer holds as JSON writes it, each number and bigint at the powers of ten", () => {
    const text = (value: unknown): number => written(JSON.parse(JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry))));
    const numbers = [0, 1, ...Array.from({ length: 15 }, (_, i) => 10 ** (i + 1)).flatMap((power) => [power - 1, power, power + 1]), Number.MAX_SAFE_INTEGER];
    for (const number of numbers) expect(writtenLength(number), String(number)).toBe(text(number));
    const bigints = [0n, 1n, ...Array.from({ length: 38 }, (_, i) => 10n ** BigInt(i + 1)).flatMap((power) => [power - 1n, power, power + 1n]), 2n ** 53n - 1n, 2n ** 53n, 2n ** 64n - 1n, 2n ** 128n - 1n];
    for (const bigint of bigints) expect(writtenLength(bigint), String(bigint)).toBe(text(bigint));
    for (const value of ["", "0xab", true, false, null, [], {}, [1], [[], {}], { a: undefined }, { a: undefined, b: null, c: [true, "x"], dd: { e: 5n } }]) {
      expect(writtenLength(value), JSON.stringify(Object.keys(value ?? {}))).toBe(text(value));
    }
  });
});
