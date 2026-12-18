import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LOG_EVENT_TYPES } from "../../../src/backbone/contract-logs/sql.js";
import { decodeEvent, decodeEventFields, EVENT_LAYOUTS, FIELDS_ERRORS } from "../../../src/features/mod-contracts/decode.js";
import { EventFields } from "../../../src/features/mod-contracts/schemas.js";
import { DECODER_CASES, dataOf, normal } from "./decoder-cases.js";

/**
 * `mod-contracts`' event decoder on its recorded cases (`./decoder-cases.ts`): every type's fields from atoms the v9
 * ledger package serialized, each reason for no fields, and the layouts' sizes and shortest reads as MIP-0002 and the
 * official indexer give them. The decoder never throws on any data, and its fields are written by the answer's schema.
 * The logged bytes it gives are the atom the case was written from, for every type and version, and null for stored
 * data that holds no cell of one atom.
 */

/** 32 bytes of `a`, 32 of `b`, then `tail`. */
const cat32 = (a: number, b: number, tail: number[]): Uint8Array => Uint8Array.from([...new Uint8Array(32).fill(a), ...new Uint8Array(32).fill(b), ...tail]);

describe("the event decoder's layouts", () => {
  it("are MIP-0002's sizes, the shortest read only for the three unshielded types with an Either", () => {
    expect(Object.fromEntries(Object.entries(EVENT_LAYOUTS).map(([type, layout]) => [type, [layout.size, layout.shortest]]))).toEqual({
      ShieldedSpend: [32, 0],
      ShieldedReceive: [578, 0],
      ShieldedMint: [81, 0],
      ShieldedBurn: [49, 0],
      UnshieldedSpend: [145, 129],
      UnshieldedReceive: [145, 129],
      UnshieldedMint: [80, 0],
      UnshieldedBurn: [113, 97],
      Misc: [288, 0],
    });
  });
});

describe("the event decoder's recorded cases", () => {
  it.each(DECODER_CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(decodeEventFields(c.eventType, c.version, c.data)).toEqual(c.expected);
    expect(decodeEvent(c.eventType, c.version, c.data)).toEqual({ data: c.atom, ...c.expected });
    if (c.expected.fields !== null) {
      // The answer's schema writes them: amounts as digits.
      const written = z.encode(EventFields, c.expected.fields as never) as Record<string, unknown>;
      for (const [name, value] of Object.entries(c.expected.fields)) {
        expect(written[name]).toEqual(typeof value === "bigint" ? value.toString() : value);
      }
    }
  });

  it("cover every event type, both Either branches, both Maybe states, and every reason for no fields", () => {
    const fielded = DECODER_CASES.filter((c) => c.expected.fields !== null);
    expect(new Set(fielded.map((c) => c.eventType))).toEqual(new Set(LOG_EVENT_TYPES));
    expect(new Set(DECODER_CASES.flatMap((c) => (c.expected.fields === null ? [c.expected.fieldsError] : [])))).toEqual(new Set(FIELDS_ERRORS));
    const values = fielded.flatMap((c) => Object.values(c.expected.fields ?? {}));
    expect(values.filter((v) => typeof v === "object" && v !== null).map((v) => (v as { kind: string }).kind).sort()).toEqual(
      expect.arrayContaining(["contract", "user"]),
    );
    expect(values).toContain(null);
    expect(values.some((v) => typeof v === "bigint" && v >= 1n << 127n)).toBe(true);
  });

  it("give the logged bytes whether or not the fields decode, and none without a cell of one atom", () => {
    const of = (name: string) => DECODER_CASES.find((c) => c.name.startsWith(name)) as (typeof DECODER_CASES)[number];
    // The reviewer's example: an UnshieldedMint's 80 bytes, stored as 134 of serialization, served as the atom.
    const mint = cat32(0xaa, 0xbb, [0x80, 0x1a, 0x06]);
    expect(dataOf(mint, 80)).toHaveLength(134);
    expect(decodeEvent("UnshieldedMint", 1, dataOf(mint, 80))).toMatchObject({ data: mint, fields: { amount: 400_000n } });
    for (const name of ["unknown-version: Misc", "too-long: a Misc", "too-short: UnshieldedBurn"]) {
      expect(decodeEvent(of(name).eventType, of(name).version, of(name).data).data, name).toEqual(of(name).atom);
      expect(of(name).atom, name).not.toBeNull();
    }
    for (const name of ["unknown-serialization: bytes", "unknown-serialization: a tag", "not-a-cell: a null", "not-a-cell: a cell of two", "Unpaused"]) {
      expect(decodeEvent(of(name).eventType, of(name).version, of(name).data).data, name).toBeNull();
    }
    // A value of zero bytes only is an empty atom, not a missing one.
    expect(decodeEvent("ShieldedSpend", 1, of("ShieldedSpend all zero").data).data).toEqual(new Uint8Array(0));
  });

  it("decode a value ending in zero bytes, which the ledger stores shorter, to its full size", () => {
    const c = DECODER_CASES.find((x) => x.name === "ShieldedSpend whose nullifier ends in a zero byte");
    expect(c?.data.length).toBeLessThan(dataOf(new Uint8Array(32).fill(1)).length);
    expect((decodeEventFields("ShieldedSpend", 1, c!.data).fields as { nullifier: string }).nullifier).toMatch(/^0x[0-9a-f]{62}00$/);
  });
});

describe("the event decoder on any data", () => {
  it("never throws, and gives fields or one of its reasons", () => {
    fc.assert(
      fc.property(fc.constantFrom(...LOG_EVENT_TYPES), fc.integer({ min: 0, max: 3 }), fc.uint8Array({ maxLength: 700 }), fc.boolean(), (type, version, bytes, asCell) => {
        const data = asCell ? dataOf(bytes) : bytes;
        const decoded = decodeEvent(type, version, data);
        expect(decodeEventFields(type, version, data)).toEqual(decoded.fields === null ? { fields: null, fieldsError: decoded.fieldsError } : { fields: decoded.fields });
        if (decoded.fields === null) expect(FIELDS_ERRORS).toContain(decoded.fieldsError);
        else expect(() => z.encode(EventFields, decoded.fields as never)).not.toThrow();
        // The logged bytes: the atom a cell was written from; for other bytes, null unless they happen to hold a cell.
        if (asCell) expect(decoded.data).toEqual(normal(bytes));
        else expect(decoded.data === null || decoded.data instanceof Uint8Array).toBe(true);
      }),
      { seed: 83_0083, numRuns: 400 },
    );
  });
});
