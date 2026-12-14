import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChainEvent } from "../../src/backbone/core-chain-events/events.js";
import { CORE_CHAIN_EVENTS_MIGRATIONS, insertChainEvents } from "../../src/backbone/core-chain-events/sql.js";
import type { Database } from "../../src/db/api.js";
import { BACKENDS } from "../db/backends.js";
import { type StoredEvent, storedEvents } from "./chain-data-checks.js";
import { event, FINALIZATION, fill, INITIALIZATION, UNDER, VALID } from "./chain-event-samples.js";

/**
 * `core-chain-events`' writer on PostgreSQL 18 and PGlite 0.5.10: one block holding an event of every shape, written
 * with `insertChainEvents` and read back from the eight tables. The expected rows are written out below from the
 * events' fields, column by column:
 * - each typed event is one row of its table, at its index in the block, and nothing else;
 * - `TxApplied`, `TxPartialSuccess` and `UnshieldedTokens` of the expected shape are in no table;
 * - per-row arrays keep each row's own items: authority sets of three, none and two keys in one block, and other
 *   events with two topics, none and one;
 * - an absent `utxo_offset` is null, and an event under initialization has a null `phase_index`.
 */

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const at = (index: number, sample: ChainEvent): ChainEvent => ({ ...sample, index });

const remarked = (topics: readonly Uint8Array[], phase = UNDER(5)): ChainEvent =>
  event("System", "Remarked", { sender: fill(0xc1), hash: fill(0xc2) }, phase, topics);
const authorities = (keys: readonly number[]): ChainEvent =>
  event("Grandpa", "NewAuthorities", { authority_set: keys.map((key) => [fill(key), BigInt(key)]) }, FINALIZATION);

/** The block's events, in order; the index in this list is the event's index in the block. */
const BLOCK: readonly ChainEvent[] = [
  VALID.session,
  VALID.success,
  VALID.failed,
  VALID.contractCall,
  VALID.systemApplied,
  VALID.cnightOld,
  VALID.cnightNew,
  VALID.registration,
  VALID.mappingOld,
  VALID.mappingNew,
  VALID.txApplied,
  VALID.txPartial,
  VALID.unshielded,
  remarked([fill(0xd1), fill(0xd2)]),
  remarked([]),
  remarked([fill(0xd3)], INITIALIZATION),
  authorities([0xe1, 0xe2, 0xe3]),
  authorities([]),
  authorities([0xe4, 0xe5]),
].map((sample, index) => at(index, sample));

/** The `other_events` row of a `remarked` event. */
const other = (phase: string, phaseIndex: string | null, topics: readonly string[]): StoredEvent["row"] => ({
  phase,
  phase_index: phaseIndex,
  pallet: "System",
  name: "Remarked",
  fields: { hash: hex(fill(0xc2)), sender: hex(fill(0xc1)) },
  topics,
});

/** The rows the block must give, by event index, written from the samples' fields. */
const EXPECTED: readonly Omit<StoredEvent, "height">[] = [
  { eventIndex: 0, table: "sessions", row: { session_index: "7" } },
  {
    eventIndex: 1,
    table: "extrinsics",
    row: {
      extrinsic_index: "2",
      class: "mandatory",
      pays_fee: "true",
      ref_time: "185012000",
      proof_size: "1493",
      error: null,
    },
  },
  {
    eventIndex: 2,
    table: "extrinsics",
    row: {
      extrinsic_index: "2",
      class: "operational",
      pays_fee: "false",
      ref_time: "1",
      proof_size: "2",
      error: { Module: { error: "0x03000000", index: 5 } },
    },
  },
  {
    eventIndex: 3,
    table: "contract_actions",
    row: { phase_index: "2", tx_hash: hex(fill(0x11)), kind: "call", contract_address: hex(fill(0x22)) },
  },
  { eventIndex: 4, table: "system_transactions", row: { phase_index: "2", tx_hash: hex(fill(0x33)), body: "0x0909" } },
  {
    eventIndex: 5,
    table: "cnight_transactions",
    row: {
      phase_index: "2",
      tx_hash: hex(fill(0x45)),
      cardano_block_hash: hex(fill(0x44)),
      cardano_tx_index: "12",
      utxo_offset: null,
    },
  },
  {
    eventIndex: 6,
    table: "cnight_transactions",
    row: {
      phase_index: "2",
      tx_hash: hex(fill(0x45)),
      cardano_block_hash: hex(fill(0x44)),
      cardano_tx_index: "2",
      utxo_offset: "110",
    },
  },
  {
    eventIndex: 7,
    table: "cnight_observations",
    row: {
      phase_index: "2",
      kind: "registration",
      dust_public_key: hex(fill(0x56, 33)),
      cardano_reward_address: hex(fill(0x55, 29)),
      utxo_tx_hash: null,
      utxo_index: null,
    },
  },
  {
    eventIndex: 8,
    table: "cnight_observations",
    row: {
      phase_index: "2",
      kind: "mapping-added",
      dust_public_key: hex(fill(0x56, 33)),
      cardano_reward_address: hex(fill(0x55, 29)),
      utxo_tx_hash: hex(fill(0x57)),
      utxo_index: "3",
    },
  },
  {
    eventIndex: 9,
    table: "cnight_observations",
    row: {
      phase_index: "2",
      kind: "mapping-removed",
      dust_public_key: hex(fill(0x56, 33)),
      cardano_reward_address: hex(fill(0x55, 29)),
      utxo_tx_hash: hex(fill(0x57)),
      utxo_index: "65535",
    },
  },
  { eventIndex: 13, table: "other_events", row: other("apply-extrinsic", "5", [hex(fill(0xd1)), hex(fill(0xd2))]) },
  { eventIndex: 14, table: "other_events", row: other("apply-extrinsic", "5", []) },
  { eventIndex: 15, table: "other_events", row: other("initialization", null, [hex(fill(0xd3))]) },
  {
    eventIndex: 16,
    table: "authority_sets",
    row: { authorities: [hex(fill(0xe1)), hex(fill(0xe2)), hex(fill(0xe3))], weights: ["225", "226", "227"] },
  },
  { eventIndex: 17, table: "authority_sets", row: { authorities: [], weights: [] } },
  {
    eventIndex: 18,
    table: "authority_sets",
    row: { authorities: [hex(fill(0xe4)), hex(fill(0xe5))], weights: ["228", "229"] },
  },
];

describe.each(BACKENDS)("core-chain-events' writer on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  let db: Database;
  beforeAll(async () => {
    ({ db } = await backend.database(
      ["CREATE SCHEMA core_chain_events;", ...CORE_CHAIN_EVENTS_MIGRATIONS.map((m) => m.sql)].join("\n"),
    ));
  }, 180_000);
  afterAll(() => db?.close());

  const read = { query: (sql: string) => db.read((handle) => handle.query(sql)) };

  it("stores each event of a block in its table at its index, the three left out nowhere, per-row arrays kept apart", async () => {
    await db.transaction((tx) => insertChainEvents(tx, 9n, BLOCK));
    expect(await storedEvents(read)).toEqual(EXPECTED.map((row) => ({ height: 9n, ...row })));
  }, 60_000);

  it("stores nothing for a block whose events are all left out", async () => {
    await db.transaction((tx) =>
      insertChainEvents(tx, 10n, [at(0, VALID.txApplied), at(1, VALID.txPartial), at(2, VALID.unshielded)]),
    );
    expect((await storedEvents(read)).filter((row) => row.height === 10n)).toEqual([]);
  }, 60_000);
});
