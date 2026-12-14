import { afterAll, beforeAll, describe, expect } from "vitest";
import { CORE_BLOCK_PARSED } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { CORE_CHAIN_EVENTS } from "../../src/backbone/core-chain-events/core-chain-events.js";
import { CORE_CONTRACT_STATES } from "../../src/backbone/core-contract-states/core-contract-states.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { readTapeEvents } from "../../tools/tape/chain-events.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { MANIFEST, tapeTest } from "../tape/real/real-tapes.js";
import { storedEvents } from "./chain-data-checks.js";
import { CHAIN_EVENT_EDITS, editedTape } from "./chain-event-edits.js";
import {
  expectedOf,
  nameOf,
  otherRowOf,
  rowDifferences,
  startOf,
  synced,
  TAPE_MS,
  tapeProcess,
  tapeRecords,
} from "./chain-tables-real.js";
import { until } from "./ingest-harness.js";
import { LEDGER_CORE } from "./ledger-restart.js";

/**
 * A runtime upgrade's event shapes, synced: each case of `./chain-event-edits.ts` (a recorded tape whose events were
 * re-encoded with a changed shape, a new name, a topic or another phase) through the real process on PGlite, skipped
 * by its tape's name when `UMBRADB_TAPES` does not hold it.
 * - Storage never stops: with `core-chain-events` alone the sync commits the tape's last block, and the eight tables
 *   hold exactly what they would hold for the recorded events, except that every changed event is in `other_events`
 *   with its name, fields and topics as decoded.
 * - A module that reads the changed event's fields halts at the first changed block with `chain-event-shape`, whose
 *   details name the height, the first changed event's index and its name, and commits nothing from that block on: the
 *   parser for `TxApplied`, `TxPartialSuccess` and `SystemTransactionApplied`, `core-ledger-state` (with
 *   `core-contract-states` on) for `ContractMaintain`.
 * - Where no module reads the changed fields, the parser commits the tape too.
 */

const backend = PROCESS_BACKENDS.find((candidate) => candidate.kind === "pglite") as ProcessBackend;

/** The module that reads an event's fields, the modules it runs with, and the point it reads them at. */
interface Reader {
  readonly module: string;
  readonly core: readonly ModuleDeclaration[];
  readonly point: string;
}
const PARSER: Reader = { module: "core-block-parsed", core: [CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED], point: "on-parse" };
const LEDGER: Reader = {
  module: "core-ledger-state",
  core: [...LEDGER_CORE, CORE_CONTRACT_STATES],
  point: "on-compute",
};
const READERS: Readonly<Record<string, Reader>> = {
  "Midnight::TxApplied": PARSER,
  "Midnight::TxPartialSuccess": PARSER,
  "MidnightSystem::SystemTransactionApplied": PARSER,
  "Midnight::ContractMaintain": LEDGER,
};

/** The first error with a code on `error`'s chain of causes (the runner wraps a callback's failure), or undefined. */
function codedCause(error: unknown): { code: string; details: unknown } | undefined {
  for (let at = error; at instanceof Error; at = at.cause) {
    if (typeof (at as { code?: unknown }).code === "string") return at as unknown as { code: string; details: unknown };
  }
  return undefined;
}

/** The highest height `db` committed, or null. */
async function lastCommitted(db: ProcessDatabase): Promise<bigint | null> {
  const [row] = await db.query("SELECT max(height)::text AS h FROM core_block_commit.blocks");
  return row?.h === null || row?.h === undefined ? null : BigInt(row.h as string);
}

describe.runIf(MANIFEST.tapes.length > 0)(
  "a runtime upgrade's event shapes on edited recorded tapes, synced on PGlite (UMBRADB_TAPES)",
  () => {
    beforeAll(() => backend.start(), 180_000);
    afterAll(() => backend.stop(), 60_000);

    for (const edit of CHAIN_EVENT_EDITS) {
      const reader = edit.reader === "stop" ? (READERS[edit.event] as Reader) : PARSER;
      const outcome =
        edit.reader === "stop"
          ? `${reader.module} halts with chain-event-shape at its first block`
          : "the parser commits too";
      tapeTest(
        edit.tape,
        `${edit.tape}: ${edit.name}: storage puts it in other_events and commits; ${outcome}`,
        async (found) => {
          expect(reader).toBeDefined();
          const edited = await editedTape(found.read().records, edit);
          const records = tapeRecords(found, edited);
          const start = startOf(found);
          const changedAt = new Set(edit.heights.map(BigInt));
          const blocks = (await readTapeEvents(edited)).filter((block) => block.height >= start);
          const want = blocks.flatMap((block) =>
            block.chainEvents.flatMap((event) => {
              const changed = changedAt.has(block.height) && `${event.pallet}::${event.name}` === edit.event;
              const expected = changed ? otherRowOf(event) : expectedOf(event);
              return expected === null ? [] : [{ height: block.height, eventIndex: event.index, ...expected }];
            }),
          );
          const moved = want.filter((row) => changedAt.has(row.height) && nameOf(row) === edit.event);
          expect(moved.length).toBeGreaterThan(0);
          expect(new Set(moved.map((row) => row.table))).toEqual(new Set([edit.stored]));

          const storage = await backend.database();
          await synced(storage, found, [CORE_CHAIN_EVENTS], records);
          expect(rowDifferences(await storedEvents(storage), want)).toEqual([]);

          const db = await backend.database();
          if (edit.reader === "none") {
            await synced(db, found, reader.core, records);
            const [parsed] = await db.query("SELECT count(*)::int AS n FROM core_block_parsed.transactions");
            expect(parsed?.n).toBeGreaterThan(0);
            return;
          }
          const first = edit.heights.map(BigInt).reduce((a, b) => (a < b ? a : b));
          const process = await tapeProcess(db, found, reader.core, records);
          let status: ReturnType<typeof process.handle.status>;
          try {
            await until(process, () => process.handle.status().state === "halted", "a halt", TAPE_MS);
            status = process.handle.status();
          } finally {
            await process.close();
          }
          expect(status).toMatchObject({
            state: "halted",
            reason: { code: "chain-event-shape", height: first, module: reader.module, point: reader.point },
          });
          const firstChanged = blocks
            .find((block) => block.height === first)
            ?.chainEvents.find((event) => `${event.pallet}::${event.name}` === edit.event);
          const ended = status.ended as { readonly kind: string; readonly error?: unknown } | null;
          expect(ended?.kind).toBe("failed");
          expect(codedCause(ended?.error)).toMatchObject({
            code: "chain-event-shape",
            details: { height: first, eventIndex: firstChanged?.index, event: edit.event },
          });
          expect(firstChanged).toBeDefined();
          const refusal = new RegExp(
            `block ${first}: event \\d+, ${edit.event}, does not have the shape the protocol defines`,
          );
          expect(process.lines.some((line) => refusal.test(line))).toBe(true);
          const last = await lastCommitted(db);
          expect(last === null || last < first).toBe(true);
        },
        { timeoutMs: TAPE_MS },
      );
    }
  },
);
