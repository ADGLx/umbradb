import { describe, expect } from "vitest";
import {
  type ChainEventRoute,
  NOT_STORED_EVENTS,
  routeChainEvent,
  TYPED_EVENTS,
  type TypedTable,
} from "../../src/backbone/core-chain-events/shapes.js";
import { readTapeEvents } from "../../tools/tape/chain-events.js";
import { MANIFEST, tapeTest } from "../tape/real/real-tapes.js";

/**
 * The shape matchers on every recorded tape of the manifest, each test skipped by the tape's name when `UMBRADB_TAPES`
 * does not hold it: every block's events are decoded as the sync decodes them (the runtime that built the block, chosen
 * by its `MNSV` digest from the tape's own metadata: `tools/tape/chain-events.ts`), then routed.
 *
 * - Every event whose name a typed table takes gives that table's row: real data has only the protocol's shapes, so a
 *   refusal here is a wrong matcher.
 * - `TxApplied`, `TxPartialSuccess` and `UnshieldedTokens` match their shapes and are stored nowhere as events.
 * - Every other event goes to `other_events`.
 * - The count of each name the manifest's notes list (`eventKinds`) is the count decoded.
 */

const TABLE_OF = new Map<string, TypedTable>(
  Object.entries(TYPED_EVENTS).flatMap(([table, names]) => names.map((name) => [name, table as TypedTable] as const)),
);
const NOT_STORED = new Set(NOT_STORED_EVENTS);

/** The route every event of `name` must take on real data. */
function expectedRoute(name: string): ChainEventRoute["table"] {
  return TABLE_OF.get(name) ?? (NOT_STORED.has(name) ? null : "other_events");
}

/** A whole tape decoded: up to 10,001 blocks; the budget allows a heavily loaded machine. */
const TAPE_MS = 600_000;

describe.runIf(MANIFEST.tapes.length > 0)("the shape matchers on the recorded tapes (UMBRADB_TAPES)", () => {
  for (const tape of MANIFEST.tapes) {
    tapeTest(
      tape.name,
      `${tape.name}: every typed name matches its table, the outcome events match, the counts are the manifest's`,
      async (found) => {
        const blocks = await readTapeEvents(found.read().records);
        expect(blocks.length).toBe(tape.to - tape.from + 1);
        const wrong: string[] = [];
        const counts = new Map<string, number>();
        for (const block of blocks) {
          for (const event of block.chainEvents) {
            const name = `${event.pallet}::${event.name}`;
            const route = routeChainEvent(event).table;
            if (route !== expectedRoute(name))
              wrong.push(`${block.height}#${event.index} ${name} (${event.phase}): ${route}`);
            counts.set(name, (counts.get(name) ?? 0) + 1);
          }
        }
        expect(wrong).toEqual([]);
        const listed =
          (tape.notes as { readonly eventKinds?: Readonly<Record<string, number>> } | undefined)?.eventKinds ?? {};
        for (const [kind, count] of Object.entries(listed)) {
          expect([kind, counts.get(kind.replace(".", "::")) ?? 0]).toEqual([kind, count]);
        }
      },
      { timeoutMs: TAPE_MS },
    );
  }

  tapeTest(
    "preprod-3348334-3348534",
    "preprod-3348334-3348534: block 3,348,434's four system transactions are rows under extrinsic 3",
    async (found) => {
      const blocks = await readTapeEvents(found.read().records);
      const block = blocks.find((candidate) => candidate.height === 3_348_434n);
      const rows = (block?.chainEvents ?? [])
        .map(routeChainEvent)
        .flatMap((route) => (route.table === "system_transactions" ? [route.row] : []));
      expect(rows.map((row) => [row.eventIndex, row.phaseIndex])).toEqual([
        [7, 3],
        [8, 3],
        [9, 3],
        [10, 3],
      ]);
      expect(new Set(rows.map((row) => Buffer.from(row.txHash).toString("hex"))).size).toBe(4);
    },
    { timeoutMs: TAPE_MS },
  );
});
