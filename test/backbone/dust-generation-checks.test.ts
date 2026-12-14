import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_DUST_GENERATIONS } from "../../src/backbone/core-dust-generations/core-dust-generations.js";
import { CORE_DUST_SPENDS } from "../../src/backbone/core-dust-spends/core-dust-spends.js";
import { LEDGER_EVENTS_ITEM } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { LedgerEvent } from "../../src/ledger/types.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import type { ProcessingEnd, ProcessStatus } from "../../src/runner/process.js";
import { BROKEN_AT, type BrokenDustEvent, brokenDustEvents, brokenLedgerEvent, PREPROD, unreadDustEvents } from "../ledger/dust-event-checks.js";
import { createdDirectory, cursorIn, PROCESS_BACKENDS, type ProcessDatabase } from "../runner/process-backends.js";
import { core, entryOf, startProcess, testBuild } from "../runner/process-build.js";
import { ledgerEventsAt, withEventAt } from "./dust-modules.js";

/**
 * What the ledger makes agree within a Dust event, broken, through the process on PostgreSQL and PGlite. The ledger
 * adapter reads such an event without failing (`test/ledger/dust-event-fields.test.ts`, `adapter-core.test.ts`); here a
 * stand-in for `core-ledger-state` puts it, in Preprod's block 3,349,598 with its other events as the adapter reads
 * them, in the `ledger-events` item of an in-memory block, and:
 * - with `core-dust-generations` in the set, each of the six breaks halts the process at that block with
 *   `callback-error` in `core-dust-generations`' `on-compute`, its message naming the event and the field, and nothing
 *   of the block is stored;
 * - with only `core-dust-spends`, or no Dust module, the same blocks (all six, one a height) are committed, and
 *   `core-dust-spends` stores their spends.
 * And a Dust event with a field in another form than the adapter reads, which the adapter carries with its reason
 * (one of each kind): with either Dust module, the process halts at its block with that module's `callback-error`,
 * the message giving the adapter's reason; with no Dust module, the blocks are committed.
 */

/** The height of a halting run's broken block, and the last height of every run. */
const BROKEN_HEIGHT = 2;

/** A stand-in for `core-ledger-state`: its `ledger-events` item is `eventsAt(height)` at `on-compute`. */
function ledgerEventsStandIn(eventsAt: (height: bigint) => readonly LedgerEvent[]): ModuleDeclaration {
  return {
    id: "ledger-events-stand-in",
    version: "1.0.0",
    requires: ["block-header", "ledger-version"],
    provides: [{ name: LEDGER_EVENTS_ITEM, lifetimes: ["block"] }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(_p, b, _read, out) {
        out.put(LEDGER_EVENTS_ITEM, Object.freeze([...eventsAt(b.height)]));
      },
    },
  };
}

/** Preprod's block {@link BROKEN_AT} with `broken` in place of the event it is made from. */
const brokenBlock = (broken: BrokenDustEvent): LedgerEvent[] =>
  withEventAt(ledgerEventsAt(PREPROD, BROKEN_AT), broken.source, brokenLedgerEvent(broken));

interface Run {
  readonly ended: ProcessingEnd;
  readonly status: ProcessStatus;
  readonly lines: readonly string[];
  readonly cursor: number | null;
  readonly rows: Readonly<Record<string, number>>;
}

/** Runs heights 0 to `stop` of an in-memory chain with the stand-in and `dust` as core modules, until processing ends. */
async function run(db: ProcessDatabase, eventsAt: (height: bigint) => readonly LedgerEvent[], dust: readonly ModuleDeclaration[], stop: number): Promise<Run> {
  const parts = [ledgerEventsStandIn(eventsAt), ...dust];
  const lines: string[] = [];
  const handle = startProcess({
    declarations: testBuild([], { core: parts }).declarations,
    config: { data: { entries: [core(db.setting, 0, { stop }), ...parts.map((part) => entryOf(part, 0))] } },
    source: new InMemoryBlockSource({ head: BigInt(stop) + 2n }),
    log: (line) => createdDirectory(line) || lines.push(line),
  });
  let ended: ProcessingEnd;
  let status: ProcessStatus;
  try {
    ended = await handle.ended;
    status = handle.status();
  } finally {
    await handle.stop();
  }
  const rows: Record<string, number> = {};
  for (const table of ["core_dust_generations.first_coins", "core_dust_generations.updates", "core_dust_spends.spends"]) {
    const [exists] = await db.query(`SELECT to_regclass('${table}') IS NOT NULL AS present`);
    if (exists?.present !== true) continue;
    const [counted] = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
    rows[table] = Number(counted?.n);
  }
  return { ended, status, lines, cursor: await cursorIn(db), rows };
}

describe.each(PROCESS_BACKENDS)("a Dust event that disagrees with itself, through the process on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  for (const broken of brokenDustEvents()) {
    it(`with core-dust-generations: ${broken.name} halts the process at its block, naming the event and the field`, async () => {
      const block = brokenBlock(broken);
      const halted = await run(await backend.database(), (height) => (height === BigInt(BROKEN_HEIGHT) ? block : []), [CORE_DUST_GENERATIONS], BROKEN_HEIGHT + 1);
      expect(halted.ended.kind).toBe("failed");
      expect(halted.status).toMatchObject({
        state: "halted",
        reason: { code: "callback-error", height: BigInt(BROKEN_HEIGHT), module: "core-dust-generations", point: "on-compute" },
      });
      const said = halted.lines.filter((line) => line.startsWith("processing halted (callback-error)"));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(
        `core-dust-generations: block ${BROKEN_HEIGHT}, transaction ${broken.source.txIndex}, event ${broken.source.eventIndex} (${broken.source.kind})`,
      );
      expect(said[0]).toMatch(broken.message);
      // Nothing of the block is stored: the cursor is the block before.
      expect(halted.cursor).toBe(BROKEN_HEIGHT - 1);
      expect(halted.rows).toEqual({ "core_dust_generations.first_coins": 0, "core_dust_generations.updates": 0 });
    }, 180_000);
  }

  for (const unread of unreadDustEvents()) {
    for (const dust of [CORE_DUST_GENERATIONS, CORE_DUST_SPENDS]) {
      it(`with ${dust.id}: a ${unread.name} the adapter did not read halts the process at its block, with the adapter's reason`, async () => {
        const block = withEventAt(ledgerEventsAt(PREPROD, BROKEN_AT), unread.source, unread.event);
        const halted = await run(await backend.database(), (height) => (height === BigInt(BROKEN_HEIGHT) ? block : []), [dust], BROKEN_HEIGHT + 1);
        expect(halted.ended.kind).toBe("failed");
        expect(halted.status).toMatchObject({
          state: "halted",
          reason: { code: "callback-error", height: BigInt(BROKEN_HEIGHT), module: dust.id, point: "on-compute" },
        });
        const said = halted.lines.filter((line) => line.startsWith("processing halted (callback-error)"));
        expect(said).toHaveLength(1);
        expect(said[0]).toMatch(
          `${dust.id}: block ${BROKEN_HEIGHT}, transaction ${unread.source.txIndex}, event ${unread.source.eventIndex} (${unread.source.kind}) of ledger v9: the ledger adapter did not read its Dust values`,
        );
        expect(said[0]).toMatch(unread.reason);
        expect(halted.cursor).toBe(BROKEN_HEIGHT - 1);
      }, 180_000);
    }
  }

  it("with no Dust module, the blocks whose Dust values the adapter did not read are committed", async () => {
    // Heights 1 to 3 hold the three blocks, one each.
    const blocks = unreadDustEvents().map((unread) => withEventAt(ledgerEventsAt(PREPROD, BROKEN_AT), unread.source, unread.event));
    const stop = blocks.length + 1;
    const done = await run(await backend.database(), (height) => blocks[Number(height) - 1] ?? [], [], stop);
    expect(done.ended).toEqual({ kind: "stopped", height: BigInt(stop), core: true, upgrade: null });
    expect(done.status).toMatchObject({ reason: null });
    expect(done.cursor).toBe(stop);
    expect(done.rows).toEqual({});
  }, 300_000);

  it("without core-dust-generations (core-dust-spends only, or no Dust module) the same six blocks are committed", async () => {
    // Heights 1 to 6 hold the six broken blocks, one each.
    const broken = brokenDustEvents().map(brokenBlock);
    const eventsAt = (height: bigint): readonly LedgerEvent[] => broken[Number(height) - 1] ?? [];
    const stop = broken.length + 1;
    for (const dust of [[CORE_DUST_SPENDS], []]) {
      const done = await run(await backend.database(), eventsAt, dust, stop);
      const with_ = dust.map((part) => part.id).join(", ") || "no Dust module";
      expect(done.ended, with_).toEqual({ kind: "stopped", height: BigInt(stop), core: true, upgrade: null });
      expect(done.status, with_).toMatchObject({ reason: null });
      expect(done.cursor, with_).toBe(stop);
      // Block 3,349,598 has two spends: stored at each of the six heights where core-dust-spends runs.
      expect(done.rows, with_).toEqual(dust.length === 0 ? {} : { "core_dust_spends.spends": 2 * broken.length });
    }
  }, 300_000);
});
