import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_BLOCK_COMMIT_MIGRATIONS } from "../../src/backbone/core-block-commit/sql.js";
import {
  checkRecords,
  type ComputedGenerations,
  CORE_DUST_GENERATIONS,
  CORE_DUST_GENERATIONS_ID,
  coreDustGenerations,
  DUST_GENERATIONS_ITEM,
  DUST_GENERATIONS_MIGRATIONS,
  type DustGenerations,
  dustGenerationsItemOf,
  dustGenerationsOf,
  FIRST_COINS_TABLE,
  UPDATES_TABLE,
  writeGenerationRows,
} from "../../src/backbone/core-dust-generations/index.js";
import { dustSpendsOf } from "../../src/backbone/core-dust-spends/index.js";
import type { Database } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import type { DustFirstCoin, DustGenerationUpdate, LedgerEvent } from "../../src/ledger/types.js";
import { BACKENDS } from "../db/backends.js";
import { hex } from "../ledger/adapter-fixtures.js";
import { BROKEN_AT, brokenDustEvents, brokenLedgerEvent, MAINNET, placeOf, PREPROD, unreadDustEvents } from "../ledger/dust-event-checks.js";
import { dustBlock, eraRead, ledgerEventsAt, otherEvent, readEvent, recordingWriter, withEventAt } from "./dust-modules.js";

/**
 * `core-dust-generations`: each Dust first coin and generation update of ledger 9 or later, from the `ledger-events`
 * item's values (`LedgerEvent.dust`), on real blocks of Preprod and Mainnet (`test/ledger/fixtures/dust-events/`):
 * - a block's rows are its first coins and updates, each at its event's place among its transaction's ledger events,
 *   with its segments and the adapter's values; a block of ledger 8 has none, and neither has a block of spends only;
 * - a ledger 9 Dust event without its values, with another kind's, a ledger 8 or non-Dust event with values, and a
 *   first coin whose generation index is not the extracted tree index fail the block, naming it;
 * - what the ledger makes agree within an event, broken (each of the six of `brokenDustEvents`), fails the block,
 *   naming the event and the field; `core-dust-spends` reads the same block (the process runs are
 *   `./dust-generation-checks.test.ts`);
 * - a row holds what the tables store: none of the values only the checks read; an update's owner, initial nonce and
 *   Night value are checked against its first coin's (the block's own, else the stored one of its ledger era) and a
 *   first coin's `dtime` must be null, a difference halting with `dust-generation-mismatch`;
 * - its item at `on-compute`, its writes at `on-db-write`, its declaration;
 * - its tables on PostgreSQL and PGlite: the rows read back as written, the `CHECK`s, the `(generation_index, height)`
 *   indexes.
 * The process replays are `./dust-events-tape-devnet.test.ts`.
 */

/** The fixture heights with first coins or updates of ledger 9, and a block of spends only. */
const PREPROD_HEIGHTS = [3_348_434, 3_349_598, 3_349_602, 3_349_822, 3_349_837, 3_349_867];
const MAINNET_HEIGHTS = [3_346_595, 3_346_606, 3_346_896];

/**
 * The first coins and updates the fixture holds at `height`, in chain order, as the adapter reads them, each without
 * the values only the module's event checks read (a first coin keeps the `dtime` its event carried).
 */
function expectedAt(fixture: typeof PREPROD, height: number): ComputedGenerations {
  const events = fixture.events.filter((event) => event.height === height);
  const of = (kind: string) => events.filter((event) => event.kind === kind);
  const place = (event: (typeof events)[number]) => {
    const read = readEvent(event);
    return { transaction: event.txIndex, eventIndex: event.eventIndex, logicalSegment: read.logicalSegment, physicalSegment: read.physicalSegment };
  };
  return {
    firstCoins: of("dust-initial-utxo").map((event) => {
      const { seq: _seq, recordOwner: _owner, recordInitialNonce: _nonce, ...stored } = readEvent(event).dust as DustFirstCoin;
      return { ...stored, ...place(event) };
    }),
    updates: of("dust-generation-dtime-update").map((event) => {
      const { pathLength: _length, computedLeaf: _leaf, ...stored } = readEvent(event).dust as DustGenerationUpdate;
      return { ...stored, dtime: stored.dtime as bigint, ...place(event) };
    }),
  };
}

/** The item `on-compute` puts for `computed`: the first coins without their `dtime`. */
const itemOf = (computed: ComputedGenerations): DustGenerations => ({
  firstCoins: computed.firstCoins.map(({ dtime: _dtime, ...stored }) => stored),
  updates: computed.updates,
});

/** The first ledger 9 height of Preprod, where its Dust era begins. */
const PREPROD_ERA = 3_348_434;

describe("core-dust-generations' rows", () => {
  it("a ledger 9 block's first coins and updates, each at the place its event is stored, with the adapter's values", () => {
    let [firstCoins, updates] = [0, 0];
    for (const [fixture, heights] of [[PREPROD, PREPROD_HEIGHTS], [MAINNET, MAINNET_HEIGHTS]] as const) {
      for (const height of heights) {
        const rows = dustGenerationsOf(dustBlock(height, ledgerEventsAt(fixture, height), "v9"));
        expect(rows, `${fixture.network} ${height}`).toEqual(expectedAt(fixture, height));
        for (const row of [...rows.firstCoins, ...rows.updates]) expect(Object.isFrozen(row)).toBe(true);
        firstCoins += rows.firstCoins.length;
        updates += rows.updates.length;
      }
    }
    expect([firstCoins, updates]).toEqual([100 + 6 + 3, 5 + 3]);
  });

  it("a block of spends only has none; a block of ledger 8 has none, its Dust events carrying no values", () => {
    expect(dustGenerationsOf(dustBlock(3_349_606, ledgerEventsAt(PREPROD, 3_349_606), "v9"))).toEqual({ firstCoins: [], updates: [] });
    for (const [fixture, height] of [[PREPROD, 3_347_656], [MAINNET, 3_346_103]] as const) {
      const events = ledgerEventsAt(fixture, height);
      expect(events.filter((event) => event.kind === "dust-initial-utxo").length, `${height}`).toBeGreaterThan(0);
      expect(events.every((event) => event.dust === null)).toBe(true);
      expect(dustGenerationsOf(dustBlock(height, events, "v8")), `${height}`).toEqual({ firstCoins: [], updates: [] });
    }
    expect(dustGenerationsOf(dustBlock(7, [], "v9"))).toEqual({ firstCoins: [], updates: [] });
  });

  it("fails the block for a Dust event without its values or with another kind's, values where none belong, and an extracted index that differs", () => {
    const events = ledgerEventsAt(PREPROD, 3_349_598);
    const firstCoinAt = events.findIndex((event) => event.kind === "dust-initial-utxo");
    const spend = events.find((event) => event.kind === "dust-spend-processed") as LedgerEvent;
    const firstCoin = events[firstCoinAt] as LedgerEvent;
    const with_ = (event: LedgerEvent) => events.map((other, i) => (i === firstCoinAt ? event : other));
    const cases: [LedgerEvent[], string, RegExp][] = [
      [with_({ ...firstCoin, dust: null }), "v9", /transaction 0, event \d+ \(dust-initial-utxo\) of ledger v9 has no Dust values/],
      [with_({ ...firstCoin, dust: spend.dust }), "v9", /\(dust-initial-utxo\) of ledger v9 has the values of a spend/],
      [with_({ ...firstCoin, treeIndex: (firstCoin.treeIndex as bigint) + 1n }), "v9", /what core-ledger-state extracted is not its value: treeIndex \d+, its generation index \d+/],
      [[{ ...otherEvent(0), dust: firstCoin.dust }], "v9", /carries Dust values, which only a Dust event has/],
      [events, "v8", /carries Dust values, which no ledger 8 event has/],
    ];
    for (const [block, ledger, error] of cases) {
      expect(() => dustGenerationsOf(dustBlock(3_349_598, block, ledger)), String(error)).toThrow(error);
      expect(() => dustGenerationsOf(dustBlock(3_349_598, block, ledger))).toThrow(new RegExp(`^${CORE_DUST_GENERATIONS_ID}: block 3349598`));
    }
    expect(() => dustGenerationsOf(dustBlock(5, undefined, "v9"))).toThrow(/no ledger-events item core-dust-generations can read/);
    expect(() => dustGenerationsOf(dustBlock(5, [], ""))).toThrow(/no ledger-version item/);
  });

  for (const unread of unreadDustEvents()) {
    it(`fails the block for a ${unread.name} the adapter did not read, with its reason; so does core-dust-spends`, () => {
      const block = dustBlock(BROKEN_AT, withEventAt(ledgerEventsAt(PREPROD, BROKEN_AT), unread.source, unread.event), "v9");
      for (const [id, rowsOf] of [
        [CORE_DUST_GENERATIONS_ID, dustGenerationsOf],
        ["core-dust-spends", dustSpendsOf],
      ] as const) {
        const at = `^${id}: block ${BROKEN_AT}, transaction ${unread.source.txIndex}, event ${unread.source.eventIndex} `;
        expect(() => rowsOf(block), id).toThrow(new RegExp(`${at}\\(${unread.source.kind}\\) of ledger v9: the ledger adapter did not read its Dust values: `));
        expect(() => rowsOf(block), id).toThrow(unread.reason);
      }
    });
  }

  for (const broken of brokenDustEvents()) {
    it(`fails the block for ${broken.name}, naming the event and the field; core-dust-spends reads the same block`, () => {
      const events = withEventAt(ledgerEventsAt(PREPROD, BROKEN_AT), broken.source, brokenLedgerEvent(broken));
      const block = dustBlock(BROKEN_AT, events, "v9");
      const at = `^core-dust-generations: block ${BROKEN_AT}, transaction ${broken.source.txIndex}, event ${broken.source.eventIndex} `;
      expect(() => dustGenerationsOf(block)).toThrow(new RegExp(`${at}\\(${broken.source.kind}\\): the event disagrees with itself: `));
      expect(() => dustGenerationsOf(block)).toThrow(broken.message);
      // A server without core-dust-generations: the spends of the same block are read as they are.
      expect(dustSpendsOf(block)).toEqual(dustSpendsOf(dustBlock(BROKEN_AT, ledgerEventsAt(PREPROD, BROKEN_AT), "v9")));
      expect(dustSpendsOf(block)).toHaveLength(2);
    });
  }

  it("lists every disagreement of an event, and stores no value only the check reads", () => {
    // The first coin with its record's owner changed, and then its record's nonce and its seq too.
    const owner = brokenDustEvents()[0] as ReturnType<typeof brokenDustEvents>[number];
    const coin = brokenLedgerEvent(owner);
    const all = { ...coin, dust: { ...(coin.dust as DustFirstCoin), recordInitialNonce: new Uint8Array(32), seq: 1 } };
    expect(() => dustGenerationsOf(dustBlock(BROKEN_AT, withEventAt(ledgerEventsAt(PREPROD, BROKEN_AT), owner.source, all), "v9"))).toThrow(
      /generation\.owner is not its output's owner; generation\.nonce is not its output's backingNight; output\.seq is not 0: 1$/,
    );
    const rows = dustGenerationsOf(dustBlock(BROKEN_AT, ledgerEventsAt(PREPROD, BROKEN_AT), "v9"));
    for (const row of rows.firstCoins) expect(Object.keys(row).filter((key) => ["seq", "recordOwner", "recordInitialNonce"].includes(key))).toEqual([]);
    for (const row of rows.updates) {
      expect(Object.keys(row).filter((key) => ["pathLength", "computedLeaf"].includes(key))).toEqual([]);
      expect(typeof row.dtime).toBe("bigint");
    }
  });

  it("puts its item at on-compute, frozen, and writes each list in one statement at on-db-write, none for an empty one", async () => {
    const points = CORE_DUST_GENERATIONS.points;
    const items = new Map<string, unknown>();
    const block = dustBlock(3_349_598, ledgerEventsAt(PREPROD, 3_349_598), "v9");
    await points["on-compute"]?.({} as never, block, eraRead(PREPROD, PREPROD_ERA, 3_349_598) as never, { put: (name, value) => items.set(name, value) });
    const item = items.get(DUST_GENERATIONS_ITEM) as DustGenerations;
    expect(item).toEqual(itemOf(expectedAt(PREPROD, 3_349_598)));
    for (const coin of item.firstCoins) expect(Object.keys(coin)).not.toContain("dtime");
    expect([Object.isFrozen(item), Object.isFrozen(item.firstCoins), Object.isFrozen(item.updates)]).toEqual([true, true, true]);
    const written = dustBlock(3_349_598, [], "v9", { [DUST_GENERATIONS_ITEM]: item });
    expect(dustGenerationsItemOf(written)).toBe(item);
    const writer = recordingWriter();
    await points["on-db-write"]?.({} as never, written, writer as never, {} as never);
    expect(writer.statements.map(({ sql }) => /INSERT INTO (\S+)/.exec(sql)?.[1])).toEqual([FIRST_COINS_TABLE, UPDATES_TABLE]);
    expect(writer.statements.map(({ params }) => [params[0], (params[1] as unknown[]).length])).toEqual([[3_349_598n, 1], [3_349_598n, 2]]);
    const empty = recordingWriter();
    await writeGenerationRows(empty, 9n, { firstCoins: [], updates: [] });
    await writeGenerationRows(empty, 9n, { firstCoins: item.firstCoins, updates: [] });
    expect(empty.statements.map(({ sql }) => /INSERT INTO (\S+)/.exec(sql)?.[1])).toEqual([FIRST_COINS_TABLE]);
    expect(() => dustGenerationsItemOf(dustBlock(4, [], "v9"))).toThrow(/no dust-generations item: core-dust-generations puts it at on-compute/);
  });

  it("is a public core module that requires ledger-events, ledger-version and blocks, provides dust-generations and cannot start mid-chain", () => {
    expect(CORE_DUST_GENERATIONS).toMatchObject({
      id: "core-dust-generations",
      requires: ["ledger-events", "ledger-version", "blocks"],
      provides: [{ name: "dust-generations", lifetimes: ["block", "table"], table: { schema: "core_dust_generations", tables: ["first_coins", "updates"], kind: "append-only" } }],
      startsMidChain: false,
    });
    expect(CORE_DUST_GENERATIONS.migrations.map((migration) => migration.id)).toEqual(["001"]);
    expect(CORE_DUST_GENERATIONS.entry({ start: 0, config: {} }).id).toBe("core-dust-generations");
  });
});

describe("core-dust-generations' check of what its tables leave out (dust-generation-mismatch)", () => {
  const HEIGHT = 3_349_598;
  const other = (bytes: Uint8Array) => Uint8Array.from(bytes, (b, i) => (i === 0 ? b ^ 1 : b));

  /** `on-compute` of the module with `rowsOf` on the fixture block, read as the chain stored it: the error it throws. */
  async function failureOf(rowsOf: (computed: ComputedGenerations) => ComputedGenerations): Promise<UmbraError | undefined> {
    const module = coreDustGenerations({ rowsOf: () => rowsOf(expectedAt(PREPROD, HEIGHT)) });
    const block = dustBlock(HEIGHT, ledgerEventsAt(PREPROD, HEIGHT), "v9");
    try {
      await module.points["on-compute"]?.({} as never, block, eraRead(PREPROD, PREPROD_ERA, HEIGHT) as never, { put: () => undefined });
    } catch (error) {
      if (error instanceof UmbraError) return error;
      throw error;
    }
    return undefined;
  }

  it("takes the block as the chain made it: each update's first coin, stored in its era, has its owner, nonce and Night value", async () => {
    const computed = expectedAt(PREPROD, HEIGHT);
    expect(computed.updates.length).toBeGreaterThan(0);
    expect(await failureOf((c) => c)).toBeUndefined();
  });

  for (const [field, change] of [
    ["owner", (u: ComputedGenerations["updates"][number]) => ({ ...u, owner: other(u.owner) })],
    ["initial nonce", (u: ComputedGenerations["updates"][number]) => ({ ...u, initialNonce: other(u.initialNonce) })],
    ["Night value", (u: ComputedGenerations["updates"][number]) => ({ ...u, nightValue: u.nightValue + 1n })],
  ] as const) {
    it(`halts an update whose ${field} is not its first coin's, naming the event and the field`, async () => {
      const error = await failureOf((c) => ({ ...c, updates: c.updates.map((u, i) => (i === 0 ? change(u) : u)) }));
      const update = expectedAt(PREPROD, HEIGHT).updates[0]!;
      expect(error?.code).toBe("dust-generation-mismatch");
      expect(error?.message).toMatch(
        new RegExp(
          `^core-dust-generations: block ${HEIGHT}, transaction ${update.transaction}, event ${update.eventIndex} \\(dust-generation-dtime-update\\): ` +
            `the update of generation index ${update.generationIndex} is not its first coin's record: ${field} `,
        ),
      );
      expect(error?.details).toMatchObject({ module: "core-dust-generations", height: BigInt(HEIGHT), generationIndex: update.generationIndex });
    });
  }

  it("halts an update with no first coin in its ledger era", async () => {
    const error = await failureOf((c) => ({ ...c, updates: c.updates.map((u, i) => (i === 0 ? { ...u, generationIndex: 999_999_999n } : u)) }));
    expect(error?.code).toBe("dust-generation-mismatch");
    expect(error?.message).toMatch(/: no first coin of generation index 999999999 is in its ledger era$/);
  });

  it("halts a first coin whose dtime is set: the ledger creates every record with its Night unspent", async () => {
    const error = await failureOf((c) => ({ ...c, firstCoins: c.firstCoins.map((coin, i) => (i === 0 ? { ...coin, dtime: 1_800_000_000n } : coin)) }));
    expect(error?.code).toBe("dust-generation-mismatch");
    expect(error?.message).toMatch(/\(dust-initial-utxo\): the first coin of generation index \d+ has dtime 1800000000, not the unspent Night's$/);
  });

  it("finds an update's first coin among the block's own first coins before the stored ones", () => {
    const computed = expectedAt(PREPROD, HEIGHT);
    const coin = computed.firstCoins[0]!;
    const update = { ...computed.updates[0]!, generationIndex: coin.generationIndex, owner: coin.owner, initialNonce: coin.initialNonce, nightValue: coin.nightValue };
    // No stored first coin at all: the block's own is the one.
    expect(() => checkRecords(BigInt(HEIGHT), { firstCoins: [coin], updates: [update] }, new Map())).not.toThrow();
    expect(() => checkRecords(BigInt(HEIGHT), { firstCoins: [coin], updates: [{ ...update, owner: other(update.owner) }] }, new Map())).toThrow(
      /is not its first coin's record: owner /,
    );
    // A stored first coin of another index does not stand in for it.
    const stored = new Map([[coin.generationIndex + 1n, { owner: coin.owner, initialNonce: coin.initialNonce, nightValue: coin.nightValue }]]);
    expect(() => checkRecords(BigInt(HEIGHT), { firstCoins: [], updates: [update] }, stored)).toThrow(/no first coin of generation index/);
  });
});

describe.each(BACKENDS)("core-dust-generations' era-bound check on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const ERA_SCHEMA = [
    "CREATE SCHEMA core_block_commit;",
    ...CORE_BLOCK_COMMIT_MIGRATIONS.map((m) => m.sql),
    "CREATE SCHEMA core_dust_generations;",
    ...DUST_GENERATIONS_MIGRATIONS.map((m) => m.sql),
  ].join("\n");
  const key = (n: number) => new Uint8Array(32).fill(n);
  const update = (generationIndex: bigint, owner: Uint8Array, eventIndex: number) => ({
    kind: "generation-update" as const,
    transaction: 0,
    eventIndex,
    logicalSegment: 0,
    physicalSegment: 0,
    generationIndex,
    dtime: 1_800_000_000n,
    nightValue: 7n,
    owner,
    initialNonce: key(9),
    generationLeaf: key(8),
  });

  it("finds an update's first coin only from its ledger era's first height: a coin of the same index before it is another era's", async () => {
    const { db } = await backend.database(ERA_SCHEMA);
    try {
      await db.transaction(async (tx) => {
        for (let h = 0; h <= 11; h++) {
          await tx.execute("INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, now())", [BigInt(h), key(100 + h)]);
        }
        // Ledger 8 to 9 at height 10: the Dust state starts from empty, the generation indexes from 0.
        await tx.execute("INSERT INTO core_block_commit.runtimes (height, spec_version, ledger_version) VALUES (0, 1, 'v8'), (10, 2, 'v9')");
        const coin = (height: number, index: number, owner: Uint8Array) =>
          tx.execute(
            `INSERT INTO ${FIRST_COINS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment, initial_value, owner, nonce,
               initial_nonce, creation_time, commitment_index, commitment, generation_index, night_value, generation_leaf)
             VALUES ($1, 0, $2, 0, 0, 1, $3, $4, $5, 1, $6, $4, $6, 7, $4)`,
            [BigInt(height), index, owner, key(1), key(9), BigInt(index)],
          );
        // Index 0 of the earlier era (a row no chain would hold today, standing for a later fork that empties the state).
        await coin(5, 0, key(2));
        await coin(10, 1, key(3));
      });
      const at12 = async (updates: ReturnType<typeof update>[]) => {
        const module = coreDustGenerations({ rowsOf: () => ({ firstCoins: [], updates }) });
        try {
          await db.read((read) => module.points["on-compute"]!({} as never, dustBlock(12, [], "v9"), read as never, { put: () => undefined }));
          return undefined;
        } catch (error) {
          return error as UmbraError;
        }
      };
      expect(await at12([update(1n, key(3), 0)])).toBeUndefined();
      const error = await at12([update(1n, key(3), 0), update(0n, key(2), 1)]);
      expect(error?.code).toBe("dust-generation-mismatch");
      expect(error?.message).toMatch(/block 12, transaction 0, event 1 \(dust-generation-dtime-update\): no first coin of generation index 0 is in its ledger era$/);
    } finally {
      await db.close();
    }
  });
});

const SCHEMA = `CREATE SCHEMA core_dust_generations;\n${(DUST_GENERATIONS_MIGRATIONS[0] as { sql: string }).sql}`;

const FIRST_COINS_SQL = `SELECT height::text, tx_index::text, event_index::text, logical_segment::text, physical_segment::text,
  initial_value::text, encode(owner, 'hex') AS owner, encode(nonce, 'hex') AS nonce, encode(initial_nonce, 'hex') AS initial_nonce,
  creation_time::text, commitment_index::text, encode(commitment, 'hex') AS commitment, generation_index::text, night_value::text,
  encode(generation_leaf, 'hex') AS generation_leaf FROM ${FIRST_COINS_TABLE} t ORDER BY t.height, t.tx_index, t.event_index`;
const UPDATES_SQL = `SELECT height::text, tx_index::text, event_index::text, logical_segment::text, physical_segment::text,
  generation_index::text, dtime::text, encode(generation_leaf, 'hex') AS generation_leaf
  FROM ${UPDATES_TABLE} t ORDER BY t.height, t.tx_index, t.event_index`;

/** The rows the tables should hold for `blocks`, as the queries above give them. */
function expectedRows(blocks: readonly [typeof PREPROD, number][]) {
  const text = (value: bigint | null) => (value === null ? null : String(value));
  const firstCoins: Record<string, string | null>[] = [];
  const updates: Record<string, string | null>[] = [];
  for (const [fixture, height] of blocks) {
    const { firstCoins: coins, updates: changed } = expectedAt(fixture, height);
    for (const c of coins) {
      firstCoins.push({
        height: String(height), tx_index: String(c.transaction), event_index: String(c.eventIndex),
        logical_segment: String(c.logicalSegment), physical_segment: String(c.physicalSegment), initial_value: text(c.initialValue),
        owner: hex(c.owner), nonce: hex(c.nonce), initial_nonce: hex(c.initialNonce), creation_time: text(c.creationTime),
        commitment_index: text(c.commitmentIndex), commitment: hex(c.commitment), generation_index: text(c.generationIndex),
        night_value: text(c.nightValue), generation_leaf: hex(c.generationLeaf),
      });
    }
    for (const u of changed) {
      updates.push({
        height: String(height), tx_index: String(u.transaction), event_index: String(u.eventIndex),
        logical_segment: String(u.logicalSegment), physical_segment: String(u.physicalSegment), generation_index: text(u.generationIndex),
        dtime: text(u.dtime), generation_leaf: hex(u.generationLeaf),
      });
    }
  }
  return { firstCoins, updates };
}

describe.each(BACKENDS)("core-dust-generations' tables on $name", (backend) => {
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

  it("holds each block's rows as written, the first coins' and the updates', in key order", async () => {
    const blocks: [typeof PREPROD, number][] = [...PREPROD_HEIGHTS.map((h) => [PREPROD, h] as [typeof PREPROD, number]), ...MAINNET_HEIGHTS.map((h) => [MAINNET, h] as [typeof PREPROD, number])];
    await withDatabase(async (db) => {
      for (const [fixture, height] of blocks) {
        const rows = itemOf(dustGenerationsOf(dustBlock(height, ledgerEventsAt(fixture, height), "v9")));
        await db.transaction((tx) => writeGenerationRows(tx, BigInt(height), rows));
      }
      const firstCoins = await db.read((read) => read.query(FIRST_COINS_SQL));
      const updates = await db.read((read) => read.query(UPDATES_SQL));
      const expected = expectedRows([...blocks].sort((a, b) => a[1] - b[1]));
      expect(firstCoins).toEqual(expected.firstCoins);
      expect(updates).toEqual(expected.updates);
      expect([firstCoins.length, updates.length]).toEqual([109, 8]);
    });
  });

  it("refuses a value out of its range or length, and a key stored twice", async () => {
    await withDatabase(async (_db, exec) => {
      const b = (n: number) => `'\\x${"ab".repeat(n)}'`;
      const coin = (over: Record<string, string>) => {
        const values: Record<string, string> = {
          height: "5", tx_index: "0", event_index: "0", logical_segment: "0", physical_segment: "0", initial_value: "0", owner: b(32),
          nonce: b(32), initial_nonce: b(32), creation_time: "1", commitment_index: "0", commitment: b(32), generation_index: "0",
          night_value: "1", generation_leaf: b(32), ...over,
        };
        return `INSERT INTO ${FIRST_COINS_TABLE} (${Object.keys(values).join(", ")}) VALUES (${Object.values(values).join(", ")})`;
      };
      const update = (over: Record<string, string>) => {
        const values: Record<string, string> = {
          height: "5", tx_index: "0", event_index: "0", logical_segment: "0", physical_segment: "0", generation_index: "0", dtime: "1",
          generation_leaf: b(32), ...over,
        };
        return `INSERT INTO ${UPDATES_TABLE} (${Object.keys(values).join(", ")}) VALUES (${Object.values(values).join(", ")})`;
      };
      const refused = [
        coin({ owner: b(31) }), coin({ nonce: b(33) }), coin({ initial_nonce: b(31) }), coin({ commitment: b(31) }),
        coin({ generation_leaf: b(33) }), coin({ initial_value: "-1" }), coin({ night_value: "340282366920938463463374607431768211456" }),
        coin({ creation_time: "-1" }), coin({ commitment_index: "-1" }), coin({ generation_index: "-1" }),
        coin({ height: "-1" }), coin({ owner: "NULL" }), coin({ logical_segment: "-1" }), coin({ physical_segment: "-1" }),
        update({ dtime: "NULL" }), update({ dtime: "-1" }), update({ generation_leaf: b(31) }), update({ generation_index: "-1" }),
        update({ logical_segment: "-1" }), update({ physical_segment: "NULL" }),
        // The columns the tables no longer have.
        coin({ dtime: "1" }), update({ owner: b(32) }), update({ initial_nonce: b(32) }), update({ night_value: "1" }),
      ];
      for (const sql of refused) await expect(exec(sql), sql).rejects.toThrow(/violates|null value|does not exist/);
      // The bounds themselves are accepted; the same key again is not.
      await exec(coin({ night_value: "340282366920938463463374607431768211455", initial_value: "340282366920938463463374607431768211455" }));
      await exec(coin({ event_index: "1" }));
      await exec(update({}));
      await expect(exec(coin({}))).rejects.toThrow(/duplicate key/);
      await expect(exec(update({}))).rejects.toThrow(/duplicate key/);
    });
  });

  it("indexes both tables by (generation_index, height)", async () => {
    await withDatabase(async (db) => {
      const indexes = await db.read((read) =>
        read.query(`SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = 'core_dust_generations' AND indexname LIKE '%_by_generation' ORDER BY tablename`),
      );
      expect(indexes.map((row) => [row.tablename, /\((.*)\)$/.exec(row.indexdef as string)?.[1]])).toEqual([
        ["first_coins", "generation_index, height"],
        ["updates", "generation_index, height"],
      ]);
    });
  });
});

it("the fixtures' places are the stored ones (sanity of the blocks these tests build)", () => {
  for (const [fixture, height] of [[PREPROD, 3_349_611], [MAINNET, 3_346_138]] as const) {
    const events = ledgerEventsAt(fixture, height);
    const stored = fixture.events.filter((event) => event.height === height).map((event) => placeOf(fixture.network, event));
    const numbers = new Map<number, number>();
    const built = events.flatMap((event) => {
      const index = numbers.get(event.transaction) ?? 0;
      numbers.set(event.transaction, index + 1);
      return event.kind === "zswap-input" ? [] : [placeOf(fixture.network, { height, txIndex: event.transaction, eventIndex: index })];
    });
    expect(built).toEqual(stored);
  }
});
