import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type AlignedValue as Read, bytes32Body, readAlignedValue, tagged, u64Of } from "../../src/ledger/aligned-value.js";
import * as v9 from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { bodyOf, bytes, PAIR, taggedOf, uint } from "./contract-fields.js";
import { hex, scaleIn, scaleWidth } from "./node-format.js";

/**
 * `AlignedValue`'s serialization read without the ledger package: the bytes of known values, and the ledger package's
 * own reading as the judge of any others, valid or not. The package reads one inside a state value's cell.
 */

const SEED = 20261224;
const TAG = "midnight:fab-aligned-value[v1]:";
const read = (body: string): Read | undefined => readAlignedValue(Uint8Array.from(Buffer.concat([Buffer.from(TAG), Buffer.from(body, "hex")])));

/** Whether the ledger package takes `body` as an `AlignedValue`: the tagged serialization of a cell that holds it. */
function takenByLedger(body: Uint8Array): boolean {
  const cell = Buffer.concat([Buffer.from(CELL_TAG), Uint8Array.of(2 << 2, 0), scaleIn(body.length, scaleWidth(body.length)), body, Uint8Array.of(1 << 2, 0, 1 << 2, 1)]);
  try {
    v9.decodeLogItem(Uint8Array.from(cell));
    return true;
  } catch {
    return false;
  }
}
const CELL_TAG = (() => {
  const text = Buffer.from(v9.serializeStateValue(v9.StateValue.newNull())).toString("latin1");
  return text.slice(0, text.indexOf(":", "midnight:".length) + 1);
})();

describe("an AlignedValue's serialization", () => {
  it("is the ledger's: numbers in 1 and 8 bytes, 32 bytes, and a value of two parts", () => {
    const cases = [
      [uint(4), "0401"], [uint(0), "4001"], [uint(31), "1f01"], [uint(32), "412001"], [uint(10_539, 8), "422b2908"],
      [bytes(new Uint8Array(32).fill(0x4b)), `6001${"4b".repeat(32)}2001`],
      [PAIR, "8205422c01c24102"],
    ] as const;
    for (const [value, body] of cases) {
      expect(hex(bodyOf(value))).toBe(body);
      // The package's own bytes of a cell with the value end with the value's node and the cell's.
      expect(hex(v9.serializeStateValue(v9.StateValue.newCell(value)))).toContain(`${body}04000401`);
      expect(read(body)).toEqual({ body: new Uint8Array(Buffer.from(body, "hex")), atoms: value.value });
      expect(hex(tagged(bodyOf(value)))).toBe(hex(taggedOf(value)));
    }
  });

  it.each([
    ["no tag", Uint8Array.of(4, 1)],
    ["another tag", Uint8Array.from(Buffer.from("midnight:fab-aligned-value[v2]:\x04\x01", "latin1"))],
    ["the tag alone", Uint8Array.from(Buffer.from(TAG))],
    ["no bytes", new Uint8Array(0)],
  ])("is refused with %s", (_name, given) => expect(readAlignedValue(given)).toBeUndefined());

  it.each([
    ["a byte left at the end", "040100"], ["a missing alignment", "04"], ["an atom cut short", "422b"],
    ["a number too large for its alignment", "422b2901"], ["an atom with a trailing zero byte", "42040002"],
    ["a small byte written as a long atom", "410401"], ["a zero written as a small byte", "0001"],
    ["an integer longer than it needs", "602000"], ["a list of one", "810401"], ["fewer atoms than alignments", "04c20101"],
    ["more atoms than alignments", "82040401"], ["an alignment that is no type", "0442"],
  ])("is refused with %s, by the ledger too", (_name, body) => {
    expect(read(body)).toBeUndefined();
    expect(takenByLedger(Uint8Array.from(Buffer.from(body, "hex")))).toBe(false);
  });

  it(`is taken and refused as the ledger package does, for any bytes (seed ${SEED})`, () => {
    const atom = fc.oneof(fc.uint8Array({ maxLength: 3 }), fc.uint8Array({ minLength: 30, maxLength: 70 })).map((value) => value.slice(0, value.findLastIndex((byte) => byte !== 0) + 1));
    const { alignment } = fc.letrec<{ alignment: v9.Alignment; segment: v9.AlignmentSegment }>((tie) => ({
      alignment: fc.array(tie("segment"), { maxLength: 3 }),
      segment: fc.oneof(
        { maxDepth: 3, depthSize: "small" },
        fc.nat({ max: 5_000 }).map((length): v9.AlignmentSegment => ({ tag: "atom", value: { tag: "bytes", length } })),
        fc.constantFrom<v9.AlignmentSegment[]>({ tag: "atom", value: { tag: "field" } }, { tag: "atom", value: { tag: "compress" } }),
        fc.array(tie("alignment"), { maxLength: 3 }).map((value): v9.AlignmentSegment => ({ tag: "option", value })),
      ),
    }));
    const spelled = fc.record({ value: fc.array(atom, { maxLength: 4 }), alignment }).map(bodyOf);
    // Values that fit their alignment, among them ones with a choice between two types.
    const fitted = fc
      .array(fc.tuple(atom, fc.nat({ max: 4 }), fc.boolean()), { maxLength: 4 })
      .map((parts) => {
        const type = (length: number): v9.AlignmentSegment => ({ tag: "atom", value: { tag: "bytes", length } });
        return bodyOf({
          value: parts.flatMap(([value, , choice]) => (choice ? [Uint8Array.of(1), value] : [value])),
          alignment: parts.map(([value, more, choice]) => (choice ? { tag: "option", value: [[type(1)], [type(value.length + more)]] } : type(value.length + more))),
        });
      });
    const changed = fc.tuple(fc.oneof(spelled, fitted), fc.nat(), fc.nat({ max: 255 }), fc.constantFrom("set", "drop", "add")).map(([body, at, byte, how]) => {
      const list = [...body];
      if (how === "set") list[at % list.length] = byte;
      else if (how === "drop") list.splice(at % list.length, 1);
      else list.splice(at % (list.length + 1), 0, byte);
      return Uint8Array.from(list);
    });
    let taken = 0;
    const cases = 6_000;
    fc.assert(
      fc.property(fc.oneof(spelled, fitted, changed, fc.uint8Array({ maxLength: 6 })), (body) => {
        const value = readAlignedValue(tagged(body));
        expect(value !== undefined, hex(body)).toBe(takenByLedger(body));
        if (value !== undefined) taken++;
      }),
      { seed: SEED, numRuns: cases },
    );
    expect(taken).toBeGreaterThan(cases / 5);
    expect(taken).toBeLessThan((4 * cases) / 5);
  });

  it("gives a u64 of one atom of at most 8 bytes, whatever its type", () => {
    const u64 = (value: v9.AlignedValue) => u64Of(readAlignedValue(taggedOf(value)) as Read);
    expect([uint(0), uint(7), uint(10_539, 8), uint(2n ** 64n - 1n, 16)].map(u64)).toEqual([0n, 7n, 10_539n, 2n ** 64n - 1n]);
    expect([uint(2n ** 64n, 16), PAIR, { value: [], alignment: [] }].map(u64)).toEqual([undefined, undefined, undefined]);
  });

  it("writes 32 bytes as the Bytes<32> the ledger makes of a hash", () => {
    for (const hash of [new Uint8Array(32), new Uint8Array(32).fill(1), ...[1, 31, 32, 255].map((first) => Uint8Array.of(first, ...new Uint8Array(31))), Uint8Array.from([...new Uint8Array(30).fill(9), 0, 0])]) {
      expect(hex(bytes32Body(hash))).toBe(hex(bodyOf(bytes(hash))));
    }
  });
});
