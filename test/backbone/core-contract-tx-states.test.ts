import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_CONTRACT_STATES } from "../../src/backbone/core-contract-states/core-contract-states.js";
import {
  CONTRACT_TX_STATES_ITEM,
  CORE_CONTRACT_TX_STATES,
  contractTxStatesOf,
} from "../../src/backbone/core-contract-tx-states/core-contract-tx-states.js";
import { CONTRACT_TX_STATES_MIGRATIONS, TX_STATES_TABLE } from "../../src/backbone/core-contract-tx-states/sql.js";
import { BACKBONE, CORE_MODULES } from "../../src/cli/build-modules.js";
import type { BlockWriteHandle } from "../../src/db/api.js";
import type { BlockContext, ProcessContext } from "../../src/modules/declaration.js";
import { resolveGraph } from "../../src/modules/graph.js";
import { validateDeclarations } from "../../src/modules/validation.js";
import { cellValue } from "../ledger/adapter-fixtures.js";
import { childRefKeys } from "../../src/ledger/node-refs.js";
import { BACKENDS, type TestBackend } from "../db/backends.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import {
  type ContractScenario,
  contractScenario,
  contractsFor,
  FULL_CORE,
  runRange,
  setState,
  stateProblems,
  txStateProblems,
  txStateRows,
} from "./contract-data-checks.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * `core-contract-tx-states`: its declaration and points, its table, the starts its graph admits, and its rows through
 * the real process over the synthetic ledger tapes of `./contract-data-checks.ts` (real ledger transactions built with
 * the vendored packages, the reference replay's contract state after each transaction as the oracle).
 */

const bytes = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

/** A block context holding a `ledger-state` item with `transactionKeys`. */
const blockWith = (height: bigint, transactionKeys: unknown): BlockContext =>
  ({ height, items: new Map<string, unknown>([["ledger-state", { transactionKeys }]]) }) as unknown as BlockContext;

describe("core-contract-tx-states' declaration and points", () => {
  it("FR-010: a core module, off unless configured, that requires ledger-state and contract-states, provides contract-tx-states and declares startsMidChain", () => {
    expect(CORE_CONTRACT_TX_STATES.id).toBe("core-contract-tx-states");
    expect(CORE_CONTRACT_TX_STATES.requires).toEqual(["ledger-state", "contract-states"]);
    expect(CORE_CONTRACT_TX_STATES.provides).toEqual([
      { name: "contract-tx-states", lifetimes: ["block", "table"], table: { schema: "core_contract_tx_states", tables: ["states"], kind: "append-only" } },
    ]);
    expect(CORE_CONTRACT_TX_STATES.startsMidChain).toBe(true);
    // One of the build's optional core modules, right after the provider of the end-of-block states.
    const ids = CORE_MODULES.map((module) => module.id);
    expect(ids.indexOf("core-contract-tx-states")).toBe(ids.indexOf(CORE_CONTRACT_STATES.id) + 1);
  });

  it("FR-011, FR-013: on-compute puts the ledger-state item's keys as frozen rows; on-db-write writes them in one statement, nothing for none", async () => {
    const keys = [
      { address: bytes(1), txIndex: 0, stateKey: bytes(7) },
      { address: bytes(1), txIndex: 4, stateKey: bytes(8) },
      { address: bytes(2), txIndex: 2, stateKey: bytes(9) },
    ];
    const put = new Map<string, unknown>();
    const out = { put: (name: string, value: unknown) => put.set(name, value) };
    const points = CORE_CONTRACT_TX_STATES.points as Required<typeof CORE_CONTRACT_TX_STATES.points>;
    // The points read nothing of the process context, so they run alike whatever the engine is doing.
    const p = {} as ProcessContext;
    await points["on-compute"]!(p, blockWith(5n, keys), {} as never, out as never);
    const rows = put.get(CONTRACT_TX_STATES_ITEM) as readonly unknown[];
    expect(rows).toEqual(keys);
    expect(Object.isFrozen(rows) && rows.every((row) => Object.isFrozen(row))).toBe(true);

    const statements: { sql: string; params: unknown[] }[] = [];
    const w = { execute: async (sql: string, params: unknown[]) => void statements.push({ sql, params }) } as unknown as BlockWriteHandle;
    await points["on-db-write"]!(p, { height: 5n, items: new Map([[CONTRACT_TX_STATES_ITEM, rows]]) } as unknown as BlockContext, w, {} as never);
    expect(statements).toHaveLength(1);
    expect(statements[0]!.sql).toMatch(/^INSERT INTO core_contract_tx_states\.states /);
    expect(statements[0]!.params).toEqual([5n, keys.map((k) => k.address), [0, 4, 2], keys.map((k) => k.stateKey)]);
    await points["on-db-write"]!(p, { height: 6n, items: new Map([[CONTRACT_TX_STATES_ITEM, []]]) } as unknown as BlockContext, w, {} as never);
    expect(statements).toHaveLength(1);
  });

  it("FR-011: refuses a block without the ledger-state item's keys, and one without its own item at on-db-write", async () => {
    expect(() => contractTxStatesOf(blockWith(3n, undefined))).toThrow(/no ledger-state item core-contract-tx-states can read/);
    const points = CORE_CONTRACT_TX_STATES.points as Required<typeof CORE_CONTRACT_TX_STATES.points>;
    const w = { execute: async () => undefined } as unknown as BlockWriteHandle;
    await expect(points["on-db-write"]!({} as ProcessContext, { height: 3n, items: new Map() } as unknown as BlockContext, w, {} as never)).rejects.toThrow(
      /no contract-tx-states item/,
    );
  });
});

describe("core-contract-tx-states' starts (US 5, SC-006)", () => {
  const declarations = validateDeclarations({ backbone: [...BACKBONE], core: [...CORE_MODULES], user: [] });
  /** The graph of a database at `cursor` whose ledger modules start at `providers` and this module at `start`. */
  const graph = (providers: number, start: number, cursor: bigint | null) =>
    resolveGraph({
      declarations,
      start: 0n,
      developmentOptIn: false,
      cursor,
      entries: [
        { id: "core-chain-events", start: 0n, stop: null },
        { id: "core-block-parsed", start: 0n, stop: null },
        { id: "core-tx-results", start: 0n, stop: null },
        { id: "core-ledger-state", start: BigInt(providers), stop: null },
        { id: "core-contract-states", start: BigInt(providers), stop: null },
        { id: "core-contract-tx-states", start: BigInt(start), stop: null },
      ],
    });

  it("US 5.1: accepted at h above 0 where both providers were active at h − 1", () => {
    expect(() => graph(0, 120, 119n)).not.toThrow();
    expect(() => graph(0, 0, null)).not.toThrow();
  });

  it("US 5.2: refused with cannot-start-mid-chain, naming the provider, where the providers start at h with it", () => {
    let caught: unknown;
    try {
      graph(120, 120, 119n);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "cannot-start-mid-chain" });
    expect((caught as Error).message).toMatch(/requires the item (ledger-state|contract-states) from core-(ledger|contract)-states?/);
    expect((caught as { details: { module: string; provider?: string } }).details).toMatchObject({ module: "core-contract-tx-states" });
  });
});

/** The database backends the process backends name: both, unless `UMBRADB_PROCESS_BACKENDS` keeps one. */
const TABLE_BACKENDS = BACKENDS.filter((backend) => PROCESS_BACKENDS.some((process) => process.name === backend.name));

describe.each(TABLE_BACKENDS)(
  "core_contract_tx_states.states on $name (FR-012)",
  (backend: TestBackend) => {
    beforeAll(() => backend.start(), 180_000);
    afterAll(() => backend.stop(), 60_000);

    it("FR-012: its columns, primary key and checks: a 32-byte address and key, a height and a transaction index from 0, one row per key", async () => {
      const { db } = await backend.database(["CREATE SCHEMA core_contract_tx_states;", ...CONTRACT_TX_STATES_MIGRATIONS.map((m) => m.sql)].join("\n"));
      try {
        const columns = await db.read((read) =>
          read.query(
            "SELECT column_name AS c, data_type AS t, is_nullable AS n FROM information_schema.columns WHERE table_schema = 'core_contract_tx_states' AND table_name = 'states' ORDER BY ordinal_position",
          ),
        );
        expect(columns).toEqual([
          { c: "contract_address", t: "bytea", n: "NO" },
          { c: "height", t: "bigint", n: "NO" },
          { c: "tx_index", t: "integer", n: "NO" },
          { c: "state_key", t: "bytea", n: "NO" },
        ]);
        const insert = `INSERT INTO ${TX_STATES_TABLE} (contract_address, height, tx_index, state_key) VALUES ($1, $2, $3, $4)`;
        await db.transaction((tx) => tx.execute(insert, [bytes(1), 5n, 0, bytes(2)]));
        for (const [what, params] of [
          ["a short address", [bytes(1).subarray(1), 5n, 1, bytes(2)]],
          ["a short key", [bytes(1), 5n, 1, bytes(2).subarray(1)]],
          ["a negative height", [bytes(1), -1n, 1, bytes(2)]],
          ["a negative transaction index", [bytes(1), 5n, -1, bytes(2)]],
          ["the same key again", [bytes(1), 5n, 0, bytes(3)]],
        ] as const) {
          await expect(db.transaction((tx) => tx.execute(insert, [...params])), what).rejects.toThrow();
        }
        expect(await db.read((read) => read.query(`SELECT count(*)::int AS n FROM ${TX_STATES_TABLE}`))).toEqual([{ n: 1 }]);
      } finally {
        await db.close();
      }
    });
  },
);

describe.each(PROCESS_BACKENDS)("core-contract-tx-states through the process on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const WITH = [...FULL_CORE, CORE_CONTRACT_TX_STATES];

  /**
   * A contract g called in three transactions of one block, t once in it; at the block after, d deployed and then
   * called; then g again alone.
   */
  async function scenario(): Promise<ContractScenario> {
    const [g, t, d] = await contractsFor("v9", 3);
    return contractScenario({
      ledger: "v9",
      perTransaction: true,
      blocks: [
        [{ kind: "deploy", contract: g! }, { kind: "deploy", contract: t! }],
        [
          { kind: "call", contract: g!, tail: setState(1) },
          { kind: "call", contract: t!, logs: [cellValue(Uint8Array.of(5))] },
          { kind: "call", contract: g!, tail: setState(2) },
          { kind: "call", contract: t!, logs: [cellValue(Uint8Array.of(6))], outcome: "failure" },
          { kind: "call", contract: g!, tail: setState(3) },
        ],
        [
          { kind: "call", contract: t!, logs: [cellValue(Uint8Array.of(7))] },
          { kind: "deploy", contract: d! },
          { kind: "call", contract: g!, tail: setState(4) },
          { kind: "call", contract: d!, tail: setState(5) },
        ],
        [{ kind: "call", contract: g!, tail: setState(6) }],
      ],
    });
  }

  it("US 1.1, US 1.2, US 3.1, US 3.2: one row per contract and touching transaction, each loading its state after that transaction, the last the end-of-block key", async () => {
    const expected = await scenario();
    const [g, t, d] = expected.contracts.map((contract) => `0x${Buffer.from(contract.address).toString("hex")}`);
    // g at 0, 2 and 4 of block 2; t once (its second call failed on chain); at 3, d's deploy and its call both.
    expect(expected.txStates.get(2n)?.map((row) => `${row.address}@${row.txIndex}`)).toEqual(
      [`${g}@0`, `${g}@2`, `${g}@4`, `${t}@1`].sort(),
    );
    expect(expected.txStates.get(3n)?.filter((row) => row.address === d).map((row) => row.txIndex)).toEqual([1, 3]);
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: WITH });
    expect(await txStateProblems(db, ran.status, expected)).toEqual([]);
    expect(await stateProblems(db, ran.status, expected)).toEqual([]);
    // The three states of g at block 2 differ: a state per move.
    const atTwo = (await txStateRows(db)).get(2n)!.filter((row) => row.address === g);
    expect(new Set(atTwo.map((row) => row.stateKey)).size).toBe(3);
  }, PATIENCE_MS * 3);

  it("with the module off, no table of it and no key beyond the end-of-block ones: every other table holds what it holds with the module on, and the node store lacks exactly the nodes the module's keys alone reach", async () => {
    const expected = await scenario();
    const on = await backend.database();
    const off = await backend.database();
    const ranOn = await runRange(on, expected.scenario.records, expected.scenario.head, { core: WITH });
    const ranOff = await runRange(off, expected.scenario.records, expected.scenario.head, { core: FULL_CORE });
    expect([ranOn.status.cursor, ranOff.status.cursor]).toEqual([expected.scenario.head, expected.scenario.head]);
    expect(await off.query("SELECT to_regclass('core_contract_tx_states.states') IS NULL AS absent")).toEqual([{ absent: true }]);
    expect(await off.query("SELECT count(*)::int AS n FROM core_chain.config WHERE entry_id = 'core-contract-tx-states'")).toEqual([{ n: 0 }]);

    const tables = await off.query(
      `SELECT table_schema || '.' || table_name AS t FROM information_schema.tables
       WHERE (table_schema LIKE 'core\\_%' OR table_schema = 'contract_logs') AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    // The configuration history and the migration records name the module; the digests cover its table and the
    // node store; the node store is compared below.
    const differ = /^(core_chain\.(config|migrations)|core_digest\.|core_digest_shadow\.|core_ledger_state\.(nodes|root_counts|ref_counts|unreferenced)$)/;
    const compared = tables.map((row) => row.t as string).filter((name) => !differ.test(name));
    expect(compared).toContain("core_contract_states.states");
    expect(compared).toContain("core_ledger_state.states");
    const dump = async (db: ProcessDatabase, table: string) =>
      (await db.query(`SELECT to_jsonb(x)::text AS r FROM ${table} x ORDER BY 1`)).map((row) => row.r as string);
    for (const table of compared) expect(await dump(off, table), table).toEqual(await dump(on, table));
    // The digests of every table both runs hold are equal but those of the node store.
    const digests = async (db: ProcessDatabase) =>
      (await db.query(`SELECT to_jsonb(d)::text AS r, d.schema || '.' || d."table" AS t FROM core_digest.tables d ORDER BY 1`))
        .filter((row) => !/^core_ledger_state\.(nodes|root_counts|ref_counts|unreferenced)$|^core_contract_tx_states\./.test(row.t as string))
        .map((row) => row.r as string);
    expect(await digests(off)).toEqual(await digests(on));

    // Root counts: the module's run counts one more per row naming a key, and nothing else differs.
    const counts = async (db: ProcessDatabase) =>
      new Map((await db.query("SELECT encode(node_key, 'hex') AS k, count FROM core_ledger_state.root_counts")).map((row) => [row.k as string, Number(row.count)]));
    const named = new Map<string, number>();
    for (const rows of (await txStateRows(on)).values()) for (const row of rows) named.set(row.stateKey, (named.get(row.stateKey) ?? 0) + 1);
    const withModule = await counts(on);
    const lessModule = new Map([...withModule].map(([key, count]): [string, number] => [key, count - (named.get(key) ?? 0)]).filter(([, count]) => count > 0));
    expect(await counts(off)).toEqual(lessModule);
    // Every node of the run without the module is in the run with it, and the run with it holds exactly one more
    // set: the nodes its module keys reach and no other root does, by plain reachability over its stored nodes.
    const keys = async (db: ProcessDatabase) => (await db.query("SELECT encode(node_key, 'hex') AS k FROM core_ledger_state.nodes")).map((row) => row.k as string);
    const withNodes = new Set(await keys(on));
    const withoutNodes = new Set(await keys(off));
    expect([...withoutNodes].filter((key) => !withNodes.has(key))).toEqual([]);
    const children = new Map(
      (await on.query("SELECT encode(node_key, 'hex') AS k, encode(children, 'hex') AS c FROM core_ledger_state.nodes")).map((row) => [
        row.k as string,
        childRefKeys(Buffer.from(row.c as string, "hex")).map((key) => Buffer.from(key).toString("hex")),
      ]),
    );
    const closure = (starts: Iterable<string>): Set<string> => {
      const seen = new Set<string>();
      const stack = [...starts];
      while (stack.length > 0) {
        const key = stack.pop() as string;
        if (seen.has(key) || !children.has(key)) continue;
        seen.add(key);
        stack.push(...(children.get(key) as string[]));
      }
      return seen;
    };
    const others = closure([...withModule].filter(([key, count]) => count > (named.get(key) ?? 0)).map(([key]) => key));
    const exclusive = [...closure(named.keys())].filter((key) => !others.has(key)).sort();
    expect(exclusive.length).toBeGreaterThan(0);
    expect([...withNodes].filter((key) => !withoutNodes.has(key)).sort()).toEqual(exclusive);
  }, PATIENCE_MS * 4);

  it("US 5.1: started at h above 0, on providers active since 0, its rows start at h", async () => {
    const expected = await scenario();
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, {
      core: WITH,
      startOf: (id) => (id === CORE_CONTRACT_TX_STATES.id ? 3 : 0),
    });
    expect(await txStateProblems(db, ran.status, expected, 3n)).toEqual([]);
    expect([...(await txStateRows(db)).keys()]).toEqual([3n, 4n]);
  }, PATIENCE_MS * 3);
});
