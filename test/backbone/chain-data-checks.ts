import { z } from "zod";
import type { BlockParsed } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import type { ChainEvent } from "../../src/backbone/core-chain-events/events.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import type { ProcessDatabase } from "../runner/process-backends.js";
import type { Json, Scenario } from "./chain-data-tapes.js";
import { hex } from "./fetch-fixtures.js";

/**
 * The oracles of the chain-data criteria, shared by `chain-data.test.ts` and its negative controls. Each reads the
 * database after a process ran a scenario (`./chain-data-tapes.ts`) and lists what differs from what the scenario's
 * chain holds; the list is empty when the criterion holds. Imports nothing of Vitest.
 */

/** `value` as JSON with every object's keys sorted (jsonb reads keys back in its own order) and bigints marked. */
const text = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return `${v}n`;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });

/** What the items watcher saw at each height's `on-compute`: the core modules' `block` items. */
export interface ItemsSeen {
  readonly events: Map<bigint, readonly ChainEvent[]>;
  readonly parsed: Map<bigint, BlockParsed>;
  readonly results: Map<bigint, readonly string[]>;
}

export function itemsSeen(): ItemsSeen {
  return { events: new Map(), parsed: new Map(), results: new Map() };
}

/** A user module requiring `items` of the core modules and recording them at `on-compute`. */
export function itemsWatcher(seen: ItemsSeen, items: readonly ("chain-events" | "block-parsed" | "tx-results")[]): ModuleDeclaration {
  return {
    id: "items-watch",
    version: "1.0.0",
    requires: [...items],
    provides: [{ name: "items-rows", lifetimes: ["table"], table: { schema: "items_watch", tables: ["rows"], kind: "append-only" } }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [{ id: "001", sql: "CREATE TABLE items_watch.rows (height bigint PRIMARY KEY)" }],
    points: {
      async "on-compute"(_p, b) {
        if (items.includes("chain-events")) seen.events.set(b.height, b.items.get("chain-events") as readonly ChainEvent[]);
        if (items.includes("block-parsed")) seen.parsed.set(b.height, b.items.get("block-parsed") as BlockParsed);
        if (items.includes("tx-results")) seen.results.set(b.height, b.items.get("tx-results") as readonly string[]);
      },
    },
  };
}

/** How a stored column is read back: as text, as JSON, as `0x` hex, or as an array of hex or of text. */
type ColumnRead = "text" | "json" | "hex" | "hexes" | "texts";

/** Each chain event table's columns besides `height` and `event_index`, and how each is read back. */
const CHAIN_EVENT_COLUMNS: Readonly<Record<string, Readonly<Record<string, ColumnRead>>>> = {
  extrinsics: { extrinsic_index: "text", class: "text", pays_fee: "text", ref_time: "text", proof_size: "text", error: "json" },
  contract_actions: { phase_index: "text", tx_hash: "hex", kind: "text", contract_address: "hex" },
  system_transactions: { phase_index: "text", tx_hash: "hex", body: "hex" },
  cnight_transactions: {
    phase_index: "text",
    tx_hash: "hex",
    cardano_block_hash: "hex",
    cardano_tx_index: "text",
    utxo_offset: "text",
  },
  cnight_observations: {
    phase_index: "text",
    kind: "text",
    dust_public_key: "hex",
    cardano_reward_address: "hex",
    utxo_tx_hash: "hex",
    utxo_index: "text",
  },
  authority_sets: { authorities: "hexes", weights: "texts" },
  sessions: { session_index: "text" },
  other_events: { phase: "text", phase_index: "text", pallet: "text", name: "text", fields: "json", topics: "hexes" },
};

/** The SQL that reads `column` as `read` gives it (every value as text, so both backends' drivers read it alike). */
function columnSql(column: string, read: ColumnRead): string {
  switch (read) {
    case "text":
      return `${column}::text`;
    case "json":
      return `${column}::text`;
    case "hex":
      return `encode(${column}, 'hex')`;
    case "hexes":
      return `array_to_json(ARRAY(SELECT encode(x, 'hex') FROM unnest(${column}) WITH ORDINALITY AS u(x, n) ORDER BY n))::text`;
    case "texts":
      return `array_to_json(ARRAY(SELECT x::text FROM unnest(${column}) WITH ORDINALITY AS u(x, n) ORDER BY n))::text`;
  }
}

/** A value read by `columnSql` as the scenarios write it: hex with `0x`, JSON parsed, null kept. */
function columnValue(value: unknown, read: ColumnRead): Json {
  if (value === null) return null;
  const raw = value as string;
  if (read === "hex") return `0x${raw}`;
  if (read === "hexes") return (JSON.parse(raw) as string[]).map((x) => `0x${x}`);
  if (read === "json" || read === "texts") return JSON.parse(raw) as Json;
  return raw;
}

/** A row of a chain event table: its height, event index, table and its other columns as `StoredSpec` writes them. */
export interface StoredEvent {
  readonly height: bigint;
  readonly eventIndex: number;
  readonly table: string;
  readonly row: { readonly [column: string]: Json };
}

/** Every row of the eight `core_chain_events` tables, by height and event index. */
export async function storedEvents(db: Pick<ProcessDatabase, "query">): Promise<StoredEvent[]> {
  const all: StoredEvent[] = [];
  for (const [table, columns] of Object.entries(CHAIN_EVENT_COLUMNS)) {
    const select = Object.entries(columns).map(([column, read]) => `${columnSql(column, read)} AS ${column}`);
    const rows = await db.query(
      `SELECT height::text AS height, event_index::text AS event_index, ${select.join(", ")} FROM core_chain_events.${table}`,
    );
    for (const row of rows) {
      const values = Object.fromEntries(Object.entries(columns).map(([column, read]) => [column, columnValue(row[column], read)]));
      all.push({ height: BigInt(row.height as string), eventIndex: Number(row.event_index), table, row: values });
    }
  }
  return all.sort((a, b) => (a.height < b.height ? -1 : a.height > b.height ? 1 : a.eventIndex - b.eventIndex));
}

/**
 * The chain event tables hold, for every processed height, one row per event the scenario says is stored, at the
 * event's index in its block, in the table its shape takes and with the columns it gives; the three events FR-008
 * leaves out are in no table, and a height without a `System::Events` value has no row.
 */
export async function a91Problems(db: ProcessDatabase, scenario: Scenario, through: bigint = scenario.head): Promise<string[]> {
  const problems: string[] = [];
  const stored = await storedEvents(db);
  for (let h = scenario.start; h <= through; h++) {
    const expected = (scenario.events.get(h) ?? []).flatMap((event, index) =>
      event.stored === null ? [] : [{ eventIndex: index, table: event.stored.table, row: event.stored.row }],
    );
    const got = stored.filter((row) => row.height === h).map(({ eventIndex, table, row }) => ({ eventIndex, table, row }));
    if (got.length !== expected.length) problems.push(`height ${h}: ${got.length} events stored, ${expected.length} expected`);
    const want = new Map(expected.map((event) => [event.eventIndex, text(event)]));
    for (const event of got) {
      const expect = want.get(event.eventIndex);
      if (expect === undefined) problems.push(`height ${h} event ${event.eventIndex}: stored ${text(event)}, expected nothing`);
      else if (expect !== text(event)) problems.push(`height ${h} event ${event.eventIndex}: stored ${text(event)}, expected ${expect}`);
      want.delete(event.eventIndex);
    }
    for (const [index, expect] of want) problems.push(`height ${h} event ${index}: not stored, expected ${expect}`);
  }
  const beyond = stored.filter((row) => row.height < scenario.start || row.height > through);
  if (beyond.length > 0) problems.push(`${beyond.length} events stored outside ${scenario.start}–${through}`);
  return problems;
}

/** `core_block_parsed.transactions`' rows, by height and index, read as text by either backend's driver. */
async function parsedRows(db: ProcessDatabase): Promise<Record<string, unknown>[]> {
  const parsed = await db.query(
    "SELECT height::text AS height, tx_index::text AS tx_index, encode(tx_hash, 'hex') AS tx_hash, kind, size::text AS size " +
      "FROM core_block_parsed.transactions AS t ORDER BY t.height, t.tx_index",
  );
  return parsed.map((row) => ({
    height: BigInt(row.height as string),
    tx_index: BigInt(row.tx_index as string),
    tx_hash: `0x${row.tx_hash as string}`,
    kind: row.kind,
    size: Number(row.size),
  }));
}

/** `core_block_parsed.transactions`' outcomes and placing events, by height and index. */
async function outcomeRows(db: ProcessDatabase): Promise<Record<string, unknown>[]> {
  const rows = await db.query(
    "SELECT height::text AS height, tx_index::text AS tx_index, outcome, event_index::text AS event_index, " +
      "phase_index::text AS phase_index FROM core_block_parsed.transactions AS t ORDER BY t.height, t.tx_index",
  );
  const position = (value: unknown): number | null => (value === null ? null : Number(value));
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    tx_index: BigInt(row.tx_index as string),
    outcome: row.outcome,
    event_index: position(row.event_index),
    phase_index: position(row.phase_index),
  }));
}

/**
 * `core_block_parsed.transactions` holds the scenario's transactions in their order, numbered from 0 per block, with the
 * ledger's hash, kind and size. Each was parsed exactly once: `deserialized` lists the bytes of every native
 * deserialization the ledger package made while the process ran (`Transaction.deserialize`,
 * `SystemTransaction.deserialize`), counted calls.
 */
export async function a92Problems(db: ProcessDatabase, scenario: Scenario, deserialized: readonly Uint8Array[]): Promise<string[]> {
  const problems: string[] = [];
  const want = scenario.transactions.map((t) => ({ height: t.height, tx_index: BigInt(t.index), tx_hash: hex(t.hash), kind: t.kind, size: t.bytes.length }));
  const have = await parsedRows(db);
  if (text(have) !== text(want)) problems.push(`core_block_parsed.transactions holds ${text(have)}, expected ${text(want)}`);
  for (const t of scenario.transactions) {
    const times = deserialized.filter((bytes) => hex(bytes) === hex(t.bytes)).length;
    if (times !== 1) problems.push(`transaction ${t.index} of height ${t.height} was parsed ${times} times, not once`);
  }
  const others = deserialized.filter((bytes) => !scenario.transactions.some((t) => hex(t.bytes) === hex(bytes)));
  if (others.length > 0) problems.push(`${others.length} parses of bytes that are none of the block's transactions`);
  return problems;
}

/**
 * `core_block_parsed.transactions` holds each transaction's outcome, as its chain event gives it, and, where the
 * scenario gives it, that event's index and `ApplyExtrinsic` index.
 */
export async function a93Problems(db: ProcessDatabase, scenario: Scenario): Promise<string[]> {
  const rows = await outcomeRows(db);
  const placed = (row: Record<string, unknown> | undefined, given: boolean) => {
    if (row === undefined || given) return row;
    const { event_index: _event, phase_index: _phase, ...rest } = row;
    return rest;
  };
  const have = rows.map((row, i) => placed(row, scenario.transactions[i]?.placement !== undefined));
  const want = scenario.transactions.map((t) => ({
    height: t.height,
    tx_index: BigInt(t.index),
    outcome: t.outcome,
    ...(t.placement === undefined ? {} : { event_index: t.placement.eventIndex, phase_index: t.placement.phaseIndex }),
  }));
  return text(have) === text(want) ? [] : [`core_block_parsed.transactions' outcomes are ${text(have)}, expected ${text(want)}`];
}

/** The JSON value's text, for messages. */
export const jsonText = (value: Json): string => JSON.stringify(value);
