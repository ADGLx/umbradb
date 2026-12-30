/**
 * The ledger worker's cache of stored nodes: the bytes of the nodes of `core_ledger_state.nodes` used last, by key, up
 * to a limit in bytes ({@link NODE_CACHE_BYTES} unless the `core` entry's `ledgerNodeCacheBytes` says otherwise). It
 * stands between the ledger packages and the database: a package that needs a node it does not hold gets it from here
 * without waiting for the main thread. It outlives the engine's resets, which empty the packages' own memory.
 *
 * A node's bytes are kept as stored, its payload and its child list, about 4 KiB for a node of a Mainnet state. The
 * packages keep the same node decoded, at several times that.
 *
 * It holds only what the database holds. The engine decides what goes in and out (`./engine.ts`, **The node cache**).
 * A limit of 0 keeps nothing.
 */

import type { StoredNode } from "../types.js";

/** A stored node as the packages take it: its payload and its child list. */
export type CachedNode = Pick<StoredNode, "data" | "children">;

/** The cache's limit unless configured: 192 MiB. */
export const NODE_CACHE_BYTES = 192 * 1024 * 1024;

/** The nodes used last, by key as hex, the least recently used first (see the module comment). */
export class NodeCache {
  readonly limit: number;
  readonly #nodes = new Map<string, CachedNode>();
  #bytes = 0;

  constructor(limit: number = NODE_CACHE_BYTES) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError(`the node cache holds a whole number of bytes, not ${limit}`);
    this.limit = limit;
  }

  /** How many nodes it holds. */
  get size(): number {
    return this.#nodes.size;
  }

  /** The bytes of the nodes it holds: their payloads and child lists. */
  get bytes(): number {
    return this.#bytes;
  }

  /** The node `key`, now the most recently used; undefined when it is not held. */
  get(key: string): CachedNode | undefined {
    const node = this.#nodes.get(key);
    if (node === undefined) return undefined;
    this.#nodes.delete(key);
    this.#nodes.set(key, node);
    return node;
  }

  /** Holds `node` as `key`, in place of the one held, and drops the least recently used nodes above the limit. */
  put(key: string, node: CachedNode): void {
    this.delete(key);
    const size = sizeOf(node);
    if (size > this.limit) return;
    this.#nodes.set(key, { data: node.data, children: node.children });
    this.#bytes += size;
    for (const [oldest, held] of this.#nodes) {
      if (this.#bytes <= this.limit) break;
      this.#nodes.delete(oldest);
      this.#bytes -= sizeOf(held);
    }
  }

  /** Drops the node `key`, if held. */
  delete(key: string): void {
    const node = this.#nodes.get(key);
    if (node === undefined) return;
    this.#nodes.delete(key);
    this.#bytes -= sizeOf(node);
  }
}

const sizeOf = (node: CachedNode): number => node.data.length + node.children.length;
