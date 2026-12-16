import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { CORE_BLOCK_PARSED } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { CORE_CHAIN_EVENTS } from "../../src/backbone/core-chain-events/core-chain-events.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { readTapeEvents } from "../../tools/tape/chain-events.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { type FoundTape, MANIFEST, tapeTest } from "../tape/real/real-tapes.js";
import { storedEvents } from "./chain-data-checks.js";
import { expectedOf, LEFT_OUT, nameOf, rowDifferences, startOf, synced, TAPE_MS } from "./chain-tables-real.js";

/**
 * The chain event tables and the transactions' outcomes after syncing the recorded tapes, on PGlite, each test skipped
 * by its tape's name when `UMBRADB_TAPES` does not hold it (the sync and the column mapping: `./chain-tables-real.ts`).
 *
 * - With `core-chain-events` alone, the eight tables hold exactly the rows written from each block's events, decoded
 *   from the tape (`tools/tape/chain-events.ts`) and mapped column by column in the test: every event of a typed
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

/** The database after `found` was synced with `core` (see `./chain-tables-real.ts`). */
async function tapeDatabase(found: FoundTape, core: readonly ModuleDeclaration[]) {
  const db = await backend.database();
  await synced(db, found, core);
  return db;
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
          const db = await tapeDatabase(found, [CORE_CHAIN_EVENTS]);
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
          const db = await tapeDatabase(found, [CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED]);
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
