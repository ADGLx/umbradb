import { expect } from "vitest";
import { z } from "zod";
import { ledgerVersionOf } from "../../src/backbone/core-block-commit/core-block-commit.js";
import { LedgerEras, type LedgerRun } from "../../src/backbone/core-block-commit/ledger-eras.js";
import { CORE_DUST_GENERATIONS } from "../../src/backbone/core-dust-generations/core-dust-generations.js";
import { CORE_DUST_SPENDS } from "../../src/backbone/core-dust-spends/core-dust-spends.js";
import { ledgerEventIndexes } from "../../src/backbone/core-ledger-state/events.js";
import type { LedgerEvent, LedgerEventKind, LedgerName } from "../../src/ledger/types.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { fromHex, hex, type Ledger, RAW } from "../ledger/adapter-fixtures.js";
import { adapterEventOf, treeRoot } from "../ledger/dust-event-checks.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../tape/real/real-tapes.js";
import { committed, ingest } from "./ingest-harness.js";
import { cappedAt, LEDGER_CORE } from "./ledger-restart.js";
import { tapeSettings } from "./refcount-tapes.js";

/**
 * The two Dust modules through the process, on a recorded tape that crosses the fork from ledger 8 to 9
 * (`UMBRADB_TAPES`; skipped by name without it): the tape replayed from genesis with the ledger's core modules,
 * `core-dust-generations` and `core-dust-spends` on PostgreSQL and on PGlite, then, on each backend:
 * - every Dust event of the `ledger-events` item (kept by a watcher module, with its place: its number among its
 *   transaction's ledger events) is read again from its bytes with the package of its block's ledger, and the modules'
 *   tables hold exactly the rows that reading gives, row for row, its segments the event's source: one per Dust event
 *   of ledger 9, none for ledger 8's;
 * - every update's first coin (same generation index, stored in the update's era) has the owner, initial nonce and
 *   Night value the update's event carries, which the update's row no longer stores;
 * - the era's commitment positions (first coins and spends, in chain order) and the first coins' generation indexes run
 *   from 0, and the trees they make have the roots the Dust tree tables hold at the last block;
 * - a watcher module holding the ledger-era helper as a module holds it (read at a run's first height, told each
 *   block's version) sees the tape's eras;
 * and the two backends' table digests (`core_digest.tables`) and rows are equal.
 *
 * **What this checks, and what it does not.** The rows expected are the ledger adapter's own reading of the events'
 * bytes (`adapterEventOf(...).dust`, the function the worker ran), so the row-for-row comparison checks the path from
 * the worker to the tables (every event reaches its row, in its place, nothing added, nothing lost), not the values
 * themselves: a field the adapter reads from the wrong place, or in a wrong unit, would be wrong on both sides. On the
 * tape only the commitments, the generation leaves and their positions are checked independently, by the tree roots
 * the ledger stored. The values (fee, times, Night value, owner, nonces, initial value, `dtime`) are checked against
 * the proof of concept's decoder on real Preprod and Mainnet events, by `./dust-events-fixtures.test.ts` and
 * `../ledger/dust-event-fields.test.ts` (`../ledger/fixtures/dust-events/`); there, the fields that decoder leaves out
 * (a first coin's initial value, nonce, creation time, `seq` and backing Night) come from the package's own event
 * content, as the adapter reads them.
 */

/** A replay of a few hundred heights, on a loaded machine. */
const REPLAY_MS = 3_600_000;

/** The Dust event kinds. */
const DUST_KINDS: readonly LedgerEventKind[] = ["dust-initial-utxo", "dust-spend-processed", "dust-generation-dtime-update"];

/** The watcher: holds a {@link LedgerEras} the way the helper's comment says a module holds it, and keeps its runs. */
function erasWatcher(seen: { runs: readonly LedgerRun[]; eraStart: bigint | undefined }): ModuleDeclaration {
  let eras: LedgerEras | undefined;
  return {
    id: "dust-eras-watch",
    version: "1.0.0",
    requires: ["blocks", "ledger-version"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(_p, b, read) {
        if (!b.continues || eras === undefined) eras = await LedgerEras.read(read);
        eras.observe(b.height, ledgerVersionOf(b) as LedgerName);
        seen.runs = eras.runs;
        seen.eraStart = eras.currentEraStart();
      },
    },
  };
}

/**
 * The watcher that keeps each block's Dust events from the `ledger-events` item, in chain order, with their place, the
 * block's ledger, and their bytes; a block computed again replaces its events.
 */
function dustEventsWatcher(kept: Map<bigint, Row[]>): ModuleDeclaration {
  return {
    id: "dust-events-watch",
    version: "1.0.0",
    requires: ["ledger-events", "ledger-version"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(_p, b) {
        const events = b.items.get("ledger-events") as readonly LedgerEvent[];
        const indexes = ledgerEventIndexes(events);
        const ledger = ledgerVersionOf(b);
        kept.set(
          b.height,
          events.flatMap((event, i) =>
            DUST_KINDS.includes(event.kind)
              ? [{ height: String(b.height), tx: String(event.transaction), ev: String(indexes[i]), kind: event.kind, bytes: hex(event.bytes), ledger }]
              : [],
          ),
        );
      },
    },
  };
}

const SPENDS_SQL = `SELECT height::text, tx_index::text, event_index::text, logical_segment::text, physical_segment::text,
  encode(nullifier, 'hex') AS nullifier, declared_time::text, fee::text, encode(commitment, 'hex') AS commitment, commitment_index::text
  FROM core_dust_spends.spends t ORDER BY t.height, t.tx_index, t.event_index`;
const FIRST_COINS_SQL = `SELECT height::text, tx_index::text, event_index::text, logical_segment::text, physical_segment::text,
  initial_value::text, encode(owner, 'hex') AS owner, encode(nonce, 'hex') AS nonce, encode(initial_nonce, 'hex') AS initial_nonce,
  creation_time::text, commitment_index::text, encode(commitment, 'hex') AS commitment, generation_index::text, night_value::text,
  encode(generation_leaf, 'hex') AS generation_leaf FROM core_dust_generations.first_coins t ORDER BY t.height, t.tx_index, t.event_index`;
const UPDATES_SQL = `SELECT height::text, tx_index::text, event_index::text, logical_segment::text, physical_segment::text,
  generation_index::text, dtime::text, encode(generation_leaf, 'hex') AS generation_leaf
  FROM core_dust_generations.updates t ORDER BY t.height, t.tx_index, t.event_index`;
/** Each Dust tree's last row at or below the last height: its value after the last block. */
const LAST_TREES_SQL = `SELECT
  (SELECT first_free::text FROM core_ledger_state.dust_commitment_tree ORDER BY height DESC LIMIT 1) AS commitments,
  (SELECT encode(root, 'hex') FROM core_ledger_state.dust_commitment_tree ORDER BY height DESC LIMIT 1) AS commitment_root,
  (SELECT first_free::text FROM core_ledger_state.dust_generation_tree ORDER BY height DESC LIMIT 1) AS generations,
  (SELECT encode(root, 'hex') FROM core_ledger_state.dust_generation_tree ORDER BY height DESC LIMIT 1) AS generation_root`;
const DIGESTS_SQL = `SELECT "schema" || '.' || "table" || '@' || height::text || ':' || encode(digest, 'hex') AS row
  FROM core_digest.tables ORDER BY "schema", "table"`;

type Row = Record<string, string | null>;

/** What a replay on one backend gave. */
export interface DustReplay {
  readonly backend: string;
  readonly status: Record<string, unknown>;
  /** The Dust events of the `ledger-events` item, by `<ledger> <kind>`. */
  readonly events: Readonly<Record<string, number>>;
  /** The modules' rows, as stored. */
  readonly stored: { readonly spends: Row[]; readonly firstCoins: Row[]; readonly updates: Row[] };
  /** The rows the events' bytes give, read with their ledger's package. */
  readonly expected: { readonly spends: Row[]; readonly firstCoins: Row[]; readonly updates: Row[] };
  /**
   * Each update's record as its event carries it (owner, initial nonce, Night value) beside its first coin's stored one:
   * the first coin of its generation index stored in its era, or null.
   */
  readonly records: readonly { readonly update: Row; readonly firstCoin: Row | null }[];
  /** The Dust rows whose logical and physical segments differ. */
  readonly segmentsDiffer: number;
  /** The last state's Dust tree values, and the roots the stored rows make. */
  readonly last: Row;
  readonly roots: { readonly commitment: string; readonly generation: string };
  readonly eras: { runs: readonly LedgerRun[]; eraStart: bigint | undefined };
  readonly digests: readonly string[];
}

const text = (value: bigint | null): string | null => (value === null ? null : String(value));

/**
 * The module rows the adapter's reading of the Dust events' bytes gives (see the module comment), and each update's
 * record as its event carries it.
 */
function expectedRows(events: readonly Row[]): DustReplay["expected"] & { readonly records: Row[] } {
  const expected: DustReplay["expected"] & { readonly records: Row[] } = { spends: [], firstCoins: [], updates: [], records: [] };
  for (const event of events) {
    const ledger = event.ledger as Ledger;
    const read = adapterEventOf(ledger, fromHex(event.bytes as string), event.kind as LedgerEventKind, Number(event.tx));
    const dust = read.dust;
    if (ledger === "v8") {
      if (dust !== null) throw new Error(`a ledger 8 event at ${event.height} read with values`);
      continue;
    }
    const at = {
      height: event.height as string,
      tx_index: event.tx as string,
      event_index: event.ev as string,
      logical_segment: String(read.logicalSegment),
      physical_segment: String(read.physicalSegment),
    };
    if (dust === null) throw new Error(`a ledger 9 Dust event at ${event.height} read without values`);
    if ("unread" in dust) throw new Error(`a ledger 9 Dust event at ${event.height} whose values were not read: ${dust.unread}`);
    if (dust.kind === "spend") {
      expected.spends.push({
        ...at, nullifier: hex(dust.nullifier), declared_time: text(dust.declaredTime), fee: text(dust.fee),
        commitment: hex(dust.commitment), commitment_index: text(dust.commitmentIndex),
      });
    } else if (dust.kind === "first-coin") {
      if (dust.dtime !== null) throw new Error(`a first coin at ${event.height} read with dtime ${dust.dtime}`);
      expected.firstCoins.push({
        ...at, initial_value: text(dust.initialValue), owner: hex(dust.owner), nonce: hex(dust.nonce),
        initial_nonce: hex(dust.initialNonce), creation_time: text(dust.creationTime), commitment_index: text(dust.commitmentIndex),
        commitment: hex(dust.commitment), generation_index: text(dust.generationIndex), night_value: text(dust.nightValue),
        generation_leaf: hex(dust.generationLeaf),
      });
    } else {
      expected.updates.push({ ...at, generation_index: text(dust.generationIndex), dtime: text(dust.dtime), generation_leaf: hex(dust.generationLeaf) });
      expected.records.push({
        height: at.height, generation_index: text(dust.generationIndex), owner: hex(dust.owner), initial_nonce: hex(dust.initialNonce),
        night_value: text(dust.nightValue),
      });
    }
  }
  return expected;
}

/** The roots of the era's two trees from the stored rows (first coins' and spends' commitments; leaves, updated). */
function storedRoots(ledger: Ledger, stored: DustReplay["stored"]): DustReplay["roots"] {
  const commitments: Uint8Array[] = [];
  for (const row of [...stored.firstCoins, ...stored.spends]) commitments[Number(row.commitment_index)] = fromHex(row.commitment as string);
  const leaves: Uint8Array[] = [];
  const key = (row: Row) => [BigInt(row.height as string), BigInt(row.tx_index as string), BigInt(row.event_index as string)];
  const ordered = [...stored.firstCoins, ...stored.updates].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as bigint) < (y[i] as bigint) ? -1 : 1;
    return 0;
  });
  for (const row of ordered) leaves[Number(row.generation_index)] = fromHex(row.generation_leaf as string);
  return { commitment: treeRoot(RAW[ledger], commitments), generation: treeRoot(RAW[ledger], leaves) };
}

/**
 * Replays `found` from genesis to `last` on `backend` with the two Dust modules (see the module comment), or with
 * `modules` in their place (a negative control's).
 */
export async function replayDust(
  found: FoundTape,
  backend: ProcessBackend,
  last: bigint,
  modules: readonly ModuleDeclaration[] = [CORE_DUST_GENERATIONS, CORE_DUST_SPENDS],
): Promise<DustReplay> {
  const eras: DustReplay["eras"] = { runs: [], eraStart: undefined };
  const kept = new Map<bigint, Row[]>();
  await backend.start();
  try {
    const db = await backend.database();
    const process = await ingest(db, cappedAt(found.read().records, last), {
      start: 0n,
      stop: last,
      core: [...LEDGER_CORE, ...modules],
      user: [erasWatcher(eras), dustEventsWatcher(kept)],
      settings: tapeSettings(found),
    });
    let status;
    try {
      await committed(process, last, REPLAY_MS);
      status = process.handle.status() as unknown as Record<string, unknown>;
    } finally {
      await process.close();
    }
    const rows = (sql: string) => db.query(sql) as Promise<Row[]>;
    const events = [...kept.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([, block]) => block);
    const counts: Record<string, number> = {};
    for (const event of events) counts[`${event.ledger} ${event.kind}`] = (counts[`${event.ledger} ${event.kind}`] ?? 0) + 1;
    const stored = { spends: await rows(SPENDS_SQL), firstCoins: await rows(FIRST_COINS_SQL), updates: await rows(UPDATES_SQL) };
    const lastLedger = events.at(-1)?.ledger as Ledger;
    const { records, ...expected } = expectedRows(events);
    // An update's first coin: the stored first coin of its generation index at or above its era's first height.
    const eraStart = eras.eraStart ?? 0n;
    const firstCoinOf = (update: Row) =>
      stored.firstCoins.find((coin) => coin.generation_index === update.generation_index && BigInt(coin.height as string) >= eraStart) ?? null;
    const segmentsDiffer = [...stored.spends, ...stored.firstCoins, ...stored.updates].filter((row) => row.logical_segment !== row.physical_segment).length;
    return {
      backend: backend.name,
      status,
      events: counts,
      stored,
      expected,
      records: records.map((update) => {
        const coin = firstCoinOf(update);
        const firstCoin: Row | null =
          coin === null
            ? null
            : { height: update.height ?? null, generation_index: coin.generation_index ?? null, owner: coin.owner ?? null, initial_nonce: coin.initial_nonce ?? null, night_value: coin.night_value ?? null };
        return { update, firstCoin };
      }),
      segmentsDiffer,
      last: (await rows(LAST_TREES_SQL))[0] as Row,
      roots: storedRoots(lastLedger, stored),
      eras,
      digests: (await rows(DIGESTS_SQL)).map((row) => row.row as string),
    };
  } finally {
    await backend.stop();
  }
}

/** Registers the test of tape `name`: both backends, one after the other, then their digests and rows compared. */
export function dustTapeTest(name: string, check: (replay: DustReplay) => void): void {
  tapeTest(
    name,
    `on ${name}, PostgreSQL and PGlite: the Dust modules' rows are the adapter's reading of the events, row for row with their segments, none of ledger 8; each update's record is its first coin's in the era; positions restart at the era, the trees have the stored roots; the eras are the tape's; the two backends agree`,
    async (found) => {
      const last = BigInt(found.tape.to);
      const replays: DustReplay[] = [];
      for (const backend of PROCESS_BACKENDS) {
        const replay = await replayDust(found, backend, last);
        expect(replay.status, replay.backend).toMatchObject({ cursor: last, reason: null });
        expect(replay.stored, replay.backend).toEqual(replay.expected);
        // The era's positions and indexes run from 0, as far as the state after the last block says.
        const positions = [...replay.stored.firstCoins, ...replay.stored.spends].map((row) => Number(row.commitment_index)).sort((a, b) => a - b);
        expect(positions, replay.backend).toEqual(Array.from({ length: positions.length }, (_, i) => i));
        expect(replay.stored.firstCoins.map((row) => Number(row.generation_index)), replay.backend).toEqual(
          Array.from({ length: replay.stored.firstCoins.length }, (_, i) => i),
        );
        expect([replay.last.commitments, replay.last.generations], replay.backend).toEqual([
          String(positions.length),
          String(replay.stored.firstCoins.length),
        ]);
        expect(replay.roots, replay.backend).toEqual({ commitment: replay.last.commitment_root, generation: replay.last.generation_root });
        // Each update's record, as its event carries it, is its first coin's within the era.
        expect(replay.records.length, replay.backend).toBe(replay.stored.updates.length);
        for (const { update, firstCoin } of replay.records) expect(firstCoin, `${replay.backend} ${JSON.stringify(update)}`).toEqual(update);
        for (const table of ["core_dust_generations.first_coins", "core_dust_generations.updates", "core_dust_spends.spends"]) {
          expect(replay.digests.some((row) => row.startsWith(`${table}@`)), `${replay.backend} ${table}`).toBe(true);
        }
        check(replay);
        console.info(
          `Dust on ${name} (${replay.backend}): events ${JSON.stringify(replay.events)}; stored ${replay.stored.firstCoins.length} first coins, ` +
            `${replay.stored.updates.length} updates, ${replay.stored.spends.length} spends; ${replay.segmentsDiffer} rows with segments differing; eras ${replay.eras.runs.map((run) => `${run.ledger} ${run.first}–${run.last}`).join(", ")}`,
        );
        replays.push(replay);
      }
      const [first, ...rest] = replays as [DustReplay, ...DustReplay[]];
      for (const replay of rest) {
        expect(replay.digests, `${replay.backend} against ${first.backend}`).toEqual(first.digests);
        expect(replay.stored, `${replay.backend} against ${first.backend}`).toEqual(first.stored);
      }
    },
    { timeoutMs: 2 * REPLAY_MS },
  );
}
