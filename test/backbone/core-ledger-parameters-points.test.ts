import { beforeAll, describe, expect, it } from "vitest";
import {
  CORE_LEDGER_PARAMETERS,
  feePricesOf,
  LEDGER_PARAMETERS_ITEM,
  type LedgerParameterReader,
  ledgerParameterReaderOf,
  parametersOf,
  selectFeePrices,
} from "../../src/backbone/core-ledger-parameters/index.js";
import { LEDGER_STATE_ITEM } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { BlockWriteHandle, ReadHandle, SchemaWriteHandle } from "../../src/db/api.js";
import type { BlockContext, PointCallbacks, ProcessContext } from "../../src/modules/declaration.js";
import type { TopicSink } from "../../src/modules/topic.js";
import { type ChainBlock, parameterChain } from "./ledger-parameters-chain.js";

// `core-ledger-parameters`' points and reads without a database: what each refuses when used out of order, what the
// `process` item answers before anything is stored, and the statements' results with and without a row.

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
  ({ height, hash: new Uint8Array(32), parentHash: new Uint8Array(32), items: new Map(), settings: {}, active: () => true, continues: true }) as BlockContext;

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

describe("the fee prices a block's are compared with", () => {
  let chain: ChainBlock[];
  beforeAll(async () => {
    chain = await parameterChain(6);
  }, 120_000);

  /** Block `height` of the chain, its `ledger-state` item in place, continuing the block before or not. */
  const chainBlock = (height: number, continues: boolean): BlockContext =>
    ({ ...block(BigInt(height)), items: new Map([[LEDGER_STATE_ITEM, (chain[height] as ChainBlock).item]]), continues }) as BlockContext;
  const feePrices = (height: number): Uint8Array => parametersOf(chainBlock(height, true)).feePrices;

  /**
   * A handle at committed height `height` that answers the fee prices statement with `stored` (and records the heights
   * it was asked at), every other statement with no row, and records the statements executed.
   */
  function recording(height: bigint | null, stored: Uint8Array | null) {
    const asked: unknown[] = [];
    const executed: string[] = [];
    const h: SchemaWriteHandle = {
      height,
      query: async (sql: string, params?: readonly unknown[]) => {
        if (!sql.includes("fee_prices FROM")) return [];
        asked.push(params?.[0]);
        return stored === null ? [] : [{ fee_prices: stored }];
      },
      execute: async (sql: string) => {
        executed.push(sql.split(" (")[0] as string);
        return 1;
      },
    };
    return { h, asked, executed };
  }

  it("the database's row at h − 1, not the prices kept of an older block, when the block before was not this process's last", async () => {
    // The fee prices move at every ledger 8 block and stay from the fork at 5 on: 4's differ from 5's, 6 repeats 5's.
    expect(feePrices(5)).not.toEqual(feePrices(4));
    expect(feePrices(6)).toEqual(feePrices(5));
    const p = processContext();
    await points["on-start-db"](p, handle(null));
    const four = recording(3n, feePrices(3));
    await points["on-compute"](p, chainBlock(4, true), four.h, { put: () => {} });
    await points["on-db-write"](p, chainBlock(4, true), four.h as BlockWriteHandle, {} as TopicSink);
    await points["on-after-db-write"](p, chainBlock(4, true), handle(4n) as ReadHandle);
    expect(four.executed).toContain("INSERT INTO core_ledger_parameters.fee_prices");

    // Block 5 committed without this process seeing it after (its prices are in the database), then block 6.
    const six = recording(5n, feePrices(5));
    await points["on-compute"](p, chainBlock(6, false), six.h, { put: () => {} });
    await points["on-db-write"](p, chainBlock(6, false), six.h as BlockWriteHandle, {} as TopicSink);
    expect(six.asked).toEqual([5n]);
    expect(six.executed).not.toContain("INSERT INTO core_ledger_parameters.fee_prices");
  });

  it("none at the first height after a gap in the module's configuration: that height's are stored, whatever the row before the gap holds", async () => {
    // Configured to 4, then from 6: the last row before 6 holds 4's prices at best, and 6 starts a range of its own.
    const p = processContext([revision(0n, 4n), revision(6n, null)]);
    await points["on-start-db"](p, handle(null));
    const six = recording(5n, feePrices(6));
    await points["on-compute"](p, chainBlock(6, false), six.h, { put: () => {} });
    await points["on-db-write"](p, chainBlock(6, false), six.h as BlockWriteHandle, {} as TopicSink);
    expect(six.asked).toEqual([]);
    expect(six.executed).toContain("INSERT INTO core_ledger_parameters.fee_prices");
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
