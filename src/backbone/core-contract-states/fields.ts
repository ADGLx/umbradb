/**
 * Single values of a contract's state, read by their paths (`../../ledger/state-path.ts`) from the nodes on those paths
 * alone, in the caller's read and on the main thread. The whole state is neither read nor rebuilt (`./read.ts` does
 * that), so the first read of a state costs what a later one does, at any height, under ledger 8 and 9 alike.
 *
 * All paths advance together: each step reads the nodes any of them needs next in one statement, each node once. So a
 * request takes about as many statements as its longest path has stored nodes, whatever the number of paths.
 */

import type { ReadHandle } from "../../db/api.js";
import type { AlignedValue } from "../../ledger/aligned-value.js";
import { followPath, type StateNode, type StatePathResult, stateNodeOf } from "../../ledger/state-path.js";
import { nodesByKey } from "../core-ledger-state/sql.js";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * What each of `paths` leads to in the contract state whose root node has key `state`, in their order. Reads the nodes
 * through `read`; `maxBytes` bounds the nodes it reads and the values it gives, each: a `RangeError` past it. A node
 * that is not stored is an error, as in `ContractStateReader`.
 */
export async function readStateFields(
  read: Pick<ReadHandle, "query">,
  state: Uint8Array,
  paths: readonly (readonly AlignedValue[])[],
  maxBytes: number,
): Promise<StatePathResult[]> {
  const results: StatePathResult[] = [];
  let nodeBytes = 0;
  let valueBytes = 0;
  const bounded = (bytes: number): number => {
    if (bytes > maxBytes) throw new RangeError(`reading values of the contract state ${hex(state)} takes more than ${maxBytes} bytes`);
    return bytes;
  };
  /** The paths that wait for a node, by the node's key. */
  let waiting = new Map<string, { readonly key: Uint8Array; readonly go: ((node: StateNode) => void)[] }>();
  paths.forEach((path, i) => {
    const following = followPath(state, path);
    const step = ({ done, value }: IteratorResult<Uint8Array, StatePathResult>): void => {
      if (done) {
        if ("value" in value) valueBytes = bounded(valueBytes + (value.value?.length ?? 0));
        results[i] = value;
        return;
      }
      const id = hex(value);
      const node = waiting.get(id) ?? { key: value, go: [] };
      waiting.set(id, node);
      node.go.push((stored) => step(following.next(stored)));
    };
    step(following.next());
  });
  while (waiting.size > 0) {
    const asked = waiting;
    waiting = new Map();
    const rows = await nodesByKey(read, Array.from(asked.values(), ({ key }) => key));
    for (const row of rows) {
      const data = row.data as Uint8Array;
      const children = row.children as Uint8Array;
      nodeBytes = bounded(nodeBytes + data.length + children.length);
      const id = hex(row.node_key as Uint8Array);
      const node = stateNodeOf(data, children);
      for (const go of asked.get(id)?.go ?? []) go(node);
      asked.delete(id);
    }
    const [missing] = asked.keys();
    if (missing !== undefined) throw new Error(`the contract state ${hex(state)} has a node that is not stored: ${missing}`);
  }
  return results;
}
