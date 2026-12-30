import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { childListForm, childRefKeys, childRefOffsets, EMBEDDED_NODE_BYTES, nodeSizeOf } from "../../src/ledger/node-refs.js";
import { RAW } from "./adapter-fixtures.js";
import { type Child, decodeChildren, encodeChildren, free, hex, LENGTH_BOUNDARIES, refsOf, scaleIn, spellingsOf } from "./node-format.js";

// The main thread reads a stored node's referenced keys from its serialized child list, without the ledger package,
// which it never loads; a miss prefetches those keys. The oracle is the independent node format
// (`./node-format.ts`) and the vendored package's own `childRefs` over the nodes a real state flushes.

/** The fast-check seed of the property below. */
const SEED = 20261026;

const key = fc.uint8Array({ minLength: 32, maxLength: 32 });
const child: fc.Arbitrary<Child> = fc.letrec<{ child: Child }>((tie) => ({
  child: fc.oneof(
    { depthSize: "small" },
    key.map((ref): Child => ({ ref })),
    fc
      .record({ data: fc.uint8Array({ maxLength: 80 }), children: fc.array(tie("child"), { maxLength: 3 }) })
      .map((direct): Child => ({ direct })),
  ),
})).child;

/** The keys at `offsets` of `children`, copied for the comparison. */
const keysAt = (children: Uint8Array, offsets: readonly number[]): string[] => offsets.map((at) => hex(children.subarray(at, at + 32)));
/** Each key at `offsets` as text read in place, one character per byte: the form the run computation keeps a key in. */
const textsAt = (children: Uint8Array, offsets: readonly number[]): string[] => {
  const view = Buffer.from(children.buffer, children.byteOffset, children.byteLength);
  return offsets.map((at) => view.toString("latin1", at, at + 32));
};
/** The same text of a key's own bytes. */
const textOf = (key: Uint8Array): string => Buffer.from(key).toString("latin1");

describe("childRefKeys: a stored node's referenced keys, read on the main thread", () => {
  it(`gives the by-reference keys of any child list, through embedded children, in order (seed ${SEED})`, () => {
    fc.assert(
      fc.property(fc.array(child, { maxLength: 6 }), (children) => {
        const bytes = encodeChildren(children);
        expect(childRefKeys(bytes).map(hex)).toEqual(refsOf(children).map(hex));
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  it("agrees with the vendored package's childRefs on every node a real genesis state flushes", () => {
    for (const [ledger, file] of [
      ["v8", "genesis_state_preview.mn"],
      ["v9", "genesis_state_undeployed.mn"],
    ] as const) {
      const raw = RAW[ledger];
      const state = raw.LedgerState.deserialize(readFileSync(new URL(`./fixtures/genesis/${file}`, import.meta.url)));
      raw.persistKey(raw.stateKey(state));
      const batch = raw.flushNodes();
      expect(batch.inserts.length).toBeGreaterThan(3);
      for (const node of batch.inserts) {
        // The package lists them in another order (its own walk); the keys are the same.
        expect(childRefKeys(node.children).map(hex).sort()).toEqual(raw.childRefs(node.children).map(hex).sort());
        expect(childRefKeys(node.children).map(hex)).toEqual(refsOf(decodeChildren(node.children)).map(hex));
        // Where the keys are, read in place (a package flushes a state's nodes once, so they are compared here).
        expect(keysAt(node.children, childRefOffsets(node.children))).toEqual(childRefKeys(node.children).map(hex));
      }
      raw.releaseKey(raw.stateKey(state));
      raw.flushNodes();
      free(state);
    }
  });

  // The size the ledger decides a node's form by (`storage-core/src/storable.rs` `child_from`), from the source: 2, the
  // payload, and each child as it is serialized: 33 bytes for a reference, 1 and the node itself for an embedded one,
  // whose payload's and children's numbers come first.
  const sizeOf = (data: Uint8Array, children: readonly Child[]): number =>
    2 + data.length + children.reduce((sum, of) => sum + encodeChildren([of]).length - 1, 0);
  const largestIn = (children: readonly Child[]): number =>
    Math.max(0, ...children.map((of) => ("ref" in of ? 0 : Math.max(sizeOf(of.direct.data, of.direct.children), largestIn(of.direct.children)))));

  it(`gives the size of a node and of the largest one it embeds, at any depth (seed ${SEED})`, () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 40 }), fc.array(child, { maxLength: 6 }), (data, children) => {
        const form = childListForm(encodeChildren(children));
        expect(nodeSizeOf(data.length, form.childBytes)).toBe(sizeOf(data, children));
        expect(form.largestEmbedded).toBe(largestIn(children));
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  it("every node a real genesis state flushes is in the one form its size gives, but the state's own root", () => {
    for (const [ledger, file] of [
      ["v8", "genesis_state_preview.mn"],
      ["v9", "genesis_state_undeployed.mn"],
    ] as const) {
      const raw = RAW[ledger];
      const state = raw.LedgerState.deserialize(readFileSync(new URL(`./fixtures/genesis/${file}`, import.meta.url)));
      raw.persistKey(raw.stateKey(state));
      const root = hex(raw.stateKey(state));
      let embeds = 0;
      const { inserts } = raw.flushNodes();
      for (const node of inserts) {
        const { childBytes, largestEmbedded } = childListForm(node.children);
        expect(largestEmbedded).toBeLessThanOrEqual(EMBEDDED_NODE_BYTES);
        embeds = Math.max(embeds, largestEmbedded);
        if (hex(node.key) !== root) expect(nodeSizeOf(node.data.length, childBytes)).toBeGreaterThan(EMBEDDED_NODE_BYTES);
      }
      // The limit is met from below too: a large node is embedded.
      if (inserts.length > 20) expect(embeds).toBeGreaterThan(512);
      raw.releaseKey(raw.stateKey(state));
      raw.flushNodes();
      free(state);
    }
  });

  it("refuses bytes that are no child list", () => {
    expect(() => childRefKeys(Uint8Array.of())).toThrow(/child list/);
    expect(() => childRefKeys(Uint8Array.of(4, 2))).toThrow(/child list/);
    expect(() => childRefKeys(Uint8Array.of(4, 0, 1, 2))).toThrow(/child list/);
    // One child, then a byte too many.
    expect(() => childRefKeys(Uint8Array.from([4, 0, ...new Array<number>(32).fill(7), 9]))).toThrow(/child list/);
    // A length that claims more children than there are bytes.
    expect(() => childRefKeys(Uint8Array.of(0b11, 0xff, 0xff, 0xff, 0xff))).toThrow(/child list/);
    // A two-byte length of 255 children in two bytes.
    expect(() => childRefKeys(Uint8Array.of(0xfd, 0x03))).toThrow(/a length of 255/);
    expect(childRefKeys(Uint8Array.of(0))).toEqual([]);
  });

  it("reads a length in the fewest bytes that spell it and refuses it in more, as the ledger does, for the number of children and an embedded payload's length: 0, 1, 63/64, 16383/16384 in each width", () => {
    for (const value of LENGTH_BOUNDARIES) {
      const refs = Array.from({ length: value }, (_, i) => new Uint8Array(32).fill(i & 0xff));
      const listed = Buffer.concat(refs.flatMap((ref) => [Uint8Array.of(0), ref]));
      for (const { width, canonical } of spellingsOf(value)) {
        const what = `${value} in ${width} bytes`;
        const count = Uint8Array.from(Buffer.concat([scaleIn(value, width), listed]));
        // One embedded child of `value` payload bytes and no child of its own.
        const payload = Uint8Array.from(Buffer.concat([Uint8Array.of(4, 1), scaleIn(value, width), new Uint8Array(value).fill(5), Uint8Array.of(0)]));
        if (canonical) {
          expect(childRefKeys(count).map(hex), what).toEqual(refs.map(hex));
          expect(childRefKeys(payload), what).toEqual([]);
        } else {
          const refused = new RegExp(`^not a ledger node's child list: a length of ${value} in ${width} bytes, more than it needs `);
          expect(() => childRefKeys(count), what).toThrow(refused);
          expect(() => childRefKeys(payload), what).toThrow(refused);
        }
      }
    }
    // The ledger's own two refusals, byte by byte: a second byte of 0 in 2 bytes, a third and a fourth of 0 in 4.
    expect(() => childRefKeys(Uint8Array.of(0b01, 0))).toThrow(/a length of 0 in 2 bytes, more than it needs/);
    expect(() => childRefKeys(Uint8Array.of(0b10, 0, 0, 0))).toThrow(/a length of 0 in 4 bytes, more than it needs/);
    expect(() => childRefKeys(Uint8Array.of(0xfe, 0xff, 0, 0))).toThrow(/a length of 16383 in 4 bytes, more than it needs/);
  });

  it("reads every SCALE length form: one, two and four bytes", () => {
    const refs = Array.from({ length: 70 }, (_, i) => ({ ref: new Uint8Array(32).fill(i) }));
    expect(childRefKeys(encodeChildren(refs)).map(hex)).toEqual(refs.map((r) => hex(r.ref)));
    const big = new Uint8Array(20_000).fill(3);
    const embedded: Child[] = [{ direct: { data: big, children: [{ ref: new Uint8Array(32).fill(9) }] } }];
    expect(childRefKeys(encodeChildren(embedded)).map(hex)).toEqual([hex(new Uint8Array(32).fill(9))]);
  });
});

describe("childRefOffsets: where a child list's referenced keys are, with no copy of a key", () => {
  it(`gives childRefKeys's keys, in its order, for any child list (seed ${SEED})`, () => {
    fc.assert(
      fc.property(fc.array(child, { maxLength: 6 }), (children) => {
        const bytes = encodeChildren(children);
        const keys = childRefKeys(bytes);
        const offsets = childRefOffsets(bytes);
        expect(keysAt(bytes, offsets)).toEqual(keys.map(hex));
        expect(textsAt(bytes, offsets)).toEqual(keys.map(textOf));
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  it("reads a list that is a view into a larger buffer, and keeps every byte value of a key apart as text", () => {
    // Every byte value once over eight keys: 0x80 to 0x9F are where a windows-1252 decoder would differ.
    const refs = Array.from({ length: 8 }, (_, k) => ({ ref: Uint8Array.from({ length: 32 }, (_, i) => k * 32 + i) }));
    const list = encodeChildren(refs);
    const padded = new Uint8Array(list.length + 11);
    padded.set(list, 7);
    const view = padded.subarray(7, 7 + list.length);
    const offsets = childRefOffsets(view);
    expect(offsets).toEqual(childRefOffsets(list));
    expect(keysAt(view, offsets)).toEqual(refs.map(({ ref }) => hex(ref)));
    const texts = textsAt(view, offsets);
    expect(texts).toEqual(refs.map(({ ref }) => textOf(ref)));
    expect(texts.map((text) => hex(Uint8Array.from(Buffer.from(text, "latin1"))))).toEqual(refs.map(({ ref }) => hex(ref)));
    expect(texts.every((text) => text.length === 32)).toBe(true);
    // The text's order is the bytes' order.
    expect([...texts].reverse().sort()).toEqual([...refs].map(({ ref }) => ref).sort((a, b) => Buffer.compare(a, b)).map(textOf));
  });

  it("refuses what childRefKeys refuses, with its words", () => {
    for (const bad of [
      Uint8Array.of(),
      Uint8Array.of(4, 2),
      Uint8Array.of(4, 0, 1, 2),
      Uint8Array.from([4, 0, ...new Array<number>(32).fill(7), 9]),
      Uint8Array.of(0b11, 0xff, 0xff, 0xff, 0xff),
      Uint8Array.of(0xfd, 0x03),
      Uint8Array.of(4, 1, 0b01, 0),
    ]) {
      let refusal = "";
      try {
        childRefKeys(bad);
      } catch (error) {
        refusal = (error as Error).message;
      }
      expect(refusal).toMatch(/child list/);
      expect(() => childRefOffsets(bad)).toThrow(refusal);
    }
    expect(childRefOffsets(Uint8Array.of(0))).toEqual([]);
  });
});
