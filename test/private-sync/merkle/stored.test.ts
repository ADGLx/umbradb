import { describe, expect, it } from "vitest";
import { rootFromStored } from "../../../src/private-sync/merkle/index.js";
import { hex } from "./fake-hash.js";

/**
 * Roots as `core-ledger-state`'s tree tables store them: the ledger's untagged serialization, a SCALE compact integer of the
 * element's little-endian bytes.
 */

const le = (value: bigint): string => {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return hex(out);
};

describe("a stored root", () => {
  it("the zero root is one byte 00", () => {
    expect(hex(rootFromStored(Uint8Array.of(0)))).toBe(le(0n));
  });

  it("a 32-byte element: 0x73, then its 32 little-endian bytes (a root stored on Preprod)", () => {
    const stored = Buffer.from("739f2e5ef35bfbbf644a247db1d1cd6c01f0ada54b4a49290f9ad71a03275b7450", "hex");
    expect(hex(rootFromStored(stored))).toBe(stored.subarray(1).toString("hex"));
  });

  it("the short forms of small values, and a value of 5 to 31 bytes", () => {
    expect(hex(rootFromStored(Uint8Array.of(63 << 2)))).toBe(le(63n));
    expect(hex(rootFromStored(Uint8Array.of(((64 << 2) | 1) & 0xff, (64 << 2) >> 8)))).toBe(le(64n));
    const v = 2n ** 20n;
    const x = (v << 2n) | 2n;
    expect(hex(rootFromStored(Uint8Array.of(Number(x & 0xffn), Number((x >> 8n) & 0xffn), Number((x >> 16n) & 0xffn), Number(x >> 24n))))).toBe(le(v));
    expect(hex(rootFromStored(Uint8Array.of(3, 0, 0, 0, 0x40)))).toBe(le(2n ** 30n));
    expect(hex(rootFromStored(Uint8Array.of((1 << 2) | 3, 1, 2, 3, 4, 5)))).toBe(le(0x0504030201n));
  });

  it("refuses an empty, truncated, over-long or non-canonical encoding", () => {
    expect(() => rootFromStored(new Uint8Array(0))).toThrow(/empty/);
    expect(() => rootFromStored(Uint8Array.of(0, 0))).toThrow(/form has 1/);
    expect(() => rootFromStored(Uint8Array.of(0x73, 1))).toThrow(/form has 33/);
    expect(() => rootFromStored(Uint8Array.of(0x77, ...new Uint8Array(33).fill(1)))).toThrow(/33 value bytes/);
    expect(() => rootFromStored(Uint8Array.of(0x73, ...new Uint8Array(32)))).toThrow(/not canonical/);
    expect(() => rootFromStored(Uint8Array.of(3, 0, 0, 0, 0x3f))).toThrow(/not canonical/);
    expect(() => rootFromStored(Uint8Array.of(1, 0))).toThrow(/not canonical/);
    expect(() => rootFromStored(Uint8Array.of(2, 0, 0, 0))).toThrow(/not canonical/);
  });
});
