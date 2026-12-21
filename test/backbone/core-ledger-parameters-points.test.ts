import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CORE_LEDGER_PARAMETERS,
  feePricesOf,
  LEDGER_PARAMETERS_ITEM,
  type LedgerParameterReader,
  type LedgerParametersAt,
  ledgerParameterReaderOf,
  parametersOf,
  selectFeePrices,
} from "../../src/backbone/core-ledger-parameters/index.js";
import { LEDGER_STATE_ITEM } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { BlockWriteHandle, ReadHandle, SchemaWriteHandle } from "../../src/db/api.js";
import type { BlockContext, PointCallbacks, ProcessContext } from "../../src/modules/declaration.js";
import type { TopicSink } from "../../src/modules/topic.js";
import { BACKENDS } from "../db/backends.js";
import { type HelperDatabase, helperDatabase } from "../helpers/cursor-harness.js";
import { NO_TOPICS } from "../helpers/topic-sink.js";
import { type ChainBlock, parameterChain } from "./ledger-parameters-chain.js";

// `core-ledger-parameters`' points and reads. Without a database: what each refuses when used out of order, what the
// `process` item answers before anything is stored, and the statements' results with and without a row. On PostgreSQL
// and PGlite, with the points called by hand on a database started with the module's migrations: which fee prices a
// block is compared with when this process did not see the block before commit, and after a gap in the module's
// configuration within one process; the rows stored and the process item's answers are checked.

const points = CORE_LEDGER_PARAMETERS.points as PointCallbacks;

/** A revision of the module's configuration from `start` to `stop`. */
const revision = (start: bigint, stop: bigint | null) => ({ start, stop, version: "1.0.0", settings: {} });

/** A process context whose `publish` keeps what it is given, of a module configured from height 0 on unless given. */
function processContext(revisions: ProcessContext["revisions"] = [revision(0n, null)]): ProcessContext {
  const items = new Map<string, unknown>();
  return { items, revisions, publish: (item, value) => void items.set(item, value), provided: () => false };
}

/** A handle at committed height `height` whose every statement returns `rows`. */
function handle(height: bigint | null, rows: Record<string, unknown>[] = []): SchemaWriteHandle {
  return { height, query: async () => rows, execute: async () => 0 };
}

const block = (height: bigint): BlockContext =>
  ({ height, hash: new Uint8Array(32), parentHash: new Uint8Array(32), items: new Map(), settings: {}, active: () => true, refetch: false }) as BlockContext;

describe("core-ledger-parameters' points used out of order", () => {
  it("refuses a process context its on-start-db did not see", async () => {
    await expect(points["on-compute"](processContext(), block(1n), handle(0n), { put: () => {} })).rejects.toThrow(
      "core-ledger-parameters: used with a process context its on-start-db did not see",
    );
  });

  it("refuses on-db-write of a block whose on-compute it did not run", async () => {
    const p = processContext();
    await points["on-start-db"](p, handle(null));
    await expect(points["on-db-write"](p, block(0n), handle(null) as BlockWriteHandle, {} as TopicSink)).rejects.toThrow(
      "core-ledger-parameters: block 0 reached on-db-write without its on-compute",
    );
  });
});

describe("the process item before anything is stored", () => {
  it("answers no parameters at any height, and none above or before a read's committed height", async () => {
    const p = processContext();
    await points["on-start-db"](p, handle(null));
    const reader = p.items.get(LEDGER_PARAMETERS_ITEM) as LedgerParameterReader;
    expect(reader.governanceAt(0n)).toBeNull();
    expect(await reader.at(0n, handle(null))).toBeNull();
    expect(await reader.at(6n, handle(5n))).toBeNull();
    // A height the maps do not cover is read again from the table, which holds no change.
    expect(await reader.at(5n, handle(5n))).toBeNull();
  });

  it("ledgerParameterReaderOf names the item when the module does not require it", () => {
    expect(() => ledgerParameterReaderOf(processContext())).toThrow(
      "ledgerParameterReaderOf: the module does not require ledger-parameters, whose process item it is",
    );
  });
});

describe.each(BACKENDS)("the fee prices a block's are compared with, on $name", { timeout: 120_000 }, (backend) => {
  let chain: ChainBlock[];
  beforeAll(async () => {
    await backend.start();
    chain = await parameterChain(8);
  }, 180_000);
  afterAll(() => backend.stop(), 60_000);

  /** Block `height` of the chain, its `ledger-state` item in place, continuing the block before or not. */
  const chainBlock = (height: bigint, continues: boolean): BlockContext =>
    ({ ...block(height), items: new Map([[LEDGER_STATE_ITEM, (chain[Number(height)] as ChainBlock).item]]), refetch: !continues }) as BlockContext;
  const feePrices = (height: bigint): string => Buffer.from(parametersOf(chainBlock(height, true)).feePrices).toString("hex");
  const answerOf = (height: bigint) => parametersOf(chainBlock(height, true)).answer;

  /**
   * Block `height` through the module's points, as the runner calls them, on `database`: `on-compute` through a read at
   * the committed height, `on-db-write` in the block's transaction under the module's role, and `on-after-db-write`
   * once it committed unless `after` is false (a block whose commit this process did not see).
   */
  async function processBlock(database: HelperDatabase, p: ProcessContext, height: bigint, continues: boolean, after = true): Promise<void> {
    const b = chainBlock(height, continues);
    await database.db.read((read) => points["on-compute"](p, b, read, { put: () => {} }));
    await database.block(async (w, committing) => {
      expect(committing.height).toBe(height);
      await points["on-db-write"](p, b, w, NO_TOPICS);
    });
    if (after) await database.db.read((read) => points["on-after-db-write"](p, b, read));
  }

  /** A block the module is not active at: the backbone commits it, the module's points do not run. */
  const skipBlock = (database: HelperDatabase): Promise<void> => database.block(async () => {});

  /** The module started on `database` with `revisions`, as `on-start-db` starts it. */
  async function started(database: HelperDatabase, revisions: ProcessContext["revisions"]): Promise<ProcessContext> {
    const p = processContext(revisions);
    await database.db.read((read) => points["on-start-db"](p, read as unknown as SchemaWriteHandle));
    return p;
  }

  /** The stored fee prices rows (`height: bytes`), and the process item's answer at each of `heights`. */
  async function stored(database: HelperDatabase, p: ProcessContext, heights: readonly bigint[]) {
    const reader = p.items.get(LEDGER_PARAMETERS_ITEM) as LedgerParameterReader;
    return database.db.read(async (read) => {
      const rows = await read.query("SELECT height, fee_prices FROM core_ledger_parameters.fee_prices ORDER BY height");
      const answers: Record<string, LedgerParametersAt | null> = {};
      for (const height of heights) answers[String(height)] = await reader.at(height, read);
      return {
        rows: rows.map((row) => `${String(row.height)}: ${Buffer.from(row.fee_prices as Uint8Array).toString("hex")}`),
        answers,
      };
    });
  }

  it("the database's row at h − 1, not the prices kept of an older block, when this process did not see the block before commit", async () => {
    // The fee prices move at every ledger 8 block and stay from the fork at 5 on: 4's differ from 5's, 6 repeats 5's.
    expect(feePrices(5n)).not.toBe(feePrices(4n));
    expect(feePrices(6n)).toBe(feePrices(5n));
    const database = await helperDatabase(backend, [CORE_LEDGER_PARAMETERS]);
    const p = await started(database, [revision(4n, null)]);
    for (let height = 1n; height < 4n; height++) await skipBlock(database);
    await processBlock(database, p, 4n, true);
    // Block 5 commits, but its on-after-db-write does not run: the prices kept are still 4's.
    await processBlock(database, p, 5n, true, false);
    await processBlock(database, p, 6n, false);
    expect(await stored(database, p, [4n, 5n, 6n])).toEqual({
      rows: [`4: ${feePrices(4n)}`, `5: ${feePrices(5n)}`],
      answers: { "4": answerOf(4n), "5": answerOf(5n), "6": answerOf(6n) },
    });
  });

  it("none at the first height after a gap in the module's configuration: that height's are stored, though the row before the gap holds the same", async () => {
    // Configured for 5 and 6, then from 8: the prices stay from 5 on, so only the gap makes 8 store a row.
    expect(feePrices(8n)).toBe(feePrices(5n));
    const database = await helperDatabase(backend, [CORE_LEDGER_PARAMETERS]);
    const p = await started(database, [revision(5n, 6n), revision(8n, null)]);
    for (let height = 1n; height < 5n; height++) await skipBlock(database);
    await processBlock(database, p, 5n, true);
    await processBlock(database, p, 6n, true);
    await skipBlock(database);
    await processBlock(database, p, 8n, true);
    expect(await stored(database, p, [5n, 6n, 7n, 8n])).toEqual({
      rows: [`5: ${feePrices(5n)}`, `8: ${feePrices(8n)}`],
      answers: { "5": answerOf(5n), "6": answerOf(6n), "7": null, "8": answerOf(8n) },
    });
  });
});

describe("the statements' results", () => {
  it("selectFeePrices: null without a row, a copy of the stored bytes with one", async () => {
    expect(await selectFeePrices(handle(3n), 3n)).toBeNull();
    const stored = new Uint8Array(80).fill(7);
    const read = await selectFeePrices(handle(3n, [{ fee_prices: stored }]) as ReadHandle, 3n);
    expect(read).toEqual(stored);
    expect(read).not.toBe(stored);
  });

  it("feePricesOf refuses bytes that are not five fixed-point numbers", () => {
    expect(() => feePricesOf(new Uint8Array(79))).toThrow("fee prices are 80 bytes, not 79");
    expect(feePricesOf(new Uint8Array(80)).overallPrice).toBe(0n);
  });
});
