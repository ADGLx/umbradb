import { describe, expect, it } from "vitest";
import {
  CORE_LEDGER_PARAMETERS,
  feePricesOf,
  LEDGER_PARAMETERS_ITEM,
  type LedgerParameterReader,
  ledgerParameterReaderOf,
  selectFeePrices,
} from "../../src/backbone/core-ledger-parameters/index.js";
import type { BlockWriteHandle, ReadHandle, SchemaWriteHandle } from "../../src/db/api.js";
import type { BlockContext, PointCallbacks, ProcessContext } from "../../src/modules/declaration.js";
import type { TopicSink } from "../../src/modules/topic.js";

// `core-ledger-parameters`' points and reads without a database: what each refuses when used out of order, what the
// `process` item answers before anything is stored, and the statements' results with and without a row.

const points = CORE_LEDGER_PARAMETERS.points as PointCallbacks;

/** A process context whose `publish` keeps what it is given. */
function processContext(): ProcessContext {
  const items = new Map<string, unknown>();
  return { items, revisions: [], publish: (item, value) => void items.set(item, value), provided: () => false };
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
