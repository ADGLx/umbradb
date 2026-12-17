import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LOG_EVENT_TYPES } from "../../../src/backbone/contract-logs/sql.js";
import { decodeEventFields, EVENT_LAYOUTS, FIELDS_ERRORS } from "../../../src/features/mod-contracts/decode.js";
import { EventFields } from "../../../src/features/mod-contracts/schemas.js";
import { DECODER_CASES, dataOf } from "./decoder-cases.js";

/**
 * `mod-contracts`' event decoder on its recorded cases (`./decoder-cases.ts`): every type's fields from atoms the v9
 * ledger package serialized, each reason for no fields, and the layouts' sizes and shortest reads as MIP-0002 and the
 * official indexer give them. The decoder never throws on any data, and its fields are written by the answer's schema.
 */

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
        const decoded = decodeEventFields(type, version, data);
        if (decoded.fields === null) expect(FIELDS_ERRORS).toContain(decoded.fieldsError);
        else expect(() => z.encode(EventFields, decoded.fields as never)).not.toThrow();
      }),
      { seed: 83_0083, numRuns: 400 },
    );
  });
});
