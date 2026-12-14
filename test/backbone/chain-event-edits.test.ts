import { describe, expect } from "vitest";
import type { ChainEvent } from "../../src/backbone/core-chain-events/events.js";
import { canonicalJson } from "../../src/backbone/core-chain-events/scale-value.js";
import {
  contractActionRowOf,
  routeChainEvent,
  systemTransactionRowOf,
  txOutcomeOf,
} from "../../src/backbone/core-chain-events/shapes.js";
import { readTapeEvents, type TapeEventsBlock } from "../../tools/tape/index.js";
import { MANIFEST, tapeTest } from "../tape/real/real-tapes.js";
import { CHAIN_EVENT_EDITS, type ChainEventEditCase, editedTape } from "./chain-event-edits.js";

/**
 * The upgrade-shape edits of real tapes (`./chain-event-edits.ts`) at the level of the shape matchers, each skipped by
 * its tape's name when `UMBRADB_TAPES` does not hold it:
 * - the edited tape reads back, and only the case's blocks have other events;
 * - in those blocks, every changed event routes to `other_events`, and every other event routes as recorded;
 * - for a case whose event a module reads, the matcher that module uses refuses the changed event, where it took the
 *   recorded one;
 * - only `System::Events` answers and, with a type edit, `state_getMetadata` answers differ from the recorded tape.
 */

const nameOf = (event: ChainEvent): string => `${event.pallet}::${event.name}`;
/** An event as text: its index, phase, name, fields and topics. */
const textOf = (event: ChainEvent): string =>
  JSON.stringify([event.index, event.phase, event.extrinsicIndex, nameOf(event), canonicalJson(event.fields)]) +
  canonicalJson(event.topics);
const same = (a: TapeEventsBlock, b: TapeEventsBlock): boolean =>
  a.chainEvents.map(textOf).join("\n") === b.chainEvents.map(textOf).join("\n");

/** The matcher the module that reads `event` uses. */
function readerMatch(event: ChainEvent): object | null {
  switch (nameOf(event)) {
    case "Midnight::TxApplied":
    case "Midnight::TxPartialSuccess":
      return txOutcomeOf(event);
    case "MidnightSystem::SystemTransactionApplied":
      return systemTransactionRowOf(event);
    default:
      return contractActionRowOf(event);
  }
}

/** Each block's route of every event not named `name`. */
const otherRoutes = (block: TapeEventsBlock, name: string): (string | null)[] =>
  block.chainEvents.filter((event) => nameOf(event) !== name).map((event) => routeChainEvent(event).table);

/** An edited tape: up to 236 blocks decoded twice. */
const EDIT_MS = 300_000;

describe.runIf(MANIFEST.tapes.length > 0)(
  "upgrade-shape edits of real tapes, at the shape matchers (UMBRADB_TAPES)",
  () => {
    for (const edit of CHAIN_EVENT_EDITS) {
      tapeTest(
        edit.tape,
        `${edit.tape}: ${edit.name}`,
        async (found) => {
          const records = found.read().records;
          const out = await editedTape(records, edit);
          const recorded = await readTapeEvents(records);
          const edited = await readTapeEvents(out);
          expect(edited.map((block) => block.hash)).toEqual(recorded.map((block) => block.hash));
          const changed = edited.filter((block, index) => !same(block, recorded[index] as TapeEventsBlock));
          expect(changed.map((block) => Number(block.height))).toEqual(edit.heights);
          for (const block of changed) {
            const before = recorded.find((candidate) => candidate.hash === block.hash) as TapeEventsBlock;
            const events = block.chainEvents.filter((event) => nameOf(event) === edit.event);
            expect(events.length).toBeGreaterThan(0);
            expect(events.map((event) => routeChainEvent(event).table)).toEqual(events.map(() => edit.stored));
            expect(otherRoutes(block, edit.event)).toEqual(otherRoutes(before, edit.event));
            if (edit.reader === "stop") {
              expect(events.map(readerMatch)).toEqual(events.map(() => null));
              const was = before.chainEvents.filter((event) => nameOf(event) === edit.event);
              expect(was.map((event) => readerMatch(event) !== null)).toEqual(was.map(() => true));
            }
          }
          const methods = new Set(
            out.flatMap((record, index) =>
              JSON.stringify(record) === JSON.stringify(records[index]) ? [] : [(record as { method: string }).method],
            ),
          );
          expect([...methods].every((method) => method === "state_getStorage" || method === "state_getMetadata")).toBe(
            true,
          );
        },
        { timeoutMs: EDIT_MS },
      );
    }

    const byName = (name: string): ChainEventEditCase =>
      CHAIN_EVENT_EDITS.find((edit) => edit.name === name) as ChainEventEditCase;

    tapeTest(
      "preprod-3695265-3695285",
      "preprod-3695265-3695285: the topic, the phase and the new event are as made",
      async (found) => {
        const records = found.read().records;
        const at = async (name: string) =>
          (await readTapeEvents(await editedTape(records, byName(name)))).find((block) => block.height === 3_695_275n)
            ?.chainEvents as readonly ChainEvent[];
        const topic = (await at("a Registration with a topic")).find((event) => event.name === "Registration");
        expect(topic?.topics).toEqual([new Uint8Array(32).fill(0x7a)]);
        const phase = (await at("a Registration in another phase")).find((event) => event.name === "Registration");
        expect([phase?.phase, phase?.extrinsicIndex]).toEqual(["initialization", null]);
        const moved = (await at("an event name no typed table takes")).map((event) => event.name);
        expect(moved.slice(moved.indexOf("MappingAdded"), moved.indexOf("MappingAdded") + 2)).toEqual([
          "MappingAdded",
          "MappingMoved",
        ]);
        const third = (await at("a MappingAdded with a third UTXO shape")).find(
          (event) => event.name === "MappingAdded",
        );
        expect(Object.keys((third?.fields as { utxo_id: object }).utxo_id).sort()).toEqual([
          "index",
          "slot",
          "tx_hash",
        ]);
      },
    );
  },
);
