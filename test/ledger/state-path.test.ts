import { describe, expect, it } from "vitest";
import { type AlignedValue as Read, readAlignedValue } from "../../src/ledger/aligned-value.js";
import { followPath, type StatePathResult, stateNodeOf } from "../../src/ledger/state-path.js";
import type { AlignedValue } from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { bytes, contractFields, ENTRY, FIELD, LARGE, LEAVES, LEDGERS, PAIR, storedState, STRANGER, taggedOf, uint, valueByVm } from "./contract-fields.js";
import { contractAddress } from "./ledger-states.js";
import { encodeChildren, hex } from "./node-format.js";

/**
 * A contract state's values by their paths, from the nodes the ledger packages store for one state of each kind of value
 * (`./contract-fields.ts`), under ledger 8 and 9. The package's own VM is the judge of every path.
 */

const readable = (path: readonly AlignedValue[]): Read[] => path.map((key) => readAlignedValue(taggedOf(key)) as Read);

/** Follows `path` over `nodes`, by their keys: its result, and the number of stored nodes it read. */
function follow(nodes: ReadonlyMap<string, { data: Uint8Array; children: Uint8Array }>, state: Uint8Array, path: readonly AlignedValue[]) {
  const following = followPath(state, readable(path));
  let read = 0;
  for (let step = following.next(); ; read++) {
    if (step.done) return { result: step.value, read };
    const node = nodes.get(hex(step.value));
    if (node === undefined) throw new Error(`no node ${hex(step.value)}`);
    step = following.next(stateNodeOf(node.data, node.children));
  }
}

describe.each(LEDGERS)("a path through a contract state of ledger $ledger", ({ ledger, api }) => {
  const value = contractFields(api);
  const { key, nodes } = storedState(api, contractAddress("fields"), value);
  const stored = new Map(nodes.map((node) => [hex(node.key), node]));
  const at = (...path: AlignedValue[]): StatePathResult => follow(stored, key, path).result;
  const given = (expected: AlignedValue): StatePathResult => ({ value: taggedOf(expected) });
  const COLLECTION = { error: "path resolves to a collection; provide a deeper path" };
  const NOT_INDEXED = { error: "only array, map, and merkle tree can be indexed" };
  const NOT_U64 = "failed to decode for built-in type u64 after successful typecheck";

  it("gives a cell by an array index, of any width, and inside nested arrays", () => {
    expect(at(uint(FIELD.counter))).toEqual(given(uint(10_539, 8)));
    expect(at(uint(FIELD.last, 8))).toEqual(given(bytes(new Uint8Array(32).fill(0x20))));
    expect(at(uint(FIELD.large))).toEqual(given(bytes(LARGE)));
    expect([0, 1, 2].map((i) => at(uint(FIELD.items), uint(i)))).toEqual([given(uint(0)), given(uint(31)), given(uint(32))]);
  });

  it("gives a map's entry by its key, and null for a key that is not there, also of another type", () => {
    expect(at(uint(FIELD.map), ENTRY)).toEqual(given(uint(77, 8)));
    expect(at(uint(FIELD.map), PAIR, uint(2), uint(0))).toEqual(given(uint(3)));
    expect(at(uint(FIELD.manyEntries), uint(299, 4))).toEqual(given(uint(299_000, 8)));
    for (const [map, missing] of [[FIELD.map, STRANGER], [FIELD.map, uint(77, 8)], [FIELD.manyEntries, uint(299, 8)], [FIELD.emptyMap, ENTRY]] as const) {
      expect(at(uint(map), missing)).toEqual({ value: null });
    }
  });

  it("gives null for an empty value: a field, and a map's entry", () => {
    expect(at(uint(FIELD.nothing))).toEqual({ value: null });
    expect(at(uint(FIELD.map), uint(5))).toEqual({ value: null });
  });

  it("gives a tree's leaf by its position, and null where there is none or only a hash of several", () => {
    const leaves = LEAVES.map((position) => at(uint(FIELD.tree), uint(position)));
    expect(leaves).toEqual(LEAVES.map((position) => ({ value: valueByVm(api, value, [uint(FIELD.tree), uint(position)]) })));
    expect(new Set(leaves.map((leaf) => hex((leaf as { value: Uint8Array }).value))).size).toBe(LEAVES.length);
    expect(at(uint(FIELD.tree), uint(2))).toEqual({ value: null });
    expect(at(uint(FIELD.emptyTree), uint(2 ** 32 - 1, 4))).toEqual({ value: null });
    // The first four positions of this one are known by one hash.
    expect(LEAVES.map((position) => at(uint(FIELD.collapsedTree), uint(position)))).toEqual([{ value: null }, { value: null }, leaves[2], leaves[3]]);
  });

  it("says why a path leads to no value", () => {
    expect(at(uint(99))).toEqual({ error: "array index 99 out of bounds" });
    expect(at(uint(FIELD.items), uint(3))).toEqual({ error: "array index 3 out of bounds" });
    expect(at(uint(2n ** 64n, 16))).toEqual({ error: `invalid array index: ${NOT_U64}` });
    expect(at(uint(FIELD.tree), uint(16))).toEqual({ error: "tree position 16 out of range (max 16)" });
    expect(at(uint(FIELD.emptyTree), uint(2n ** 32n, 8))).toEqual({ error: "tree position 4294967296 out of range (max 4294967296)" });
    expect(at(uint(FIELD.tree), ENTRY)).toEqual({ error: `invalid merkle tree position: ${NOT_U64}` });
    for (const field of [FIELD.map, FIELD.tree, FIELD.items, FIELD.emptyMap]) expect(at(uint(field))).toEqual(COLLECTION);
    expect(at()).toEqual(COLLECTION);
    expect(at(uint(FIELD.map), PAIR)).toEqual(COLLECTION);
    for (const path of [[uint(FIELD.counter), uint(0)], [uint(FIELD.nothing), uint(0)], [uint(FIELD.map), STRANGER, uint(0)]]) expect(at(...path)).toEqual(NOT_INDEXED);
  });

  it("leads where the package's VM goes, for every index, entry and position and one past them", () => {
    const paths: AlignedValue[][] = Array.from({ length: 18 }, (_, i) => [uint(i)]);
    for (const field of Object.values(FIELD)) {
      // Ledger 8's own tree fails at a position known by a hash alone.
      for (let i = field === FIELD.collapsedTree && ledger === "v8" ? 4 : 0; i < 18; i++) paths.push([uint(field), uint(i, 4)]);
    }
    for (let i = 0; i < 310; i++) paths.push([uint(FIELD.manyEntries), uint(i, 4)]);
    for (const entry of [ENTRY, PAIR, STRANGER, uint(5)]) for (let i = 0; i < 4; i++) paths.push([uint(FIELD.map), entry], [uint(FIELD.map), entry, uint(i)]);
    let values = 0;
    for (const path of paths) {
      const result = at(...path);
      const expected = valueByVm(api, value, path);
      expect("error" in result ? "error" : result.value, path.map((k) => hex(taggedOf(k))).join(" ")).toEqual(expected);
      if (expected instanceof Uint8Array) values++;
    }
    expect(values).toBeGreaterThan(300);
  });

  it("reads the nodes on the path alone", () => {
    expect(nodes.length).toBeGreaterThan(15);
    expect(follow(stored, key, [uint(FIELD.manyEntries), uint(299, 4)]).read).toBeLessThanOrEqual(4);
    // The state's node and the large cell's own.
    expect(follow(stored, key, [uint(FIELD.large)]).read).toBeLessThanOrEqual(3);
  });
});

describe("nodes that are not laid out as the ledger writes them", () => {
  const KEY = new Uint8Array(32);
  const node = (data: number[], children: Parameters<typeof encodeChildren>[0] = []) => ({ data: Uint8Array.from(data), children: encodeChildren(children) });
  const inPlace = (data: number[], children: Parameters<typeof encodeChildren>[0] = []) => ({ direct: { data: Uint8Array.from(data), children } });
  it.each([
    ["value", node([9])], ["value", node([])], ["trie", node([3], [inPlace([7])])], ["trie", node([3])], ["trie", node([2], [inPlace([3, 0])])],
    ["tree", node([4, 9])], ["tree", node([4, 3, 1, 4])],
  ])("are a defect of the state's %s", (what, given) => {
    expect(() => follow(new Map([[hex(KEY), given]]), KEY, [uint(0)])).toThrow(`a contract state's ${what} is not laid out as the ledger writes it`);
  });
});
