import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DUST_GENERATIONS_MIGRATIONS,
  dustGenerationsOf,
  writeGenerationRows,
} from "../../src/backbone/core-dust-generations/index.js";
import { DUST_SPENDS_MIGRATIONS, dustSpendsOf, writeSpendRows } from "../../src/backbone/core-dust-spends/index.js";
import { BACKENDS } from "../db/backends.js";
import { fromHex, RAW } from "../ledger/adapter-fixtures.js";
import { type DustFixture, element, FIXTURES, placeOf, REFERENCE, treeRoot } from "../ledger/dust-event-checks.js";
import { dustBlock, ledgerEventsAt, readEvent } from "./dust-modules.js";

/**
 * What the two Dust modules store for the real blocks of Preprod and Mainnet across the fork from ledger 8 to 9
 * (`test/ledger/fixtures/dust-events/`), on PostgreSQL and PGlite: every fixture block, of either ledger, goes
 * through both modules' rows and writes, and then the stored rows are checked:
 * - none at a height of ledger 8;
 * - each row's logical and physical segments are its event's source, and they differ in some rows;
 * - every stored field equals the independent decoder's value for the same event (`reference.json`), field by field; a
 *   first coin's record has no spent time there; an update's owner, initial nonce and Night value, which its row no
 *   longer stores, are the stored first coin's of its generation index, where the fixture holds that first coin;
 * - where the fixture holds the whole era up to a stored state: the stored first coins and spends are as many as the
 *   state's first free commitment position, the first coins as many as its first free generation index, and the
 *   roots the stored rows make are the state's; at Mainnet's single blocks after that, positions continue from the
 *   state before the block;
 * - the two backends store the same rows.
 */

const SCHEMA = [
  "CREATE SCHEMA core_dust_generations;",
  (DUST_GENERATIONS_MIGRATIONS[0] as { sql: string }).sql,
  "CREATE SCHEMA core_dust_spends;",
  (DUST_SPENDS_MIGRATIONS[0] as { sql: string }).sql,
].join("\n");

type Row = Record<string, string | null>;

const KEY = "height::text, tx_index::text, event_index::text, logical_segment::text, physical_segment::text";
const SQL = {
  spends: `SELECT ${KEY}, encode(nullifier, 'hex') AS nullifier, declared_time::text, fee::text, encode(commitment, 'hex') AS commitment,
    commitment_index::text FROM core_dust_spends.spends t ORDER BY t.height, t.tx_index, t.event_index`,
  firstCoins: `SELECT ${KEY}, initial_value::text, encode(owner, 'hex') AS owner, encode(nonce, 'hex') AS nonce,
    encode(initial_nonce, 'hex') AS initial_nonce, creation_time::text, commitment_index::text, encode(commitment, 'hex') AS commitment,
    generation_index::text, night_value::text, encode(generation_leaf, 'hex') AS generation_leaf
    FROM core_dust_generations.first_coins t ORDER BY t.height, t.tx_index, t.event_index`,
  updates: `SELECT ${KEY}, generation_index::text, dtime::text, encode(generation_leaf, 'hex') AS generation_leaf
    FROM core_dust_generations.updates t ORDER BY t.height, t.tx_index, t.event_index`,
} as const;

/** What a backend stored, by fixture and table. */
type Stored = Record<string, { spends: Row[]; firstCoins: Row[]; updates: Row[] }>;

/** The reference's value for the event at `row`'s key. */
function referenceOf(network: string, kind: string, row: Row): (typeof REFERENCE)[number] {
  const value = REFERENCE.find(
    (v) => v.network === network && String(v.height) === row.height && String(v.txIndex) === row.tx_index && String(v.eventIndex) === row.event_index,
  );
  if (value === undefined || value.kind !== kind) throw new Error(`no reference for the ${kind} at ${network} ${row.height}/${row.tx_index}/${row.event_index}`);
  return value;
}

/** The reference's value of each stored column it covers, for the event at `row`'s key. */
function referenceColumns(network: string, kind: string, row: Row): Row {
  const { poc, package: pkg } = referenceOf(network, kind, row);
  if (kind === "dust-spend-processed") {
    return { declared_time: String(poc.time), fee: String(poc.fee), commitment_index: String(poc.position) };
  }
  if (kind === "dust-initial-utxo") {
    const generation = poc.generation as Record<string, unknown>;
    return {
      initial_value: String(pkg.initialValue), owner: element(poc.owner), nonce: element(pkg.nonce), initial_nonce: String(pkg.backingNight),
      creation_time: String(pkg.ctime), commitment_index: String(poc.position), commitment: String(poc.commitment),
      generation_index: String(poc.generationIndex), night_value: String(generation.value),
    };
  }
  return { dtime: poc.dtime === null ? null : String(poc.dtime), generation_leaf: String(pkg.leafHash) };
}

/** The record an update's reference value carries: what its first coin's row must hold. */
function updateRecord(network: string, row: Row): Row {
  const { poc, package: pkg } = referenceOf(network, "dust-generation-dtime-update", row);
  return { generation_index: row.generation_index ?? null, night_value: String(pkg.value), owner: element(poc.owner), initial_nonce: String(poc.nonce) };
}

/** `row` restricted to `columns`' names. */
const pick = (row: Row, columns: Row): Row => Object.fromEntries(Object.keys(columns).map((name) => [name, row[name] ?? null]));

/** The roots the stored rows at or below `height` make. */
function rootsOf(stored: Stored[string], height: number): { commitment: string; generation: string } {
  const below = (rows: Row[]) => rows.filter((row) => Number(row.height) <= height);
  const commitments: Uint8Array[] = [];
  for (const row of [...below(stored.firstCoins), ...below(stored.spends)]) commitments[Number(row.commitment_index)] = fromHex(row.commitment as string);
  const leaves: Uint8Array[] = [];
  // Rows in key order; first coins of a height before its updates only where their keys say so.
  const ordered = [...below(stored.firstCoins), ...below(stored.updates)].sort(
    (a, b) => Number(a.height) - Number(b.height) || Number(a.tx_index) - Number(b.tx_index) || Number(a.event_index) - Number(b.event_index),
  );
  for (const row of ordered) leaves[Number(row.generation_index)] = fromHex(row.generation_leaf as string);
  return { commitment: treeRoot(RAW.v9, commitments), generation: treeRoot(RAW.v9, leaves) };
}

/** The fixture's heights with Dust events, ascending. */
const heightsOf = (fixture: DustFixture): number[] => [...new Set(fixture.events.map((event) => event.height))].sort((a, b) => a - b);

const results: { backend: string; stored: Stored }[] = [];

describe.each(BACKENDS)("the Dust modules' rows of the fixture blocks, stored on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("none for ledger 8; every field the reference's; counts, positions and roots the chain's stored states'", async () => {
    const stored: Stored = {};
    for (const fixture of FIXTURES) {
      // A database per network: each is a chain of its own.
      const { db } = await backend.database(SCHEMA);
      try {
        for (const height of heightsOf(fixture)) {
          const ledger = fixture.blocks[String(height)] as string;
          const block = dustBlock(height, ledgerEventsAt(fixture, height), ledger);
          await db.transaction(async (tx) => {
            await writeGenerationRows(tx, BigInt(height), dustGenerationsOf(block));
            await writeSpendRows(tx, BigInt(height), dustSpendsOf(block));
          });
        }
        stored[fixture.network] = {
          spends: (await db.read((read) => read.query(SQL.spends))) as Row[],
          firstCoins: (await db.read((read) => read.query(SQL.firstCoins))) as Row[],
          updates: (await db.read((read) => read.query(SQL.updates))) as Row[],
        };
      } finally {
        await db.close();
      }
    }
    for (const fixture of FIXTURES) {
      const rows = stored[fixture.network] as Stored[string];
      const all = [...rows.spends, ...rows.firstCoins, ...rows.updates];
      // None at a height of ledger 8, one per ledger 9 Dust event.
      expect(all.filter((row) => fixture.blocks[row.height as string] !== "v9"), fixture.network).toEqual([]);
      expect(all).toHaveLength(fixture.events.filter((event) => event.ledger === "v9").length);
      // Each row's segments are its event's source (the ledger's), which differ in most Preprod rows.
      let differ = 0;
      for (const row of all) {
        const event = fixture.events.find((e) => String(e.height) === row.height && String(e.txIndex) === row.tx_index && String(e.eventIndex) === row.event_index);
        const read = readEvent(event as (typeof fixture.events)[number]);
        expect([row.logical_segment, row.physical_segment], `${fixture.network} ${row.height}/${row.tx_index}/${row.event_index}`).toEqual([
          String(read.logicalSegment),
          String(read.physicalSegment),
        ]);
        if (row.logical_segment !== row.physical_segment) differ += 1;
      }
      if (fixture.network === "preprod") expect(differ).toBeGreaterThan(0);
      // Every field the reference covers.
      for (const [kind, list] of [["dust-spend-processed", rows.spends], ["dust-initial-utxo", rows.firstCoins], ["dust-generation-dtime-update", rows.updates]] as const) {
        for (const row of list) {
          const reference = referenceColumns(fixture.network, kind, row);
          expect(pick(row, reference), placeOf(fixture.network, { height: Number(row.height), txIndex: Number(row.tx_index), eventIndex: Number(row.event_index) })).toEqual(reference);
        }
      }
      // A first coin's record is unspent when created: the reference's spent time is null.
      for (const row of rows.firstCoins) {
        const generation = referenceOf(fixture.network, "dust-initial-utxo", row).poc.generation as Record<string, unknown>;
        expect(generation.dtime, placeOf(fixture.network, { height: Number(row.height), txIndex: Number(row.tx_index), eventIndex: Number(row.event_index) })).toBeNull();
      }
      // An update's record is its first coin's, where the fixture holds the first coin (stored in the same era).
      let matched = 0;
      for (const row of rows.updates) {
        const coin = rows.firstCoins.find((c) => c.generation_index === row.generation_index);
        if (coin === undefined) continue;
        matched += 1;
        expect(pick(coin, updateRecord(fixture.network, row)), `${fixture.network} update ${row.height}/${row.tx_index}/${row.event_index}`).toEqual(
          updateRecord(fixture.network, row),
        );
      }
      expect(matched, fixture.network).toBeGreaterThan(0);
      // Spends' nullifiers and commitments: the columns the recorded build extracted from each event.
      for (const row of rows.spends) {
        const event = fixture.events.find((e) => String(e.height) === row.height && String(e.txIndex) === row.tx_index && String(e.eventIndex) === row.event_index);
        expect([row.nullifier, row.commitment]).toEqual([event?.nullifier, event?.commitment]);
      }
    }
    // Preprod: the whole era from its first height is in the fixture.
    const preprod = stored.preprod as Stored[string];
    for (const state of FIXTURES[0]?.states.filter((s) => s.height >= 3_348_434) ?? []) {
      const below = (list: Row[]) => list.filter((row) => Number(row.height) <= state.height);
      const commitments = [...below(preprod.firstCoins), ...below(preprod.spends)].map((row) => Number(row.commitment_index)).sort((a, b) => a - b);
      expect(commitments, `${state.height}`).toEqual(Array.from({ length: state.commitmentFirstFree }, (_, i) => i));
      expect(below(preprod.firstCoins).map((row) => Number(row.generation_index)), `${state.height}`).toEqual(
        Array.from({ length: state.generationFirstFree }, (_, i) => i),
      );
      expect(rootsOf(preprod, state.height), `${state.height}`).toEqual({ commitment: state.commitmentRoot, generation: state.generationRoot });
    }
    // Mainnet: the era's first run, then single blocks whose positions continue from the state before them.
    const mainnet = stored.mainnet as Stored[string];
    const mainnetStates = FIXTURES[1]?.states ?? [];
    const at3346148 = mainnetStates.find((s) => s.height === 3_346_148);
    expect(rootsOf(mainnet, 3_346_148)).toEqual({ commitment: at3346148?.commitmentRoot, generation: at3346148?.generationRoot });
    for (const height of [3_346_595, 3_346_606, 3_346_896, 3_346_954, 3_346_958]) {
      const [before, after] = [mainnetStates.find((s) => s.height === height - 1), mainnetStates.find((s) => s.height === height)];
      const inBlock = (list: Row[]) => list.filter((row) => Number(row.height) === height);
      const positions = [...inBlock(mainnet.firstCoins), ...inBlock(mainnet.spends)]
        .sort((a, b) => Number(a.tx_index) - Number(b.tx_index) || Number(a.event_index) - Number(b.event_index))
        .map((row) => Number(row.commitment_index));
      const first = before?.commitmentFirstFree ?? Number.NaN;
      expect(positions, `${height}`).toEqual(Array.from({ length: (after?.commitmentFirstFree ?? 0) - first }, (_, i) => first + i));
      const generations = inBlock(mainnet.firstCoins).map((row) => Number(row.generation_index));
      const firstGeneration = before?.generationFirstFree ?? Number.NaN;
      expect(generations, `${height}`).toEqual(Array.from({ length: (after?.generationFirstFree ?? 0) - firstGeneration }, (_, i) => firstGeneration + i));
      for (const row of inBlock(mainnet.updates)) expect(Number(row.generation_index), `${height}`).toBeLessThan(after?.generationFirstFree ?? 0);
    }
    results.push({ backend: backend.name, stored });
  }, 300_000);
});

it("the two backends store the same rows", () => {
  expect(results.map((result) => result.backend)).toEqual(BACKENDS.map((backend) => backend.name));
  const [first, ...rest] = results as [(typeof results)[number], ...typeof results];
  for (const other of rest) expect(other.stored, `${other.backend} against ${first.backend}`).toEqual(first.stored);
});
