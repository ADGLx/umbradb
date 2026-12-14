import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { CORE_BLOCK_PARSED } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { CORE_CHAIN_EVENTS } from "../../src/backbone/core-chain-events/core-chain-events.js";
import type { ChainEvent } from "../../src/backbone/core-chain-events/events.js";
import { canonicalJson } from "../../src/backbone/core-chain-events/scale-value.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { readTapeEvents } from "../../tools/tape/chain-events.js";
import type { TapeRecord } from "../../tools/tape/index.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { type FoundTape, MANIFEST, tapeTest } from "../tape/real/real-tapes.js";
import { type StoredEvent, storedEvents } from "./chain-data-checks.js";
import type { Json } from "./chain-data-tapes.js";
import { committed, ingest } from "./ingest-harness.js";
import { devnetSettings } from "./ledger-restart.js";

/**
 * The chain event tables and the transactions' outcomes after syncing the recorded tapes, on PGlite, each test skipped
 * by its tape's name when `UMBRADB_TAPES` does not hold it. A tape from genesis is synced from 0; a mid-chain one from
 * its first height + 1 (its first block's state holds the runtime that decodes the next), after its network's genesis.
 *
 * - With `core-chain-events` alone, the eight tables hold exactly the rows written below from each block's events,
 *   decoded from the tape (`tools/tape/chain-events.ts`) and mapped column by column here: every event of a typed
 *   table's name in that table, `TxApplied`, `TxPartialSuccess` and `UnshieldedTokens` nowhere, every other event in
 *   `other_events`. On a tape from genesis the stored count of each name is the manifest's. On Preprod 3,348,434 the
 *   migration's four system transactions are under extrinsic 3. On the devnet, `contract_actions` holds its deploys,
 *   calls and maintenances, and without the parser no table has an outcome.
 * - With `core-block-parsed` too, each transaction's row has the outcome an earlier build stored for it, from the
 *   checked-in `./placements-<tape>.json` (naming the tape and the build). Its placing event is one of that build's
 *   events at its height whose name gives that outcome, its phase index that event's extrinsic index, and its events
 *   increase with the transactions. Block 0's transactions are placed by no event.
 */

const backend = PROCESS_BACKENDS.find((candidate) => candidate.kind === "pglite") as ProcessBackend;

/** A whole tape synced: up to 10,001 blocks; the budget allows a heavily loaded machine. */
const TAPE_MS = 1_800_000;

type Loose = any;
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const decimal = (value: Loose): string => `${value}`;
const json = (value: Loose): Json => JSON.parse(canonicalJson(value)) as Json;

/** `value` as JSON with every object's keys sorted, so that rows compare whatever order their columns were read in. */
const sorted = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return `${v}n`;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

const CNIGHT_KINDS: Readonly<Record<string, string>> = {
  Registration: "registration",
  Deregistration: "deregistration",
  MappingAdded: "mapping-added",
  MappingRemoved: "mapping-removed",
};
const CONTRACT_KINDS: Readonly<Record<string, string>> = {
  ContractCall: "call",
  ContractDeploy: "deploy",
  ContractMaintain: "maintain",
};
const LEFT_OUT = new Set(["Midnight::TxApplied", "Midnight::TxPartialSuccess", "Midnight::UnshieldedTokens"]);

/** Where an event of real data is stored, with its columns as `storedEvents` reads them; null when it is left out. */
function expectedOf(event: ChainEvent): Omit<StoredEvent, "height" | "eventIndex"> | null {
  const name = `${event.pallet}::${event.name}`;
  const f = event.fields as Loose;
  const phaseIndex = event.phaseIndex === null ? null : decimal(event.phaseIndex);
  if (LEFT_OUT.has(name)) return null;
  if (name === "System::ExtrinsicSuccess" || name === "System::ExtrinsicFailed") {
    const info = f.dispatch_info;
    return {
      table: "extrinsics",
      row: {
        extrinsic_index: phaseIndex,
        class: (info.class as string).toLowerCase(),
        pays_fee: decimal(info.pays_fee === "Yes"),
        ref_time: decimal(info.weight.ref_time),
        proof_size: decimal(info.weight.proof_size),
        error: name === "System::ExtrinsicFailed" ? json(f.dispatch_error) : null,
      },
    };
  }
  if (event.pallet === "Midnight" && CONTRACT_KINDS[event.name] !== undefined) {
    // The address follows its tag (`midnight:contract-address[v2]:`): its last 32 bytes.
    const address = f.contract_address as Uint8Array;
    return {
      table: "contract_actions",
      row: {
        phase_index: phaseIndex,
        tx_hash: hex(f.tx_hash),
        kind: CONTRACT_KINDS[event.name] as string,
        contract_address: hex(address.slice(-32)),
      },
    };
  }
  if (name === "MidnightSystem::SystemTransactionApplied") {
    return {
      table: "system_transactions",
      row: { phase_index: phaseIndex, tx_hash: hex(f.hash), body: hex(f.serialized_system_transaction) },
    };
  }
  if (name === "CNightObservation::SystemTransactionApplied") {
    return {
      table: "cnight_transactions",
      row: {
        phase_index: phaseIndex,
        tx_hash: hex(f.system_transaction_hash),
        cardano_block_hash: hex(f.header.block_hash),
        cardano_tx_index: decimal(f.header.tx_index_in_block),
        utxo_offset: f.header.utxo_offset === undefined ? null : decimal(f.header.utxo_offset),
      },
    };
  }
  if (event.pallet === "CNightObservation" && CNIGHT_KINDS[event.name] !== undefined) {
    const utxo =
      f.utxo_id ?? (f.utxo_tx_hash === undefined ? undefined : { tx_hash: f.utxo_tx_hash, index: f.utxo_index });
    return {
      table: "cnight_observations",
      row: {
        phase_index: phaseIndex,
        kind: CNIGHT_KINDS[event.name] as string,
        dust_public_key: hex(f.dust_public_key),
        cardano_reward_address: hex(f.cardano_reward_address),
        utxo_tx_hash: utxo === undefined ? null : hex(utxo.tx_hash),
        utxo_index: utxo === undefined ? null : decimal(utxo.index),
      },
    };
  }
  if (name === "Grandpa::NewAuthorities") {
    const set = f.authority_set as [Uint8Array, Loose][];
    return {
      table: "authority_sets",
      row: { authorities: set.map(([key]) => hex(key)), weights: set.map(([, weight]) => decimal(weight)) },
    };
  }
  if (name === "Session::NewSession") return { table: "sessions", row: { session_index: decimal(f.session_index) } };
  return {
    table: "other_events",
    row: {
      phase: event.phase,
      phase_index: phaseIndex,
      pallet: event.pallet,
      name: event.name,
      fields: json(event.fields),
      topics: event.topics.map(hex),
    },
  };
}

/** The name of a stored event, from its table and columns. */
function nameOf({ table, row }: StoredEvent): string {
  switch (table) {
    case "extrinsics":
      return row.error === null ? "System::ExtrinsicSuccess" : "System::ExtrinsicFailed";
    case "contract_actions":
      return `Midnight::${Object.entries(CONTRACT_KINDS).find(([, kind]) => kind === row.kind)?.[0]}`;
    case "system_transactions":
      return "MidnightSystem::SystemTransactionApplied";
    case "cnight_transactions":
      return "CNightObservation::SystemTransactionApplied";
    case "cnight_observations":
      return `CNightObservation::${Object.entries(CNIGHT_KINDS).find(([, kind]) => kind === row.kind)?.[0]}`;
    case "authority_sets":
      return "Grandpa::NewAuthorities";
    case "sessions":
      return "Session::NewSession";
    default:
      return `${row.pallet as string}::${row.name as string}`;
  }
}

/** The genesis hash's and header's records of `network`, as its node answered them (the network fixture's). */
function genesisRecords(network: string): TapeRecord[] {
  const fixture = JSON.parse(
    readFileSync(new URL(`../ledger/fixtures/networks/${network}.json`, import.meta.url), "utf8"),
  ) as {
    genesis: { hash: string };
    calls: TapeRecord[];
  };
  const wanted = (record: TapeRecord) =>
    "method" in record &&
    ((record.method === "chain_getBlockHash" && JSON.stringify(record.params) === "[0]") ||
      (record.method === "chain_getHeader" &&
        JSON.stringify(record.params) === JSON.stringify([fixture.genesis.hash])));
  return fixture.calls.filter(wanted);
}

/** The first height a sync of `found` processes: 0 from genesis, else the tape's first height + 1. */
const startOf = (found: FoundTape): bigint => (found.tape.from === 0 ? 0n : BigInt(found.tape.from) + 1n);

/** Syncs `found` with `core` from {@link startOf} to its last height; the database, once the process stopped. */
async function synced(found: FoundTape, core: readonly ModuleDeclaration[]): Promise<ProcessDatabase> {
  const db = await backend.database();
  const records =
    found.tape.from === 0
      ? [...found.read().records]
      : [...genesisRecords(found.tape.network), ...found.read().records];
  const settings = found.tape.network === "custom" ? devnetSettings(found) : { network: found.tape.network };
  const process = await ingest(db, records, { start: startOf(found), stop: BigInt(found.tape.to), core, settings });
  try {
    await committed(process, BigInt(found.tape.to), TAPE_MS);
  } finally {
    await process.close();
  }
  return db;
}

/** The differences between `have` and `want`, row by row (the first 20). */
function rowDifferences(have: readonly unknown[], want: readonly unknown[]): string[] {
  const differences: string[] = [];
  if (have.length !== want.length) differences.push(`${have.length} rows stored, ${want.length} expected`);
  for (let i = 0; i < Math.max(have.length, want.length) && differences.length < 20; i++) {
    if (sorted(have[i]) !== sorted(want[i]))
      differences.push(`row ${i}: stored ${sorted(have[i])}, expected ${sorted(want[i])}`);
  }
  return differences;
}

describe.runIf(MANIFEST.tapes.length > 0)(
  "the chain event tables on the recorded tapes, on PGlite (UMBRADB_TAPES)",
  () => {
    beforeAll(() => backend.start(), 180_000);
    afterAll(() => backend.stop(), 60_000);

    for (const tape of MANIFEST.tapes) {
      tapeTest(
        tape.name,
        `${tape.name}: with core-chain-events alone, every event is stored where its name and shape put it, column by column`,
        async (found) => {
          const db = await synced(found, [CORE_CHAIN_EVENTS]);
          const start = startOf(found);
          const blocks = (await readTapeEvents(found.read().records)).filter((block) => block.height >= start);
          const want = blocks.flatMap((block) =>
            block.chainEvents.flatMap((event) => {
              const expected = expectedOf(event);
              return expected === null ? [] : [{ height: block.height, eventIndex: event.index, ...expected }];
            }),
          );
          const stored = await storedEvents(db);
          expect(rowDifferences(stored, want)).toEqual([]);
          // Real data has no other shape: no name a typed table takes, and none left out, is in other_events.
          const named = (
            await db.query("SELECT DISTINCT pallet || '::' || name AS n FROM core_chain_events.other_events")
          ).map((row) => row.n);
          const typed = new Set(want.filter((row) => row.table !== "other_events").map(nameOf));
          expect(named.filter((name) => typed.has(name as string) || LEFT_OUT.has(name as string))).toEqual([]);
          const counts = new Map<string, number>();
          for (const row of stored) counts.set(nameOf(row), (counts.get(nameOf(row)) ?? 0) + 1);
          const listed =
            (tape.notes as { readonly eventKinds?: Readonly<Record<string, number>> } | undefined)?.eventKinds ?? {};
          if (tape.from === 0) {
            for (const [kind, count] of Object.entries(listed)) {
              const name = kind.replace(".", "::");
              expect([kind, counts.get(name) ?? 0]).toEqual([kind, LEFT_OUT.has(name) ? 0 : count]);
            }
          }
          if (tape.name === "preprod-3348334-3348534") {
            // The runtime migration's system transactions, deposited while extrinsic 3 applied.
            expect(
              stored
                .filter((row) => row.height === 3_348_434n && row.table === "system_transactions")
                .map((row) => [row.eventIndex, row.row.phase_index]),
            ).toEqual([
              [7, "3"],
              [8, "3"],
              [9, "3"],
              [10, "3"],
            ]);
          }
          if (tape.name === "devnet-v8-v9-0-235") {
            expect(
              ["deploy", "call", "maintain"].map(
                (kind) => stored.filter((row) => row.table === "contract_actions" && row.row.kind === kind).length,
              ),
            ).toEqual([2, 2, 2]);
            // Without core-block-parsed nothing stores an outcome.
            const outcomes = await db.query(
              "SELECT table_schema || '.' || table_name AS t FROM information_schema.columns WHERE column_name = 'outcome' " +
                "AND table_schema NOT IN ('pg_catalog', 'information_schema')",
            );
            expect(outcomes).toEqual([]);
            expect(
              await db.query(
                "SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'core_block_parsed'",
              ),
            ).toEqual([]);
          }
        },
        { timeoutMs: TAPE_MS },
      );
    }

    /** An earlier build's outcomes and placing candidates on a tape (`./placements-<tape>.json`). */
    interface Placements {
      readonly source: { readonly tape: string; readonly tapeSha256: string; readonly umbradb: string };
      readonly transactions: readonly (readonly [number, number, string])[];
      readonly events: readonly (readonly [number, number, string, number | null])[];
    }
    const OUTCOME_OF: Readonly<Record<string, string>> = {
      "Midnight::TxApplied": "success",
      "Midnight::TxPartialSuccess": "partial",
      "System::ExtrinsicFailed": "failure",
      "MidnightSystem::SystemTransactionApplied": "success",
    };

    for (const name of ["devnet-v8-v9-0-235", "preprod-0-10000", "preprod-3348334-3348534"]) {
      tapeTest(
        name,
        `${name}: with core-block-parsed, each transaction's outcome is the earlier build's, placed by an event that gives it`,
        async (found) => {
          const earlier = JSON.parse(
            readFileSync(new URL(`./placements-${name}.json`, import.meta.url), "utf8"),
          ) as Placements;
          expect(earlier.source.tapeSha256).toBe(found.tape.sha256);
          const db = await synced(found, [CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED]);
          const rows = (
            await db.query(
              "SELECT height::text AS h, tx_index, outcome, event_index, phase_index, kind FROM core_block_parsed.transactions ORDER BY height, tx_index",
            )
          ).map((row) => ({
            height: Number(row.h),
            tx: row.tx_index as number,
            outcome: row.outcome as string,
            event: row.event_index as number | null,
            phase: row.phase_index as number | null,
            kind: row.kind as string,
          }));
          expect(rows.map((row) => [row.height, row.tx, row.outcome])).toEqual(earlier.transactions);
          const events = new Map(
            earlier.events.map(([height, index, event, extrinsic]) => [`${height}#${index}`, { event, extrinsic }]),
          );
          const problems: string[] = [];
          let previous: { height: number; event: number } | null = null;
          for (const row of rows) {
            const at = `${row.height} transaction ${row.tx}`;
            if (row.height === 0) {
              if (row.event !== null || row.phase !== null)
                problems.push(`${at}: placed at ${row.event}/${row.phase}, not by no event`);
              continue;
            }
            const placing = row.event === null ? undefined : events.get(`${row.height}#${row.event}`);
            if (placing === undefined) problems.push(`${at}: event ${row.event} can place no transaction`);
            else if (OUTCOME_OF[placing.event] !== row.outcome)
              problems.push(`${at}: ${row.outcome}, and its event ${placing.event} gives ${OUTCOME_OF[placing.event]}`);
            else if (placing.extrinsic !== row.phase)
              problems.push(`${at}: phase index ${row.phase}, its event's ${placing.extrinsic}`);
            if (
              previous !== null &&
              previous.height === row.height &&
              row.event !== null &&
              row.event <= previous.event
            )
              problems.push(`${at}: event ${row.event} after ${previous.event}`);
            previous = row.event === null ? previous : { height: row.height, event: row.event };
          }
          expect(problems).toEqual([]);
          if (name === "preprod-0-10000") {
            expect(rows.filter((row) => row.height === 0).map((row) => row.outcome)).toEqual(Array(26).fill("success"));
          }
          if (name === "preprod-3348334-3348534") {
            expect(
              rows.filter((row) => row.height === 3_348_434).map((row) => [row.tx, row.kind, row.event, row.phase]),
            ).toEqual([
              [0, "system", 7, 3],
              [1, "system", 8, 3],
              [2, "system", 9, 3],
              [3, "system", 10, 3],
            ]);
          }
        },
        { timeoutMs: TAPE_MS },
      );
    }
  },
);
