import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACT_LOGS_MIGRATIONS, insertLogRows, insertUnresolvedRows } from "../../src/backbone/contract-logs/sql.js";
import { CORE_BLOCK_PARSED_MIGRATIONS, insertTransactionRows } from "../../src/backbone/core-block-parsed/sql.js";
import { CORE_CHAIN_EVENTS } from "../../src/backbone/core-chain-events/core-chain-events.js";
import { CORE_CHAIN_EVENTS_MIGRATIONS, insertChainEvents } from "../../src/backbone/core-chain-events/sql.js";
import { CONTRACT_TX_STATES_MIGRATIONS, insertTxStateRows } from "../../src/backbone/core-contract-tx-states/sql.js";
import { DUST_GENERATIONS_MIGRATIONS, insertFirstCoinRows, insertUpdateRows } from "../../src/backbone/core-dust-generations/sql.js";
import { DUST_SPENDS_MIGRATIONS, insertSpendRows } from "../../src/backbone/core-dust-spends/sql.js";
import {
  CORE_LEDGER_STATE_MIGRATIONS,
  type EventPlace,
  insertContractDeploys,
  insertOtherEvents,
  insertSegmentResults,
  insertZswapInputs,
  insertZswapOutputs,
} from "../../src/backbone/core-ledger-state/sql.js";
import { insertIdentifierRows, TX_IDENTIFIERS_MIGRATIONS } from "../../src/backbone/core-tx-identifiers/index.js";
import { UNSHIELDED_MIGRATIONS, type UnshieldedBlockChange, writeUnshieldedBlock } from "../../src/backbone/core-unshielded/index.js";
import { checkedPosition, checkedPositions, MAX_POSITION } from "../../src/backbone/positions.js";
import type { ChainEvent } from "../../src/backbone/core-chain-events/events.js";
import type { ScaleValue } from "../../src/backbone/core-chain-events/scale-value.js";
import type { Database, Transaction } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import { BACKENDS } from "../db/backends.js";
import { PROCESS_BACKENDS } from "../runner/process-backends.js";
import { type Phase, UNDER, VALID } from "./chain-event-samples.js";
import { ev, eventsValue, finalizedWithEvents, RUNTIME_2_0 } from "./events-fixtures.js";
import { type ChainBlock, chainOf, opening } from "./fetch-fixtures.js";
import { halted, ingest, PATIENCE_MS } from "./ingest-harness.js";

/**
 * Positions in the core tables' `integer` columns (FR-003), on PostgreSQL 18 and PGlite 0.5.10.
 *
 * - `checkedPosition` takes an integer from 0 to 2^31 − 1, as a number or a bigint, and refuses anything else with
 *   `position-out-of-range`, naming the column in its message and details.
 * - Each position column is `integer`, as the database's catalog gives it.
 * - Each core writer stores a position of 2^31 − 1, and refuses 2^31 and −1 with `position-out-of-range` naming its
 *   column, before the statement that would store it is sent, so its table holds nothing of the refused block.
 *   `core-unshielded`'s writer is called whole: its spend cases create the output they spend in the same block.
 * - Through the process, a chain event under `ApplyExtrinsic(2^31)` (a valid `u32` phase index) halts the block with
 *   `position-out-of-range` at `core-chain-events`' `on-db-write`; the block before it, whose event is under
 *   `ApplyExtrinsic(2^31 − 1)`, is stored.
 */

const TOO_LARGE = 2_147_483_648;
const BYTES32 = new Uint8Array(32).fill(7);

/** The schemas and migrations of every writer below, as one setup. */
const SETUP = (
  [
    ["core_block_parsed", CORE_BLOCK_PARSED_MIGRATIONS],
    ["core_chain_events", CORE_CHAIN_EVENTS_MIGRATIONS],
    ["core_ledger_state", CORE_LEDGER_STATE_MIGRATIONS],
    ["core_dust_spends", DUST_SPENDS_MIGRATIONS],
    ["core_dust_generations", DUST_GENERATIONS_MIGRATIONS],
    ["contract_logs", CONTRACT_LOGS_MIGRATIONS],
    ["core_contract_tx_states", CONTRACT_TX_STATES_MIGRATIONS],
    ["core_unshielded", UNSHIELDED_MIGRATIONS],
    ["core_tx_identifiers", TX_IDENTIFIERS_MIGRATIONS],
  ] as const
)
  .map(([schema, migrations]) => [`CREATE SCHEMA ${schema};`, ...migrations.map((m) => m.sql)].join("\n"))
  .join("\n");

/** One position column and how its writer writes one row with a given position there (every other position 0). */
interface PositionCase {
  readonly column: string;
  write(tx: Transaction, height: bigint, position: number): Promise<void>;
  /** The values refused: 2^31 and −1 unless given (a field whose shape refuses −1 before the column sees it). */
  readonly refused?: readonly number[];
}

const firstCoin = (transaction: number, eventIndex: number) => ({
  kind: "first-coin" as const,
  transaction,
  eventIndex,
  logicalSegment: 0,
  physicalSegment: 0,
  initialValue: 1n,
  owner: BYTES32,
  nonce: BYTES32,
  initialNonce: BYTES32,
  creationTime: 1n,
  commitmentIndex: 0n,
  commitment: BYTES32,
  generationIndex: 0n,
  nightValue: 1n,
  generationLeaf: BYTES32,
});
const update = (transaction: number, eventIndex: number) => ({
  kind: "generation-update" as const,
  transaction,
  eventIndex,
  logicalSegment: 0,
  physicalSegment: 0,
  generationIndex: 0n,
  dtime: 1n,
  nightValue: 1n,
  owner: BYTES32,
  initialNonce: BYTES32,
  generationLeaf: BYTES32,
});
const spend = (transaction: number, eventIndex: number) => ({
  kind: "spend" as const,
  transaction,
  eventIndex,
  logicalSegment: 0,
  physicalSegment: 0,
  nullifier: BYTES32,
  declaredTime: 1n,
  fee: 1n,
  commitment: BYTES32,
  commitmentIndex: 0n,
});
/** The two position cases of one ledger event table: its `tx_index` and `event_index`, written by its own statement. */
function ledgerEventCases(
  table: string,
  write: (tx: Transaction, height: bigint, place: EventPlace) => Promise<void>,
): PositionCase[] {
  const place = (transaction: number, eventIndex: number): EventPlace => ({ transaction, eventIndex, logicalSegment: 0, physicalSegment: 0 });
  return [
    { column: `core_ledger_state.${table}.tx_index`, write: (tx, h, p) => write(tx, h, place(p, 0)) },
    { column: `core_ledger_state.${table}.event_index`, write: (tx, h, p) => write(tx, h, place(0, p)) },
  ];
}
/** A transaction row of `core_block_parsed.transactions`: index 0 placed by event 0 under extrinsic 0, unless given. */
const transaction = (given: Partial<Parameters<typeof insertTransactionRows>[2][number]>) => ({
  index: 0,
  size: 1,
  eventIndex: 0,
  phaseIndex: 0,
  hash: BYTES32,
  kind: "regular" as const,
  outcome: "success" as const,
  ...given,
});
/** `sample` at `index`, under `phase` when given: a chain event its table takes, or `other_events` takes. */
const chainEvent = (sample: ChainEvent, index: number, phase?: Phase): ChainEvent => ({ ...sample, ...phase, index });
const REMARKED: ChainEvent = { ...VALID.success, pallet: "System", name: "Remarked", fields: [] };
/** The chain event tables' position columns, each with the sample event that writes its row. */
const CHAIN_EVENT_CASES: readonly [string, ChainEvent, "phase" | "none"][] = [
  ["extrinsics", VALID.success, "phase"],
  ["contract_actions", VALID.contractCall, "phase"],
  ["system_transactions", VALID.systemApplied, "phase"],
  ["cnight_transactions", VALID.cnightNew, "phase"],
  ["cnight_observations", VALID.registration, "phase"],
  ["authority_sets", VALID.authorities, "none"],
  ["sessions", VALID.session, "none"],
  ["other_events", REMARKED, "phase"],
];
const cnightWithOffset = (offset: number): ChainEvent => {
  const fields = VALID.cnightNew.fields as { readonly header: object; readonly system_transaction_hash: Uint8Array };
  return { ...VALID.cnightNew, fields: { ...fields, header: { ...fields.header, utxo_offset: offset } } as ScaleValue };
};
const log = (transaction: number, index: number) => ({
  transaction,
  index,
  address: BYTES32,
  entryPoint: Uint8Array.of(1),
  logicalSegment: 0,
  physicalSegment: 1,
  version: 1,
  eventType: "Misc" as const,
  data: Uint8Array.of(2),
});
const site = (transaction: number, index: number) => ({
  transaction,
  index,
  address: BYTES32,
  entryPoint: Uint8Array.of(1),
  reason: "conditional" as const,
  segment: 0,
  fallible: false,
  call: 0,
  op: 0,
});

/** An unshielded output created at `height` by transaction `txIndex`; its intent hash is the height's, so one per height. */
const unshieldedOutput = (height: bigint, txIndex: number): UnshieldedBlockChange => {
  const intentHash = new Uint8Array(32);
  new DataView(intentHash.buffer).setBigUint64(24, height);
  return { kind: "created", intentHash, outputNo: 0, owner: BYTES32, tokenType: new Uint8Array(32), value: 1n, txIndex, seq: 0 };
};

const CASES: readonly PositionCase[] = [
  {
    column: "core_block_parsed.transactions.tx_index",
    write: (tx, h, p) => insertTransactionRows(tx, h, [transaction({ index: p })]),
  },
  {
    column: "core_block_parsed.transactions.event_index",
    write: (tx, h, p) => insertTransactionRows(tx, h, [transaction({ eventIndex: p })]),
  },
  {
    column: "core_block_parsed.transactions.phase_index",
    write: (tx, h, p) => insertTransactionRows(tx, h, [transaction({ phaseIndex: p })]),
  },
  ...CHAIN_EVENT_CASES.flatMap(([table, sample, phase]): PositionCase[] => [
    {
      column: `core_chain_events.${table}.event_index`,
      write: (tx, h, p) => insertChainEvents(tx, h, [chainEvent(sample, p)]),
    },
    ...(phase === "none"
      ? []
      : [
          {
            column: `core_chain_events.${table}.${table === "extrinsics" ? "extrinsic_index" : "phase_index"}`,
            write: (tx: Transaction, h: bigint, p: number) => insertChainEvents(tx, h, [chainEvent(sample, 0, UNDER(p))]),
          },
        ]),
  ]),
  {
    // A u32 the node gives, stored as integer: −1 is no u32, so its event is not of the table's shape at all.
    column: "core_chain_events.cnight_transactions.utxo_offset",
    write: (tx, h, p) => insertChainEvents(tx, h, [cnightWithOffset(p)]),
    refused: [TOO_LARGE],
  },
  {
    column: "core_ledger_state.segment_results.tx_index",
    write: (tx, h, p) => insertSegmentResults(tx, h, [{ tx: p, segment: 0, success: true }]),
  },
  ...ledgerEventCases("zswap_inputs", (tx, h, place) => insertZswapInputs(tx, h, [{ ...place, nullifier: BYTES32, contractAddress: null }])),
  ...ledgerEventCases("zswap_outputs", (tx, h, place) =>
    insertZswapOutputs(tx, h, [{ ...place, commitment: BYTES32, treeIndex: 0n, contractAddress: null, evidence: "none", ciphertext: null }]),
  ),
  // Each height its own address: the table holds an address once.
  ...ledgerEventCases("contract_deploys", (tx, h, place) => insertContractDeploys(tx, h, [{ ...place, contractAddress: new Uint8Array(32).fill(Number(h)) }])),
  ...ledgerEventCases("other_events", (tx, h, place) => insertOtherEvents(tx, h, [{ ...place, kind: "param-change" }])),
  { column: "core_dust_spends.spends.tx_index", write: (tx, h, p) => insertSpendRows(tx, h, [spend(p, 0)]) },
  { column: "core_dust_spends.spends.event_index", write: (tx, h, p) => insertSpendRows(tx, h, [spend(0, p)]) },
  { column: "core_dust_generations.first_coins.tx_index", write: (tx, h, p) => insertFirstCoinRows(tx, h, [firstCoin(p, 0)]) },
  { column: "core_dust_generations.first_coins.event_index", write: (tx, h, p) => insertFirstCoinRows(tx, h, [firstCoin(0, p)]) },
  { column: "core_dust_generations.updates.tx_index", write: (tx, h, p) => insertUpdateRows(tx, h, [update(p, 0)]) },
  { column: "core_dust_generations.updates.event_index", write: (tx, h, p) => insertUpdateRows(tx, h, [update(0, p)]) },
  { column: "contract_logs.logs.tx_index", write: (tx, h, p) => insertLogRows(tx, h, [log(p, 0)]) },
  { column: "contract_logs.logs.log_index", write: (tx, h, p) => insertLogRows(tx, h, [log(0, p)]) },
  { column: "contract_logs.unresolved.tx_index", write: (tx, h, p) => insertUnresolvedRows(tx, h, [site(p, 0)]) },
  { column: "contract_logs.unresolved.log_index", write: (tx, h, p) => insertUnresolvedRows(tx, h, [site(0, p)]) },
  {
    column: "core_contract_tx_states.states.tx_index",
    write: (tx, h, p) => insertTxStateRows(tx, h, [{ address: BYTES32, txIndex: p, stateKey: BYTES32 }]),
  },
  { column: "core_tx_identifiers.identifiers.tx_index", write: (tx, h, p) => insertIdentifierRows(tx, h, [{ txIndex: p, seq: 0, identifier: BYTES32 }]) },
  { column: "core_tx_identifiers.identifiers.seq", write: (tx, h, p) => insertIdentifierRows(tx, h, [{ txIndex: 0, seq: p, identifier: BYTES32 }]) },
  { column: "core_unshielded.outputs.tx_index", write: (tx, h, p) => writeUnshieldedBlock(tx, h, [unshieldedOutput(h, p)]) },
  {
    column: "core_unshielded.outputs.spent_tx_index",
    write: (tx, h, p) => {
      const output = unshieldedOutput(h, 0);
      return writeUnshieldedBlock(tx, h, [output, { ...output, kind: "spent", txIndex: p, seq: null }]);
    },
  },
];

/** `schema.table` and the column of a case's `schema.table.column`. */
const split = (column: string): { table: string; name: string } => {
  const at = column.lastIndexOf(".");
  return { table: column.slice(0, at), name: column.slice(at + 1) };
};

/** What a write failed with (the test fails if it succeeded). */
async function failureOf(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("expected the write to fail");
}

/** What is wrong with `error` as the refusal of `value` in `column`; nothing when it is right. */
function refusalProblems(error: unknown, column: string, value: number): string[] {
  if (!(error instanceof UmbraError)) return [`not an UmbraError: ${String(error)}`];
  const problems: string[] = [];
  if (error.code !== "position-out-of-range") problems.push(`code ${error.code}`);
  if (!error.message.includes(column)) problems.push(`message without the column: ${error.message}`);
  if (error.details.column !== column || error.details.value !== String(value)) {
    problems.push(`details ${JSON.stringify(error.details)}`);
  }
  if (error.retryable) problems.push("retryable");
  return problems;
}

describe("checkedPosition", () => {
  it("takes an integer from 0 to 2^31 − 1, as a number or a bigint, and gives it as a number", () => {
    expect(MAX_POSITION).toBe(2 ** 31 - 1);
    for (const value of [0, 1, 366, MAX_POSITION]) expect(checkedPosition("s.t.c", value)).toBe(value);
    for (const value of [0n, 28n, BigInt(MAX_POSITION)]) expect(checkedPosition("s.t.c", value)).toBe(Number(value));
    expect(checkedPositions("s.t.c", [0, 1n, MAX_POSITION])).toEqual([0, 1, MAX_POSITION]);
  });

  it("refuses 2^31, a negative value and a value that is no integer with position-out-of-range, naming the column", () => {
    for (const value of [TOO_LARGE, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, BigInt(TOO_LARGE), -1n, 2n ** 64n]) {
      let caught: unknown;
      try {
        checkedPosition("core_x.t.tx_index", value);
      } catch (error) {
        caught = error;
      }
      expect(caught, String(value)).toBeInstanceOf(UmbraError);
      const error = caught as UmbraError;
      expect(error.code).toBe("position-out-of-range");
      expect(error.message).toContain("core_x.t.tx_index");
      expect(error.details).toEqual({ column: "core_x.t.tx_index", value: String(value) });
    }
    expect(() => checkedPositions("s.t.c", [0, TOO_LARGE])).toThrow(/s\.t\.c would be 2147483648/);
  });
});

describe.each(BACKENDS)("each core writer's positions on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  let db: Database;
  beforeAll(async () => {
    ({ db } = await backend.database(SETUP));
  }, 180_000);
  afterAll(() => db?.close());

  CASES.forEach((c, index) => {
    const refusing = c.refused === undefined ? "2^31 and −1" : "2^31";
    it(`${c.column}: stores 2^31 − 1, refuses ${refusing} with position-out-of-range naming the column, storing nothing`, async () => {
      const { table, name } = split(c.column);
      const type = "SELECT format_type(a.atttypid, a.atttypmod) AS type FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1::regclass AND a.attname = $2";
      expect(await db.read((read) => read.query(type, [table, name]))).toEqual([{ type: "integer" }]);
      const stored = BigInt(3 * index + 1);
      await db.transaction((tx) => c.write(tx, stored, MAX_POSITION));
      expect(await db.read((read) => read.query(`SELECT ${name}::text AS v FROM ${table} WHERE height = $1`, [stored]))).toEqual([
        { v: String(MAX_POSITION) },
      ]);
      for (const [offset, value] of (c.refused ?? [TOO_LARGE, -1]).map((v, i) => [BigInt(i + 2), v] as const)) {
        const height = BigInt(3 * index) + offset;
        const error = await failureOf(db.transaction((tx) => c.write(tx, height, value)));
        expect(refusalProblems(error, c.column, value), `${c.column} = ${value}`).toEqual([]);
        expect(await db.read((read) => read.query(`SELECT count(*)::int AS n FROM ${table} WHERE height = $1`, [height]))).toEqual([{ n: 0 }]);
      }
    }, 60_000);
  });
});

describe.each(PROCESS_BACKENDS)("a position out of range through the process on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("a chain event under ApplyExtrinsic(2^31) halts with position-out-of-range in core-chain-events' on-db-write; 2^31 − 1 is stored", async () => {
    const chain = chainOf(2n, () => ({ specVersion: RUNTIME_2_0.specVersion, timestampPallet: RUNTIME_2_0.shape.timestampIndex }));
    const [genesis, first, second] = chain as [ChainBlock, ChainBlock, ChainBlock];
    const records = [
      ...opening(genesis, second),
      ...finalizedWithEvents(first, RUNTIME_2_0, eventsValue([ev.success(MAX_POSITION)]), true),
      ...finalizedWithEvents(second, RUNTIME_2_0, eventsValue([ev.success(TOO_LARGE)])),
    ];
    const db = await backend.database();
    const run = await ingest(db, records, { start: 1n, core: [CORE_CHAIN_EVENTS] });
    try {
      await halted(run);
      expect(run.handle.status()).toMatchObject({
        state: "halted",
        cursor: 1n,
        reason: { code: "position-out-of-range", height: 2n, module: "core-chain-events", point: "on-db-write" },
      });
    } finally {
      await run.close();
    }
    expect(await db.query("SELECT height::text AS h, event_index::text AS e, extrinsic_index::text AS x FROM core_chain_events.extrinsics ORDER BY height")).toEqual([
      { h: "1", e: "0", x: String(MAX_POSITION) },
    ]);
  }, PATIENCE_MS * 2);
});
