import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dustInitialNonce, dustRegistrations } from "../../../src/features/mod-unshielded/dust.js";
import * as v9 from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";

/** `mod-unshielded`'s Dust registration flag: the output's Dust initial nonce, and the read of first coins by it. */

const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe("an output's Dust initial nonce", () => {
  it("is the v9 ledger's dustInitialNonce", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.nat({ max: 0xffff_ffff }), (intentHash, outputNo) => {
        expect(hex(dustInitialNonce(intentHash, outputNo))).toBe(v9.dustInitialNonce(BigInt(outputNo), hex(intentHash)));
      }),
    );
  });
});

describe("dustRegistrations", () => {
  const a = { intentHash: hash(1), outputNo: 0 };
  const b = { intentHash: hash(1), outputNo: 1 };
  const c = { intentHash: hash(2), outputNo: 0 };

  it("is true for an output whose nonce has a first coin stored in the era, in the outputs' order, in one read of the unknown nonces", async () => {
    const reads: unknown[][] = [];
    const read = {
      query: async (_sql: string, params?: unknown[]) => {
        reads.push(params ?? []);
        return [{ initial_nonce: dustInitialNonce(b.intentHash, b.outputNo) }];
      },
    };
    expect(await dustRegistrations(read, [a, b, c, b], 40n, [dustInitialNonce(c.intentHash, c.outputNo)])).toEqual([false, true, true, true]);
    // The known nonce of c is not read; b is read once; the read is bounded by the era's first height.
    expect(reads.map(([nonces, eraStart]) => [(nonces as Uint8Array[]).map(hex), eraStart])).toEqual([
      [[a, b].map((o) => hex(dustInitialNonce(o.intentHash, o.outputNo))), 40n],
    ]);
  });

  it("reads nothing when every nonce is known, or there is no output", async () => {
    const read = { query: async () => expect.unreachable("no read") };
    expect(await dustRegistrations(read, [a], 0n, [dustInitialNonce(a.intentHash, a.outputNo)])).toEqual([true]);
    expect(await dustRegistrations(read, [], 0n)).toEqual([]);
  });
});
