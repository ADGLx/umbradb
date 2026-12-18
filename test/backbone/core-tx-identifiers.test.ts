import { describe, expect, it } from "vitest";
import { identifierRowsOf } from "../../src/backbone/core-tx-identifiers/core-tx-identifiers.js";
import type { ParsedTransaction } from "../../src/ledger/types.js";

/**
 * `core-tx-identifiers`' rows of a block: one per identifier, numbered from 0 within its transaction in the adapter's
 * order; none for a transaction without identifiers; a block refused, naming the transaction and the adapter's reason,
 * when one transaction's identifiers were not read.
 */

const id = (byte: number): Uint8Array => Uint8Array.of(0, ...new Uint8Array(32).fill(byte));
const tx = (index: number, identifiers: ParsedTransaction["identifiers"]) => ({ index, identifiers });

describe("core-tx-identifiers", () => {
  it("gives one row per identifier, in the adapter's order, and none for a transaction without any", () => {
    const rows = identifierRowsOf(7n, { transactions: [tx(0, []), tx(1, [id(1), id(2)]), tx(2, [id(3)])] as never });
    expect(rows).toEqual([
      { txIndex: 1, seq: 0, identifier: id(1) },
      { txIndex: 1, seq: 1, identifier: id(2) },
      { txIndex: 2, seq: 0, identifier: id(3) },
    ]);
    expect(identifierRowsOf(7n, { transactions: [] })).toEqual([]);
  });

  it("refuses a block with a transaction whose identifiers the adapter did not read, naming it and the reason", () => {
    const parsed = { transactions: [tx(0, [id(1)]), tx(1, { unread: "an identifier is not hex" })] as never };
    expect(() => identifierRowsOf(9n, parsed)).toThrow(/block 9, transaction 1: .*identifiers: an identifier is not hex/);
  });
});
