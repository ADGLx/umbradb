/**
 * One value inside a contract's state, found by following a path from the state's root node to it, one stored node at a
 * time and without the ledger package. So a value is read from the nodes on its path alone, whatever the state's size.
 *
 * **A path** is a list of keys, each an `AlignedValue` (`./aligned-value.ts`). A key is what the value it is applied to
 * makes of it, as in the VM's `idx` instruction: an array's index, a map's key or a Merkle tree's position. This is
 * `resolve_state_path` of midnight-node pull request 2348 (commit 26d27861), its messages included:
 * - a path ends at a cell, which gives its value, or at null, which gives null. A map key that is not there gives null,
 *   and so does a tree position with no leaf or in a stretch known by its hash alone (an error on the node under ledger
 *   8, whose tree fails there). A leaf gives its hash;
 * - an index past an array's end, a position past a tree's end, a key applied to a cell or to null, and a path that
 *   ends at a whole array, map or tree are an {@link StatePathResult} `error`.
 *
 * **How the values are laid out** (`midnight-ledger` `onchain-state/src/state.rs`, `storage/src/merkle_patricia_trie.rs`
 * and `transient-crypto/src/merkle_tree.rs`; the same in ledger 8 and 9). A node is its data and its children. A type
 * held in place writes its data and its children where its holder's are, so a contract state's node starts with its
 * state value, and:
 * - **a state value** is a byte, {@link CELL} and the ones beside it: a cell has its value as its child; an array and a
 *   map have a trie as theirs; a tree continues with its first tree node, in place;
 * - **a trie** maps a list of half bytes to a child: an array's index in base 16 with no leading zero, or the SHA-256
 *   of a map key's serialization. A map's child is a node of two, the key and the value;
 * - **a tree node** is a leaf (its hash), a stretch known by its hash alone, an empty stretch, or two halves.
 *
 * Bytes laid out otherwise are a defect of the database or of this reader: they throw.
 */

import { createHash } from "node:crypto";
import { type AlignedValue, bytes32Body, tagged, u64Of } from "./aligned-value.js";
import { readChildList } from "./node-refs.js";

/** A stored node, or one embedded in its parent: its data and its children, a node stored apart being its key. */
export interface StateNode {
  readonly data: Uint8Array;
  readonly children: readonly StateChild[];
}
export type StateChild = Uint8Array | StateNode;

/** The node of a stored row's `data` and serialized child list. */
export const stateNodeOf = (data: Uint8Array, children: Uint8Array): StateNode => ({
  data,
  children: readChildList<StateChild>(children, { ref: (key) => key, embedded: (own, list) => ({ data: own, children: list }) }),
});

/** What a path leads to: a value's tagged serialization, null, or why there is nothing to give. */
export type StatePathResult = { readonly value: Uint8Array | null } | { readonly error: string };

/** Work that needs stored nodes: it gives a node's key, and goes on with the node. */
type Following<T> = Generator<Uint8Array, T, StateNode>;

const NULL = 0;
/** The first byte of a state value that is a cell. */
const CELL = 1;
const MAP = 2;
const ARRAY = 3;
const TREE = 4;

const TRIE_EMPTY = 0;
const TRIE_LEAF = 1;
const TRIE_BRANCH = 2;
const TRIE_EXTENSION = 3;
const TRIE_MID_BRANCH_LEAF = 4;

const TREE_LEAF = 0;
const TREE_COLLAPSED = 1;
const TREE_EMPTY = 2;
const TREE_HALVES = 3;

const laidOutOtherwise = (what: string): Error => new Error(`a contract state's ${what} is not laid out as the ledger writes it`);

function* open(child: StateChild | undefined, what: string): Following<StateNode> {
  if (child === undefined) throw laidOutOtherwise(what);
  return child instanceof Uint8Array ? yield child : child;
}

/** Bytes as half bytes, the high one first. */
const halfBytes = (bytes: Uint8Array): number[] => Array.from(bytes).flatMap((byte) => [byte >> 4, byte & 0xf]);

/** The half bytes a trie's extension stands for: its byte, the count below it, their number, and them as bytes. */
function extensionOf(data: Uint8Array): number[] {
  const first = data[1] as number;
  // The count is a SCALE compact integer: 1, 2 or 4 bytes, or a length and so many bytes.
  const sizes = [1, 2, 4, 5 + (first >>> 2)] as const;
  const at = 1 + (sizes[(first & 0b11) as 0 | 1 | 2 | 3] as number);
  const length = data[at];
  if (length === undefined) throw laidOutOtherwise("trie");
  return halfBytes(data.subarray(data.length - Math.ceil(length / 2))).slice(0, length);
}

/** The child `trie` holds at `path`; undefined when it holds none. */
function* lookup(trie: StateChild | undefined, path: readonly number[]): Following<StateChild | undefined> {
  let node = yield* open(trie, "trie");
  let at = 0;
  for (;;) {
    switch (node.data[0]) {
      case TRIE_EMPTY:
        return undefined;
      case TRIE_LEAF:
        return at === path.length ? node.children[0] : undefined;
      case TRIE_BRANCH:
        if (at === path.length) return undefined;
        node = yield* open(node.children[path[at++] as number], "trie");
        break;
      case TRIE_EXTENSION: {
        const extension = extensionOf(node.data);
        if (extension.some((half, i) => path[at + i] !== half)) return undefined;
        at += extension.length;
        node = yield* open(node.children[0], "trie");
        break;
      }
      case TRIE_MID_BRANCH_LEAF:
        if (at === path.length) return node.children[0];
        node = yield* open(node.children[1], "trie");
        break;
      default:
        throw laidOutOtherwise("trie");
    }
  }
}

/** The hash of the leaf at `position` of the tree whose first node starts at byte 1 of `value`; null when it has none. */
function* leafAt(value: StateNode, position: bigint): Following<Uint8Array | null> {
  let node = value;
  let start = 1;
  let rest = position;
  for (;;) {
    switch (node.data[start]) {
      case TREE_LEAF:
        return node.data.subarray(start + 1, start + 33);
      case TREE_COLLAPSED:
      case TREE_EMPTY:
        return null;
      case TREE_HALVES: {
        // Its hash may be missing: 0 and a child, or 1. Its height follows.
        const halves = node.data[start + 1] === 0 ? 1 : 0;
        const half = 1n << BigInt((node.data[start + 2] as number) - 1);
        const right = rest >= half;
        if (right) rest -= half;
        node = yield* open(node.children[halves + (right ? 1 : 0)], "tree");
        start = 0;
        break;
      }
      default:
        throw laidOutOtherwise("tree");
    }
  }
}

/** The height of the tree whose first node starts at byte 1 of `data`: from 1 to 32, so that node is no leaf. */
function heightOf(data: Uint8Array): number {
  switch (data[1]) {
    case TREE_EMPTY:
      return data[2] as number;
    case TREE_HALVES:
      return data[3] as number;
    case TREE_COLLAPSED: {
      // After a field element, a SCALE compact integer.
      const first = data[2] as number;
      return data[2 + ([1, 2, 4, 5 + (first >>> 2)][first & 0b11] as number)] as number;
    }
    default:
      throw laidOutOtherwise("tree");
  }
}

const notU64 = "failed to decode for built-in type u64 after successful typecheck";

/**
 * Follows `path` from the contract state whose root node has key `state` (see the module comment): gives the key of each
 * node it needs, goes on with that node, and returns what the path leads to.
 */
export function* followPath(state: Uint8Array, path: readonly AlignedValue[]): Following<StatePathResult> {
  let value: StateNode | null = yield state;
  for (const key of path) {
    switch (value === null ? NULL : value.data[0]) {
      case ARRAY: {
        const index = u64Of(key);
        if (index === undefined) return { error: `invalid array index: ${notU64}` };
        const digits = index === 0n ? [] : Array.from(index.toString(16), (digit) => Number.parseInt(digit, 16));
        const item: StateChild | undefined = yield* lookup(value?.children[0], digits);
        if (item === undefined) return { error: `array index ${index} out of bounds` };
        value = yield* open(item, "array");
        break;
      }
      case MAP: {
        const entry: StateChild | undefined = yield* lookup(value?.children[0], halfBytes(createHash("sha256").update(key.body).digest()));
        value = entry === undefined ? null : yield* open((yield* open(entry, "map")).children[1], "map");
        break;
      }
      case TREE: {
        const position = u64Of(key);
        if (position === undefined) return { error: `invalid merkle tree position: ${notU64}` };
        const leaves = 1n << BigInt(heightOf((value as StateNode).data));
        if (position >= leaves) return { error: `tree position ${position} out of range (max ${leaves})` };
        const hash: Uint8Array | null = yield* leafAt(value as StateNode, position);
        value = hash === null ? null : { data: Uint8Array.of(CELL), children: [{ data: bytes32Body(hash), children: [] }] };
        break;
      }
      case NULL:
      case CELL:
        return { error: "only array, map, and merkle tree can be indexed" };
      default:
        throw laidOutOtherwise("value");
    }
  }
  switch (value === null ? NULL : value.data[0]) {
    case NULL:
      return { value: null };
    case CELL:
      return { value: tagged((yield* open(value?.children[0], "cell")).data) };
    default:
      return { error: "path resolves to a collection; provide a deeper path" };
  }
}
