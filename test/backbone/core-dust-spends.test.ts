import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CORE_DUST_SPENDS,
  CORE_DUST_SPENDS_ID,
  DUST_SPENDS_ITEM,
  DUST_SPENDS_MIGRATIONS,
  type DustSpendRow,
  dustSpendsItemOf,
  dustSpendsOf,
  SPENDS_TABLE,
  writeSpendRows,
} from "../../src/backbone/core-dust-spends/index.js";
import type { Database } from "../../src/db/api.js";
import type { DustSpend, LedgerEvent } from "../../src/ledger/types.js";
import { BACKENDS } from "../db/backends.js";
import { hex } from "../ledger/adapter-fixtures.js";
import { MAINNET, PREPROD } from "../ledger/dust-event-checks.js";
import { dustBlock, ledgerEventsAt, otherEvent, readEvent, recordingWriter } from "./dust-modules.js";

/**
 * `core-dust-spends`: each Dust spend of ledger 9 or later, from the `ledger-events` item's values (`LedgerEvent.dust`),
 * on real blocks of Preprod and Mainnet (`test/ledger/fixtures/dust-events/`):
 * - a block's rows are its spends, each at its event's place among its transaction's ledger events, with its segments
 *   and the adapter's values; a block of ledger 8 has none, and neither has a block of first coins only;
 * - a ledger 9 spend without its values or with another kind's, and one whose nullifier, commitment or position is not
 *   what `core-ledger-state` extracted, fail the block, naming it;
 * - its item at `on-compute`, its writes at `on-db-write`, its declaration;
 * - its table on PostgreSQL and PGlite: the rows read back as written, the `CHECK`s.
 * The process replays are `./dust-events-tape-devnet.test.ts`.
 */

/** The Preprod heights of every ledger 9 spend of the fixture, and Mainnet's. */
const PREPROD_HEIGHTS = [...new Set(PREPROD.events.filter((e) => e.ledger === "v9" && e.kind === "dust-spend-processed").map((e) => e.height))];
const MAINNET_HEIGHTS = [3_346_954, 3_346_958];

/** The spends the fixture holds at `height`, in chain order, as the adapter reads them. */
function expectedAt(fixture: typeof PREPROD, height: number): DustSpendRow[] {
  return fixture.events
    .filter((event) => event.height === height && event.kind === "dust-spend-processed")
    .map((event) => {
      const read = readEvent(event);
      return { ...(read.dust as DustSpend), transaction: event.txIndex, eventIndex: event.eventIndex, logicalSegment: read.logicalSegment, physicalSegment: read.physicalSegment };
    });
}

describe("core-dust-spends' rows", () => {
  it("a ledger 9 block's spends, each at the place its event is stored, with the adapter's values", () => {
    let spends = 0;
    for (const [fixture, heights] of [[PREPROD, PREPROD_HEIGHTS], [MAINNET, MAINNET_HEIGHTS]] as const) {
      for (const height of heights) {
        const rows = dustSpendsOf(dustBlock(height, ledgerEventsAt(fixture, height), "v9"));
        expect(rows, `${fixture.network} ${height}`).toEqual(expectedAt(fixture, height));
        for (const row of rows) expect(Object.isFrozen(row)).toBe(true);
        spends += rows.length;
      }
    }
    expect(spends).toBe(144 + 2);
  });

  it("a block of first coins only has none; a block of ledger 8 has none, its spends carrying no values", () => {
    expect(dustSpendsOf(dustBlock(3_348_434, ledgerEventsAt(PREPROD, 3_348_434), "v9"))).toEqual([]);
    for (const [fixture, height] of [[PREPROD, 3_348_427], [MAINNET, 3_346_138]] as const) {
      const events = ledgerEventsAt(fixture, height);
      expect(events.filter((event) => event.kind === "dust-spend-processed").length, `${height}`).toBeGreaterThan(0);
      expect(dustSpendsOf(dustBlock(height, events, "v8")), `${height}`).toEqual([]);
    }
  });

  it("fails the block for a spend without its values or with another kind's, and for each extracted field that differs", () => {
    const events = ledgerEventsAt(PREPROD, 3_349_598);
    const at = events.findIndex((event) => event.kind === "dust-spend-processed");
    const spend = events[at] as LedgerEvent;
    const firstCoin = events.find((event) => event.kind === "dust-initial-utxo") as LedgerEvent;
    const with_ = (event: LedgerEvent) => events.map((other, i) => (i === at ? event : other));
    const flipped = (bytes: Uint8Array | null) => Uint8Array.from(bytes as Uint8Array, (byte, i) => (i === 0 ? byte ^ 1 : byte));
    const cases: [LedgerEvent[], RegExp][] = [
      [with_({ ...spend, dust: null }), /\(dust-spend-processed\) of ledger v9 has no Dust values/],
      [with_({ ...spend, dust: firstCoin.dust }), /\(dust-spend-processed\) of ledger v9 has the values of a first-coin/],
      [with_({ ...spend, nullifier: flipped(spend.nullifier) }), /what core-ledger-state extracted is not its value: nullifier 0x/],
      [with_({ ...spend, nullifier: null }), /extracted is not its value: nullifier none/],
      [with_({ ...spend, commitment: flipped(spend.commitment) }), /extracted is not its value: commitment 0x/],
      [with_({ ...spend, treeIndex: null }), /extracted is not its value: treeIndex null, its commitment index \d+/],
    ];
    for (const [block, error] of cases) {
      expect(() => dustSpendsOf(dustBlock(3_349_598, block, "v9")), String(error)).toThrow(error);
      expect(() => dustSpendsOf(dustBlock(3_349_598, block, "v9"))).toThrow(new RegExp(`^${CORE_DUST_SPENDS_ID}: block 3349598`));
    }
    expect(() => dustSpendsOf(dustBlock(3_349_598, [{ ...otherEvent(0), dust: spend.dust }], "v9"))).toThrow(/only a Dust event has/);
    expect(() => dustSpendsOf(dustBlock(5, undefined, "v9"))).toThrow(/no ledger-events item core-dust-spends can read/);
  });

  it("puts its item at on-compute, frozen, and writes it in one statement at on-db-write, none for no spend", async () => {
    const points = CORE_DUST_SPENDS.points;
    const items = new Map<string, unknown>();
    await points["on-compute"]?.({} as never, dustBlock(3_349_598, ledgerEventsAt(PREPROD, 3_349_598), "v9"), {} as never, {
      put: (name, value) => items.set(name, value),
    });
    const item = items.get(DUST_SPENDS_ITEM) as readonly DustSpendRow[];
    expect(item).toEqual(expectedAt(PREPROD, 3_349_598));
    expect(Object.isFrozen(item)).toBe(true);
    const written = dustBlock(3_349_598, [], "v9", { [DUST_SPENDS_ITEM]: item });
    expect(dustSpendsItemOf(written)).toBe(item);
    const writer = recordingWriter();
    await points["on-db-write"]?.({} as never, written, writer as never, {} as never);
    expect(writer.statements.map(({ sql, params }) => [/INSERT INTO (\S+)/.exec(sql)?.[1], params[0], (params[1] as unknown[]).length])).toEqual([
      [SPENDS_TABLE, 3_349_598n, 2],
    ]);
    const empty = recordingWriter();
    await writeSpendRows(empty, 9n, []);
    expect(empty.statements).toEqual([]);
    expect(() => dustSpendsItemOf(dustBlock(4, [], "v9"))).toThrow(/no dust-spends item: core-dust-spends puts it at on-compute/);
  });

  it("is a public core module that requires ledger-events and ledger-version, provides dust-spends and cannot start mid-chain", () => {
    expect(CORE_DUST_SPENDS).toMatchObject({
      id: "core-dust-spends",
      requires: ["ledger-events", "ledger-version"],
      provides: [{ name: "dust-spends", lifetimes: ["block", "table"], table: { schema: "core_dust_spends", tables: ["spends"], kind: "append-only" } }],
      startsMidChain: false,
    });
    expect(CORE_DUST_SPENDS.migrations.map((migration) => migration.id)).toEqual(["001"]);
    expect(CORE_DUST_SPENDS.entry({ start: 0, config: {} }).id).toBe("core-dust-spends");
  });
});

const SCHEMA = `CREATE SCHEMA core_dust_spends;\n${(DUST_SPENDS_MIGRATIONS[0] as { sql: string }).sql}`;
const SPENDS_SQL = `SELECT height::text, tx_index::text, event_index::text, logical_segment::text, physical_segment::text,
  encode(nullifier, 'hex') AS nullifier, declared_time::text,
  fee::text, encode(commitment, 'hex') AS commitment, commitment_index::text FROM ${SPENDS_TABLE} t ORDER BY t.height, t.tx_index, t.event_index`;

describe.each(BACKENDS)("core-dust-spends' table on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  async function withDatabase<T>(body: (db: Database, exec: (sql: string) => Promise<void>) => Promise<T>): Promise<T> {
    const { db, exec } = await backend.database(SCHEMA);
    try {
      return await body(db, exec);
    } finally {
      await db.close();
    }
  }

  it("holds each block's spends as written, in key order", async () => {
    await withDatabase(async (db) => {
      const blocks = [...PREPROD_HEIGHTS.map((h) => [PREPROD, h] as const), ...MAINNET_HEIGHTS.map((h) => [MAINNET, h] as const)];
      const expected: Record<string, string>[] = [];
      for (const [fixture, height] of blocks) {
        const rows = dustSpendsOf(dustBlock(height, ledgerEventsAt(fixture, height), "v9"));
        await db.transaction((tx) => writeSpendRows(tx, BigInt(height), rows));
        for (const row of expectedAt(fixture, height)) {
          expected.push({
            height: String(height), tx_index: String(row.transaction), event_index: String(row.eventIndex),
            logical_segment: String(row.logicalSegment), physical_segment: String(row.physicalSegment), nullifier: hex(row.nullifier),
            declared_time: String(row.declaredTime), fee: String(row.fee), commitment: hex(row.commitment), commitment_index: String(row.commitmentIndex),
          });
        }
      }
      const stored = await db.read((read) => read.query(SPENDS_SQL));
      expect(stored).toEqual(expected.sort((a, b) => Number(a.height) - Number(b.height)));
      expect(stored).toHaveLength(146);
    });
  });

  it("refuses a value out of its range or length, and a key stored twice", async () => {
    await withDatabase(async (_db, exec) => {
      const b = (n: number) => `'\\x${"ab".repeat(n)}'`;
      const spend = (over: Record<string, string>) => {
        const values: Record<string, string> = {
          height: "5", tx_index: "0", event_index: "0", logical_segment: "0", physical_segment: "0", nullifier: b(32), declared_time: "1",
          fee: "0", commitment: b(32), commitment_index: "0", ...over,
        };
        return `INSERT INTO ${SPENDS_TABLE} (${Object.keys(values).join(", ")}) VALUES (${Object.values(values).join(", ")})`;
      };
      const refused = [
        spend({ nullifier: b(31) }), spend({ commitment: b(33) }), spend({ fee: "-1" }), spend({ fee: "340282366920938463463374607431768211456" }),
        spend({ declared_time: "-1" }), spend({ commitment_index: "-1" }), spend({ tx_index: "-1" }), spend({ nullifier: "NULL" }),
        spend({ fee: "NULL" }), spend({ logical_segment: "-1" }), spend({ physical_segment: "NULL" }),
      ];
      for (const sql of refused) await expect(exec(sql), sql).rejects.toThrow(/violates|null value/);
      await exec(spend({ fee: "340282366920938463463374607431768211455" }));
      await expect(exec(spend({}))).rejects.toThrow(/duplicate key/);
    });
  });
});
