import { expect } from "vitest";
import { z } from "zod";
import {
  answerOf,
  CORE_LEDGER_PARAMETERS,
  LEDGER_8_ROOT_WINDOW_SECONDS,
  LEDGER_PARAMETERS_ITEM,
  ParameterHistory,
  selectChanges,
} from "../../src/backbone/core-ledger-parameters/index.js";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM, type LedgerStateItem } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { LedgerEvent } from "../../src/ledger/types.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { type Ledger, RAW } from "../ledger/adapter-fixtures.js";
import { packageReading, READERS, renderedGlobalTtl } from "../ledger/parameter-checks.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../tape/real/real-tapes.js";
import { committed, ingest } from "./ingest-harness.js";
import { cappedAt, LEDGER_CORE } from "./ledger-restart.js";
import { tapeSettings } from "./refcount-tapes.js";

/**
 * `core-ledger-parameters` on a recorded tape (`UMBRADB_TAPES`; skipped by name without it): the tape replayed from
 * genesis with the ledger's core modules and `core-ledger-parameters` on PostgreSQL and on PGlite, a watcher module
 * keeping each block's parameters as `core-ledger-state` put them, and its `param-change` events. Then, on each backend:
 * - every height has its fee prices stored, and the parameters the module answers there (its backup rows' change in
 *   force with the height's fee prices) are the block's own bytes;
 * - the values it answers are the ledger package's for those bytes, read by every package of the height's ledger: the
 *   Dust parameters and fee prices from its accessors, `globalTtl` the parameter `global_ttl` from its `toString()` at
 *   every height, ledger 8's included, and `shieldedRootTtl` by its rule (3,600 at a ledger 8 height, `global_ttl` from
 *   ledger 9 on); the maps of both hold an entry exactly where that value changes along the tape;
 * - its changes are exactly the heights whose parameters differ from the block before's in more than the fee prices,
 *   found from the packages' renderings alone;
 * - each `param-change` event says the `global_ttl` and Dust parameters the parameters after its block hold;
 * and the two backends' table digests (`core_digest.tables`) and rows are equal. Asked to, a replay also keeps the
 * route's answers (`GET /core-ledger-parameters/v1/parameters?height=h`) at every `every`-th height, and at the height
 * above its last, before the process stops.
 */

/** A replay of up to 10,001 heights, on a loaded machine. */
const REPLAY_MS = 3 * 3_600_000;

/** A block as the watcher kept it. */
interface Kept {
  readonly ledger: Ledger;
  readonly parameters: Uint8Array;
  readonly paramChanges: readonly Uint8Array[];
}

/** The watcher: keeps each block's parameters and `param-change` events. */
function keeping(kept: Map<bigint, Kept>): ModuleDeclaration {
  return {
    id: "parameters-tape-watch",
    version: "1.0.0",
    requires: [LEDGER_STATE_ITEM, LEDGER_EVENTS_ITEM, LEDGER_PARAMETERS_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(_p, b) {
        const state = b.items.get(LEDGER_STATE_ITEM) as LedgerStateItem;
        const events = b.items.get(LEDGER_EVENTS_ITEM) as readonly LedgerEvent[];
        kept.set(b.height, {
          ledger: state.ledger as Ledger,
          parameters: Uint8Array.from(state.parameters),
          paramChanges: events.filter((event) => event.kind === "param-change").map((event) => Uint8Array.from(event.bytes)),
        });
      },
    },
  };
}

const FEES_SQL = "SELECT height::text AS height, fee_prices FROM core_ledger_parameters.fee_prices f ORDER BY f.height";
const DIGESTS_SQL = `SELECT "schema" || '.' || "table" || '@' || height::text || ':' || encode(digest, 'hex') AS row
  FROM core_digest.tables ORDER BY "schema", "table"`;

/** What a replay on one backend gave. */
export interface ParametersReplay {
  readonly backend: string;
  readonly status: Record<string, unknown>;
  readonly kept: ReadonlyMap<bigint, Kept>;
  /** The heights of the backup rows, and the maps they rebuild. */
  readonly history: ParameterHistory;
  /** The fee prices table's rows, by height: the first height and each where the fee prices change. */
  readonly fees: ReadonlyMap<bigint, Uint8Array>;
  readonly digests: readonly string[];
  /** The route's answers by the height asked: its status and body text. */
  readonly answers: ReadonlyMap<bigint, { readonly status: number; readonly body: string }>;
}

/** The parameters' rendering without their fee prices: what changes only by governance. */
const governanceText = (ledger: Ledger, bytes: Uint8Array): string => {
  const parameters = RAW[ledger].LedgerParameters.deserialize(bytes);
  const text = parameters.toString(true).replace(/fee_prices: FeePrices \{[^}]*\}/, "fee_prices: …");
  (parameters as unknown as { free(): void }).free();
  return `${ledger === "v8" ? "v8" : "v9"} ${text}`;
};

/** The heights the route is asked at, given `every`: 0, every `every`-th height to `last`, `last` and `last` + 1. */
function askedHeights(last: bigint, every: bigint | undefined): bigint[] {
  if (every === undefined) return [];
  const heights: bigint[] = [];
  for (let height = 0n; height <= last; height += every) heights.push(height);
  if (heights.at(-1) !== last) heights.push(last);
  return [...heights, last + 1n];
}

/**
 * Replays `found` from genesis to `last` on `backend` (see the module comment), and with `every` keeps the route's
 * answers at the heights {@link askedHeights} gives.
 */
export async function replayParameters(found: FoundTape, backend: ProcessBackend, last: bigint, every?: bigint): Promise<ParametersReplay> {
  const kept = new Map<bigint, Kept>();
  await backend.start();
  try {
    const db = await backend.database();
    const process = await ingest(db, cappedAt(found.read().records, last), {
      start: 0n,
      stop: last,
      core: [...LEDGER_CORE, CORE_LEDGER_PARAMETERS],
      user: [keeping(kept)],
      settings: { ...tapeSettings(found), ...(every === undefined ? {} : { listen: { api: "127.0.0.1:0" } }) },
    });
    let status;
    const answers = new Map<bigint, { readonly status: number; readonly body: string }>();
    try {
      await committed(process, last, REPLAY_MS);
      status = process.handle.status() as unknown as Record<string, unknown>;
      const api = every === undefined ? null : process.handle.listening().api;
      for (const height of askedHeights(last, every)) {
        if (api === null) throw new Error("the module API does not listen");
        const response = await fetch(`http://${api.host}:${api.port}/core-ledger-parameters/v1/parameters?height=${height}`);
        answers.set(height, { status: response.status, body: await response.text() });
      }
    } finally {
      await process.close();
    }
    const history = ParameterHistory.of(await selectChanges({ query: (sql) => db.query(sql as string) }), last);
    const fees = new Map((await db.query(FEES_SQL)).map((row) => [BigInt(row.height as string), Uint8Array.from(row.fee_prices as Uint8Array)]));
    return { backend: backend.name, status, kept, history, fees, digests: (await db.query(DIGESTS_SQL)).map((row) => row.row as string), answers };
  } finally {
    await backend.stop();
  }
}

/** The checks of one replay (see the module comment); returns the heights of its changes. */
function checkReplay(replay: ParametersReplay, last: bigint): bigint[] {
  const what = replay.backend;
  expect(replay.status, what).toMatchObject({ cursor: last, reason: null });
  expect([...replay.kept.keys()], what).toEqual(Array.from({ length: Number(last) + 1 }, (_, i) => BigInt(i)));
  // A row at 0, and none that repeats the row before it: with the parameters at every height (below) equal to the
  // block's, the rows are exactly the heights whose fee prices change.
  const rows = [...replay.fees];
  expect(rows[0]?.[0], `${what}: the first fee prices row`).toBe(0n);
  for (const [index, [height, bytes]] of rows.entries()) {
    const before = rows[index - 1]?.[1];
    if (before !== undefined) expect(Buffer.from(bytes).equals(Buffer.from(before)), `${what}: the fee prices row at ${height} repeats the one before`).toBe(false);
  }
  let fee: Uint8Array | undefined;
  const expectedChanges: bigint[] = [];
  const expectedTtl: [bigint, bigint][] = [];
  const expectedRootTtl: [bigint, bigint][] = [];
  const extend = (entries: [bigint, bigint][], height: bigint, value: bigint) => {
    if (entries.at(-1)?.[1] !== value) entries.push([height, value]);
  };
  let before: string | null = null;
  for (const [height, block] of replay.kept) {
    fee = replay.fees.get(height) ?? fee;
    if (fee === undefined) throw new Error(`${what}: no fee prices stored at or below ${height}`);
    const answer = answerOf(height, replay.history.at(height)!, fee);
    expect(Buffer.from(answer.parameters).equals(Buffer.from(block.parameters)), `${what}: the parameters at ${height}`).toBe(true);
    for (const reader of READERS[block.ledger] as readonly Ledger[]) {
      const reading = packageReading(reader, block.parameters);
      expect(answer.dust, `${what} ${height} ${reader}: the Dust parameters`).toEqual(reading.dust);
      expect(answer.globalTtl, `${what} ${height} ${reader}: globalTtl`).toBe(reading.globalTtl);
      expect(answer.shieldedRootTtl, `${what} ${height} ${reader}: shieldedRootTtl`).toBe(
        block.ledger === "v8" ? LEDGER_8_ROOT_WINDOW_SECONDS : reading.globalTtl,
      );
      for (const [name, value] of Object.entries(answer.feePrices)) {
        expect(Number(value) / 2 ** 64, `${what} ${height} ${reader}: ${name}`).toBe(reading.feePrices[name as keyof typeof reading.feePrices]);
      }
    }
    const ttl = packageReading(block.ledger, block.parameters).globalTtl;
    extend(expectedTtl, height, ttl);
    extend(expectedRootTtl, height, block.ledger === "v8" ? LEDGER_8_ROOT_WINDOW_SECONDS : ttl);
    const text = governanceText(block.ledger, block.parameters);
    if (text !== before) expectedChanges.push(height);
    before = text;
    for (const bytes of block.paramChanges) {
      const event = RAW[block.ledger].Event.deserialize(bytes);
      const rendered = event.toString(true);
      (event as unknown as { free(): void }).free();
      const after = RAW[block.ledger].LedgerParameters.deserialize(block.parameters);
      expect(renderedGlobalTtl({ toString: () => rendered }), `${what}: the param-change at ${height}`).toBe(renderedGlobalTtl(after));
      expect(rendered, `${what}: the param-change at ${height}`).toContain(/dust: DustParameters \{[^}]*\}/.exec(after.toString(true))?.[0] as string);
      (after as unknown as { free(): void }).free();
    }
  }
  const changes = replay.history.governance.entries().map(([height]) => height);
  expect(changes, `${what}: the changes`).toEqual(expectedChanges);
  expect(replay.history.globalTtl.entries(), `${what}: the global_ttl map`).toEqual(expectedTtl);
  expect(replay.history.shieldedRootTtl.entries(), `${what}: the shielded root window's map`).toEqual(expectedRootTtl);
  for (const table of ["core_ledger_parameters.changes", "core_ledger_parameters.fee_prices"]) {
    expect(replay.digests.some((row) => row.startsWith(`${table}@`)), `${what} ${table}`).toBe(true);
  }
  return changes;
}

/** Registers the test of tape `name`: both backends, one after the other, then their digests and rows compared. */
export function parametersTapeTest(
  name: string,
  check: (replay: ParametersReplay, changes: readonly bigint[]) => void,
  every?: bigint,
): void {
  tapeTest(
    name,
    `on ${name}, PostgreSQL and PGlite: the parameters at every height are the block's and the package's values; the changes are where the parameters change; the param-change events agree; the two backends agree`,
    async (found) => {
      const last = BigInt(found.tape.to);
      const replays: ParametersReplay[] = [];
      for (const backend of PROCESS_BACKENDS) {
        const replay = await replayParameters(found, backend, last, every);
        const changes = checkReplay(replay, last);
        check(replay, changes);
        const paramChanges = [...replay.kept].filter(([, block]) => block.paramChanges.length > 0).map(([height, block]) => `${height}×${block.paramChanges.length}`);
        console.info(
          `parameters on ${name} (${replay.backend}): changes at ${changes.join(", ")}; globalTtl ${JSON.stringify(replay.history.globalTtl.entries(), (_, v) => (typeof v === "bigint" ? String(v) : v))}; shieldedRootTtl ${JSON.stringify(replay.history.shieldedRootTtl.entries(), (_, v) => (typeof v === "bigint" ? String(v) : v))}; param-change events ${paramChanges.join(", ") || "none"}`,
        );
        replays.push(replay);
      }
      const [first, ...rest] = replays as [ParametersReplay, ...ParametersReplay[]];
      for (const replay of rest) {
        expect(replay.digests, `${replay.backend} against ${first.backend}`).toEqual(first.digests);
        expect([...replay.fees], `${replay.backend} against ${first.backend}`).toEqual([...first.fees]);
        expect(replay.history.governance.entries(), `${replay.backend} against ${first.backend}`).toEqual(first.history.governance.entries());
      }
    },
    { timeoutMs: 2 * REPLAY_MS },
  );
}
