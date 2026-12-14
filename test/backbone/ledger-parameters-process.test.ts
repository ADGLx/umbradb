import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CORE_LEDGER_PARAMETERS,
  type LedgerParameterReader,
  type LedgerParametersAt,
  LEDGER_PARAMETERS_ITEM,
  ledgerParameterReaderOf,
  ledgerParametersItemOf,
  parametersOf,
} from "../../src/backbone/core-ledger-parameters/index.js";
import { LEDGER_STATE_ITEM, type LedgerStateItem } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { ReadHandle } from "../../src/db/api.js";
import type { BlockContext, ModuleDeclaration } from "../../src/modules/declaration.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import type { ProcessHandle, ProcessingEnd, ProcessStatus } from "../../src/runner/process.js";
import { packageReading } from "../ledger/parameter-checks.js";
import { createdDirectory, cursorIn, PROCESS_BACKENDS, type ProcessDatabase } from "../runner/process-backends.js";
import { core, entryOf, startProcess, testBuild } from "../runner/process-build.js";
import {
  CHANGE,
  type ChainBlock,
  FORK,
  LAST,
  LEDGER_8_CHANGE,
  ledgerStateStandIn,
  parameterChain,
  SECOND_CHANGE,
} from "./ledger-parameters-chain.js";

/**
 * `core-ledger-parameters` through the process on PostgreSQL and PGlite, its `ledger-state` item from a stand-in for
 * `core-ledger-state` over the chain of `./ledger-parameters-chain.ts` (ledger 8 to 4, ledger 9 from 5; governance
 * changes at 2, 5 and 9; fee prices that move):
 * - the backup table holds one row a change, at exactly 0, 2, 5 and 9, and the fee prices table a row at 0 and at each
 *   height whose fee prices differ from the height before's, also across a restart;
 * - a watcher module reads the `process` item at each height: the latest height's parameters come from the cache, with
 *   no statement (counted through its read handle), an older height's from the tables, the same as its block item was;
 *   `globalTtl`, `shieldedRootTtl` and the Dust parameters come from the maps;
 * - after a restart the maps are rebuilt from the table and answer every height as before, the latest from the cache;
 *   a second change at 14 and a second restart rebuild them from changes at 0, 2, 5, 9 and 14 (in height order, not
 *   their text's);
 * - the route on a real listener (a free port): the latest, a given height, a ledger 8 height, a height ahead, a
 *   malformed height; with the module stopped at a height, that height answered, the next refused `height-not-stored`;
 * - parameters the adapter did not read halt the process at their block, naming why, with nothing of it stored; without
 *   the module the same block commits.
 */

/** The last height of the run after the first restart, and of the run after the second. */
const AFTER_RESTART = 15;
const THIRD = 17;

/** A read handle that counts its statements. */
function counting(read: ReadHandle): { readonly read: ReadHandle; count(): number } {
  let statements = 0;
  return {
    read: { height: read.height, query: (sql, params) => (statements++, read.query(sql, params)) },
    count: () => statements,
  };
}

/** What the watcher saw: each block item, and each check's failure (none when every one held). */
interface Seen {
  readonly items: Map<bigint, LedgerParametersAt>;
  readonly problems: string[];
  readonly checked: { cached: number; fromTables: number; maps: number };
}

/**
 * The watcher: at `on-compute` of h, reads through the module's `process` item the parameters at h − 1 (the latest,
 * which must come from the cache: no statement) and at h − 2 (from the tables: at least one), which must equal the block
 * items it kept; and `globalTtl`, `shieldedRootTtl` and the Dust parameters at every height it kept, from the maps. `expected` gives the
 * block item of heights another run kept.
 */
function watcher(seen: Seen, expected: (height: bigint) => LedgerParametersAt | undefined): ModuleDeclaration {
  const known = (height: bigint) => seen.items.get(height) ?? expected(height);
  const check = (what: string, ok: boolean) => {
    if (!ok) seen.problems.push(what);
  };
  return {
    id: "parameters-watch",
    version: "1.0.0",
    requires: [LEDGER_PARAMETERS_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(p, b, read) {
        const reader: LedgerParameterReader = ledgerParameterReaderOf(p);
        const item = ledgerParametersItemOf(b);
        seen.items.set(b.height, item);
        for (const [back, statements] of [
          [1n, "none"],
          [2n, "some"],
        ] as const) {
          const height = b.height - back;
          const earlier = known(height);
          if (height < 0n || earlier === undefined) continue;
          const counted = counting(read);
          const answer = await reader.at(height, counted.read);
          check(`${b.height}: at ${height} equals its block item`, JSON.stringify(answer, plain) === JSON.stringify(earlier, plain));
          check(`${b.height}: at ${height} read ${counted.count()} statements`, statements === "none" ? counted.count() === 0 : counted.count() > 0);
          if (statements === "none") seen.checked.cached++;
          else seen.checked.fromTables++;
        }
        for (let height = 0n; height < b.height; height++) {
          const earlier = known(height);
          if (earlier === undefined) continue;
          const governance = reader.governanceAt(height);
          check(`${b.height}: the maps at ${height}`, JSON.stringify(governance, plain) === JSON.stringify({ globalTtl: earlier.globalTtl, shieldedRootTtl: earlier.shieldedRootTtl, dust: earlier.dust }, plain));
          seen.checked.maps++;
        }
        check(`${b.height}: the reader refuses a height ahead`, (await reader.at(b.height, read)) === null);
      },
    },
  };
}

const plain = (_key: string, value: unknown) => (typeof value === "bigint" ? `${value}n` : value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value);

interface Run {
  readonly ended: ProcessingEnd;
  readonly status: ProcessStatus;
  readonly lines: readonly string[];
  readonly cursor: number | null;
}

/**
 * Runs heights 0 to `stop` of an in-memory chain whose `ledger-state` items are `itemAt(height)`, with `modules` as
 * core modules and `user` as user modules, until processing ends; `during` runs before the process stops, with its
 * handle.
 */
async function run(
  db: ProcessDatabase,
  itemAt: (height: bigint) => LedgerStateItem,
  modules: readonly ModuleDeclaration[],
  user: readonly ModuleDeclaration[],
  stop: number,
  during: (handle: ProcessHandle) => Promise<void> = async () => {},
  stops: Readonly<Record<string, number>> = {},
): Promise<Run> {
  const parts = [ledgerStateStandIn(itemAt), ...modules];
  const lines: string[] = [];
  const handle = startProcess({
    declarations: testBuild(user, { core: parts }).declarations,
    config: {
      data: {
        entries: [
          core(db.setting, 0, { stop, extra: { listen: { api: "127.0.0.1:0" } } }),
          ...[...parts, ...user].map((part) => entryOf(part, 0, {}, stops[part.id])),
        ],
      },
    },
    source: new InMemoryBlockSource({ head: BigInt(stop) + 2n }),
    log: (line) => createdDirectory(line) || lines.push(line),
  });
  let ended: ProcessingEnd;
  let status: ProcessStatus;
  try {
    ended = await handle.ended;
    status = handle.status();
    await during(handle);
  } finally {
    await handle.stop();
  }
  return { ended, status, lines, cursor: await cursorIn(db) };
}

/** The rows of both tables, as text. */
async function tables(db: ProcessDatabase): Promise<{ changes: Record<string, unknown>[]; fees: Record<string, unknown>[] }> {
  const changes = await db.query(
    "SELECT height::text AS height, global_ttl::text AS global_ttl, shielded_root_ttl::text AS root_ttl, night_dust_ratio::text AS ratio, generation_decay_rate::text AS rate, dust_grace_period::text AS grace, encode(parameters, 'hex') AS parameters, fee_prices_offset FROM core_ledger_parameters.changes c ORDER BY c.height",
  );
  const fees = await db.query("SELECT height::text AS height, encode(fee_prices, 'hex') AS fee_prices FROM core_ledger_parameters.fee_prices f ORDER BY f.height");
  return { changes, fees };
}

/** GETs `path` of the module API at `origin`: status and JSON body. */
async function get(origin: string, path: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, json: await response.json() };
}

let chain: ChainBlock[];
beforeAll(async () => {
  chain = await parameterChain(THIRD);
}, 120_000);
const itemAt = (height: bigint): LedgerStateItem => (chain[Number(height)] as ChainBlock).item;
const blockOf = (block: ChainBlock): BlockContext =>
  ({ height: BigInt(block.height), items: new Map([[LEDGER_STATE_ITEM, block.item]]) }) as unknown as BlockContext;

/** The heights of `blocks` whose fee prices differ from the block before's, and the first: the fee prices table's rows. */
function feePriceRows(blocks: readonly ChainBlock[]): string[] {
  const heights: string[] = [];
  let before: string | null = null;
  for (const block of blocks) {
    const bytes = Buffer.from(parametersOf(blockOf(block)).feePrices).toString("hex");
    if (bytes !== before) heights.push(String(block.height));
    before = bytes;
  }
  return heights;
}

/** GETs `/v1/parameters` of `handle`'s module API for each query of `queries`, by name. */
async function parametersAt(handle: ProcessHandle, queries: Readonly<Record<string, string>>): Promise<Record<string, { status: number; json: any }>> {
  const api = handle.listening().api;
  if (api === null) throw new Error("the module API does not listen");
  const answers: Record<string, { status: number; json: any }> = {};
  for (const [name, query] of Object.entries(queries)) {
    answers[name] = await get(`http://${api.host}:${api.port}`, `/core-ledger-parameters/v1/parameters${query}`);
  }
  return answers;
}

/** What the route answers for `block`'s height: its parameters, as the package reads them. */
function expectAnswer(got: { status: number; json: any }, block: ChainBlock): void {
  const answer = parametersOf(blockOf(block)).answer;
  expect(got.status).toBe(200);
  expect(got.json).toEqual({
    height: String(block.height),
    globalTtl: String(answer.globalTtl),
    shieldedRootTtl: String(answer.shieldedRootTtl),
    dust: {
      nightDustRatio: String(answer.dust.nightDustRatio),
      generationDecayRate: String(answer.dust.generationDecayRate),
      dustGracePeriodSeconds: String(answer.dust.dustGracePeriodSeconds),
    },
    feePrices: packageReading(block.ledger, block.item.parameters).feePrices,
    parameters: `0x${Buffer.from(block.item.parameters).toString("hex")}`,
  });
}

describe.each(PROCESS_BACKENDS)("core-ledger-parameters through the process on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("stores a change at 0, 2, 5 and 9 and the fee prices where they change; reads the latest from the cache; after a restart the same; the route", async () => {
    const db = await backend.database();
    const first: Seen = { items: new Map(), problems: [], checked: { cached: 0, fromTables: 0, maps: 0 } };
    const done = await run(db, itemAt, [CORE_LEDGER_PARAMETERS], [watcher(first, () => undefined)], LAST);
    expect(done.ended).toEqual({ kind: "stopped", height: BigInt(LAST), core: true, upgrade: null });
    expect(done.status).toMatchObject({ reason: null });
    expect(first.problems).toEqual([]);
    expect(first.checked).toEqual({ cached: LAST, fromTables: LAST - 1, maps: (LAST * (LAST + 1)) / 2 });

    // The block items are the blocks' parameters.
    for (const block of chain.slice(0, LAST + 1)) {
      expect(first.items.get(BigInt(block.height)), `height ${block.height}`).toEqual(parametersOf(blockOf(block)).answer);
    }
    const stored = await tables(db);
    // global_ttl as the parameters hold it; the shielded root window 3,600 under ledger 8.
    expect(stored.changes.map((row) => [row.height, row.global_ttl, row.root_ttl, row.grace])).toEqual([
      ["0", "3600", "3600", "10800"],
      [String(LEDGER_8_CHANGE), "1209600", "3600", "10800"],
      [String(FORK), "1209600", "1209600", "10800"],
      [String(CHANGE), "7200", "7200", "3600"],
    ]);
    for (const row of stored.changes) {
      expect(row.parameters, `change ${row.height}`).toBe(Buffer.from(itemAt(BigInt(row.height as string)).parameters).toString("hex"));
      expect([row.ratio, row.rate]).toEqual(["5000000000", "8267"]);
    }
    // A row at 0 and where the fee prices move; the chain has heights where they stay, which hold none.
    expect(stored.fees.map((row) => row.height)).toEqual(feePriceRows(chain.slice(0, LAST + 1)));
    expect(stored.fees.length).toBeLessThan(LAST + 1);
    for (const row of stored.fees) {
      const block = chain[Number(row.height)] as ChainBlock;
      expect(row.fee_prices, `fee prices ${row.height}`).toBe(Buffer.from(parametersOf(blockOf(block)).feePrices).toString("hex"));
    }

    // A restart: the maps rebuilt from the table answer every height as before; the route on a real listener.
    const second: Seen = { items: new Map(), problems: [], checked: { cached: 0, fromTables: 0, maps: 0 } };
    let answers: Record<string, { status: number; json: any }> = {};
    const again = await run(db, itemAt, [CORE_LEDGER_PARAMETERS], [watcher(second, (height) => first.items.get(height))], AFTER_RESTART, async (handle) => {
      answers = await parametersAt(handle, {
        latest: "",
        change: `?height=${CHANGE}`,
        ledger8: `?height=${LEDGER_8_CHANGE}`,
        ahead: `?height=${AFTER_RESTART + 1}`,
        malformed: "?height=abc",
        negative: "?height=-1",
      });
    });
    expect(again.ended).toEqual({ kind: "stopped", height: BigInt(AFTER_RESTART), core: true, upgrade: null });
    expect(second.problems).toEqual([]);
    expect(second.checked.cached).toBe(AFTER_RESTART - LAST);
    const after = await tables(db);
    expect(after.changes.slice(0, stored.changes.length)).toEqual(stored.changes);
    expect(after.changes.slice(stored.changes.length).map((row) => [row.height, row.global_ttl, row.root_ttl, row.grace])).toEqual([
      [String(SECOND_CHANGE), "1209600", "1209600", "10800"],
    ]);
    // The first height after the restart compares its fee prices with the row in force at the height before it.
    expect(after.fees.map((row) => row.height)).toEqual(feePriceRows(chain.slice(0, AFTER_RESTART + 1)));

    // A second restart: the maps rebuilt from the five changes answer every height of both runs.
    const third: Seen = { items: new Map(), problems: [], checked: { cached: 0, fromTables: 0, maps: 0 } };
    const known = (height: bigint) => first.items.get(height) ?? second.items.get(height);
    const last = await run(db, itemAt, [CORE_LEDGER_PARAMETERS], [watcher(third, known)], THIRD);
    expect(last.ended).toEqual({ kind: "stopped", height: BigInt(THIRD), core: true, upgrade: null });
    expect(third.problems).toEqual([]);
    expect(third.checked.maps).toBe(AFTER_RESTART + 1 + (AFTER_RESTART + 2));

    expectAnswer(answers.latest!, chain[AFTER_RESTART]!);
    expectAnswer(answers.change!, chain[CHANGE]!);
    expectAnswer(answers.ledger8!, chain[LEDGER_8_CHANGE]!);
    expect([answers.ledger8!.json.globalTtl, answers.ledger8!.json.shieldedRootTtl]).toEqual(["1209600", "3600"]);
    expect(answers.ahead).toEqual({ status: 400, json: { error: { code: "height-ahead", message: "the height is above the committed height" } } });
    for (const name of ["malformed", "negative"]) {
      expect(answers[name]!.status, name).toBe(400);
      expect(answers[name]!.json.error.code, name).toBe("invalid-request");
    }
  }, 600_000);

  it("stopped at a height: the route answers every height up to it, refuses those after it as height-not-stored and those above the cursor as height-ahead", async () => {
    const STOP = 6;
    const db = await backend.database();
    let answers: Record<string, { status: number; json: any }> = {};
    const done = await run(
      db,
      itemAt,
      [CORE_LEDGER_PARAMETERS],
      [],
      LAST,
      async (handle) => {
        answers = await parametersAt(handle, {
          ...Object.fromEntries(Array.from({ length: STOP + 1 }, (_, height) => [String(height), `?height=${height}`])),
          after: `?height=${STOP + 1}`,
          last: `?height=${LAST}`,
          ahead: `?height=${LAST + 1}`,
        });
      },
      { [CORE_LEDGER_PARAMETERS.id]: STOP },
    );
    expect(done.ended).toEqual({ kind: "stopped", height: BigInt(LAST), core: true, upgrade: null });
    for (let height = 0; height <= STOP; height++) expectAnswer(answers[String(height)]!, chain[height]!);
    const notStored = { status: 404, json: { error: { code: "height-not-stored", message: "core-ledger-parameters stores no parameters at this height" } } };
    expect(answers.after).toEqual(notStored);
    expect(answers.last).toEqual(notStored);
    expect(answers.ahead).toEqual({ status: 400, json: { error: { code: "height-ahead", message: "the height is above the committed height" } } });
    expect((await tables(db)).fees.map((row) => row.height)).toEqual(feePriceRows(chain.slice(0, STOP + 1)));
  }, 300_000);

  it("parameters the adapter did not read halt the process at their block with nothing of it stored; without the module it commits", async () => {
    const BROKEN = 3n;
    const broken = (height: bigint): LedgerStateItem =>
      height === BROKEN ? { ...itemAt(height), parameterValues: { unread: "parameters of a layout this adapter does not read: ledger-parameters[v99]" } } : itemAt(height);
    const halted = await run(await backend.database(), broken, [CORE_LEDGER_PARAMETERS], [], Number(BROKEN) + 1);
    expect(halted.ended.kind).toBe("failed");
    expect(halted.status).toMatchObject({
      state: "halted",
      reason: { code: "callback-error", height: BROKEN, module: "core-ledger-parameters", point: "on-compute" },
    });
    const said = halted.lines.filter((line) => line.startsWith("processing halted (callback-error)"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch("core-ledger-parameters: block 3: the ledger parameters after it were not read: parameters of a layout this adapter does not read");
    expect(halted.cursor).toBe(Number(BROKEN) - 1);

    const db = await backend.database();
    const without = await run(db, broken, [], [], Number(BROKEN) + 1);
    expect(without.ended).toEqual({ kind: "stopped", height: BROKEN + 1n, core: true, upgrade: null });
    expect(without.cursor).toBe(Number(BROKEN) + 1);
  }, 300_000);
});
