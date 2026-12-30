import type { AlignedValue, AlignmentSegment } from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import * as v8 from "../../vendor/ledger/v8/pkg/midnight_ledger_wasm_fs.js";
import * as v9 from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { ALIGNED_VALUE_TAG } from "../../src/ledger/aligned-value.js";
import { hex } from "./node-format.js";

// Contract states with a value of every kind, built with the ledger packages, for the tests that read their fields.

/** The two packages, as one type: what these tests call is the same in both. */
export const LEDGERS = [
  { ledger: "v8", api: v8 as unknown as typeof v9 },
  { ledger: "v9", api: v9 },
] as const;

const littleEndian = (value: bigint): Uint8Array => {
  const bytes: number[] = [];
  for (let rest = value; rest > 0n; rest >>= 8n) bytes.push(Number(rest & 0xffn));
  return Uint8Array.from(bytes);
};
/** A `Uint` of `length` bytes. */
export const uint = (value: bigint | number, length = 1): AlignedValue => ({ value: [littleEndian(BigInt(value))], alignment: [{ tag: "atom", value: { tag: "bytes", length } }] });
/** `Bytes<n>` for `n` bytes: as the ledger holds them, without their trailing zero bytes. */
export const bytes = (value: Uint8Array): AlignedValue => ({
  value: [value.slice(0, value.findLastIndex((byte) => byte !== 0) + 1)],
  alignment: [{ tag: "atom", value: { tag: "bytes", length: value.length } }],
});

/** An integer with two flags above it, as `base-crypto` `fab/serialize.rs` writes it, in the fewest bytes. */
export function flagged(flags: number, int: number): number[] {
  if (int < 32) return [flags | int];
  const first = flags | 0x20 | (int & 31);
  return int < 4096 ? [first, int >> 5] : [first, 0x80 | ((int >> 5) & 127), int >> 12];
}
const list = (flags: number, items: number[][]): number[] => (items.length === 1 ? (items[0] as number[]) : [...flagged(flags, items.length), ...items.flat()]);
const atom = (value: Uint8Array): number[] => (value.length === 1 && value[0]! > 0 && value[0]! < 32 ? [value[0]!] : [...flagged(0x40, value.length), ...value]);
const alignment = (segments: readonly AlignmentSegment[]): number[] =>
  list(0xc0, segments.map((segment) => {
    if (segment.tag === "option") return [...flagged(0x80, segment.value.length), ...segment.value.flatMap(alignment)];
    return segment.value.tag === "bytes" ? flagged(0, segment.value.length) : [segment.value.tag === "field" ? 0x41 : 0x40];
  }));
/** An `AlignedValue`'s serialization without its tag, written apart from `src/`. */
export const bodyOf = (value: AlignedValue): Uint8Array => Uint8Array.from([...list(0x80, value.value.map(atom)), ...alignment(value.alignment)]);
/** An `AlignedValue`'s tagged serialization. */
export const taggedOf = (value: AlignedValue): Uint8Array => Uint8Array.from(Buffer.concat([Buffer.from(ALIGNED_VALUE_TAG), bodyOf(value)]));

const filled = (length: number, byte: number): Uint8Array => new Uint8Array(length).fill(byte);
/** A map key, and an entry of `MAP` it leads to. */
export const ENTRY = bytes(filled(32, 0x4b));
/** A key of the shape of `ENTRY`'s that no map holds. */
export const STRANGER = bytes(filled(32, 0x07));
/** A key of two values, one of them a field element. */
export const PAIR: AlignedValue = { value: [littleEndian(5n), littleEndian(300n)], alignment: [{ tag: "atom", value: { tag: "field" } }, { tag: "atom", value: { tag: "bytes", length: 2 } }] };
/** The positions of the trees that have a leaf. */
export const LEAVES = [0, 1, 4, 15] as const;
/** The bytes of the cell that is a node of its own, over the 1,024 bytes the ledger embeds. */
export const LARGE = filled(1_500, 0xcd);

/** Where `contractFields`' state holds each kind of value. */
export const FIELD = { counter: 0, map: 1, tree: 2, nothing: 3, large: 4, manyEntries: 5, collapsedTree: 6, emptyTree: 7, emptyMap: 8, items: 9, last: 14 } as const;

/** A contract's state under `api`: 15 fields, the most an array holds, one of each kind at `FIELD`'s indexes and an empty value elsewhere. */
export function contractFields(api: typeof v9) {
  const { StateValue, StateMap, StateBoundedMerkleTree } = api;
  const cell = (value: AlignedValue) => StateValue.newCell(value);
  const array = (...items: ReturnType<typeof cell>[]) => items.reduce((all, item) => all.arrayPush(item), StateValue.newArray());
  const tree = LEAVES.reduce((all, position) => all.update(BigInt(position), bytes(filled(32, 0xa0 + position))), new StateBoundedMerkleTree(4));
  const map = new StateMap()
    .insert(ENTRY, cell(uint(77, 8)))
    .insert(PAIR, array(cell(uint(1)), cell(uint(2)), array(cell(uint(3)))))
    .insert(uint(5), StateValue.newNull());
  let many = new StateMap();
  for (let i = 0; i < 300; i++) many = many.insert(uint(i, 4), cell(uint(i * 1_000, 8)));
  const fields: Record<number, ReturnType<typeof cell>> = {
    [FIELD.counter]: cell(uint(10_539, 8)),
    [FIELD.map]: StateValue.newMap(map),
    [FIELD.tree]: StateValue.newBoundedMerkleTree(tree),
    [FIELD.large]: cell(bytes(LARGE)),
    [FIELD.manyEntries]: StateValue.newMap(many),
    [FIELD.collapsedTree]: StateValue.newBoundedMerkleTree(tree.rehash().collapse(0n, 3n)),
    [FIELD.emptyTree]: StateValue.newBoundedMerkleTree(new StateBoundedMerkleTree(32)),
    [FIELD.emptyMap]: StateValue.newMap(new StateMap()),
    [FIELD.items]: array(cell(uint(0)), cell(uint(31)), cell(uint(32))),
    [FIELD.last]: cell(bytes(filled(32, 0x20))),
  };
  return array(...Array.from({ length: 15 }, (_, i) => fields[i] ?? StateValue.newNull()));
}

/** `value` as the state of the contract `address` in a ledger state under `api`: the key of the state's node, and the nodes as the database stores them. */
export function storedState(api: typeof v9, address: Uint8Array, value: ReturnType<typeof contractFields>) {
  const state = api.LedgerState.blank("contract-fields").updateIndex(hex(address), new api.ChargedState(value), new Map());
  const key = api.contractStateKey(state, address) as Uint8Array;
  api.persistKey(key);
  return { key, nodes: api.flushNodes().inserts };
}

/** What `path` leads to in `value` by the package's own VM (its `idx` instruction): a value's tagged bytes, null, or `error`. */
export function valueByVm(api: typeof v9, value: ReturnType<typeof contractFields>, path: readonly AlignedValue[]): Uint8Array | null | "error" {
  const stack = new api.VmStack();
  stack.push(value, false);
  const idx = { idx: { cached: false, pushPath: false, path: path.map((key) => ({ tag: "value" as const, value: key })) } };
  try {
    const found = api.runProgram(stack, [idx], api.CostModel.initialCostModel()).stack.get(0);
    if (found?.type() === "null") return null;
    return found?.type() === "cell" ? taggedOf(found.asCell()) : "error";
  } catch {
    return "error";
  }
}
