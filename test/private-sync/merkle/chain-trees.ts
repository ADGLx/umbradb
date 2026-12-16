import { generationValue, type GenerationRecord, type LedgerHashFunctions, ledgerTreeHash } from "../../../src/ledger/merkle-hash.js";
import { GroupedTree, NODE_BYTES, rootFromStored, type TreeHash } from "../../../src/private-sync/merkle/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";

/**
 * The three ledger trees rebuilt from the ledger events they take, for the tests that hold the library's roots to the
 * stored ones (`tape-roots.test.ts`) and for the script that extracts the chain-data fixtures (`fixtures/extract.ts`).
 * What each event gives:
 * - `zswap-output`: the Zswap tree's value at `tree_index`, its `commitment`;
 * - `dust-spend-processed`: the Dust commitment tree's value at `tree_index`, its `commitment` (the new coin's);
 * - `dust-initial-utxo` (its bytes): the Dust commitment tree's value at the output's `mtIndex`, the package's
 *   `dustCommitment` of the output; and the generation tree's value at `generationIndex`, `generationValue` of the
 *   record;
 * - `dust-generation-dtime-update` (its bytes): the generation tree's new value, the update's `leafHash`, rewritten in
 *   place at the index its path's direction bits give; `generationValue` of the updated record must equal it.
 * Each append must land at the position the event names. A new ledger era (v8 to v9) starts the Dust trees again from
 * empty before its first block's events; the Zswap tree goes on.
 */

/** A ledger event the trees take (its serialization, and the commitment and position the adapter extracted), with its block's ledger. */
export interface StoredEvent {
  readonly height: bigint;
  readonly kind: string;
  readonly bytes: Uint8Array;
  readonly commitment: Uint8Array | null;
  readonly treeIndex: bigint | null;
  /** The ledger version of its block (the `ledger-version` item; the last `core_block_commit.runtimes` row at or below its height). */
  readonly ledger: string;
}

/** A tree's size and stored root at a height, as its tree table gives them (its last row at or below the height). */
export interface StoredTree {
  readonly size: bigint;
  readonly root: Uint8Array;
}

export const TREE_NAMES = ["zswap", "dust-commitment", "dust-generation"] as const;
export type TreeName = (typeof TREE_NAMES)[number];

/** The event kinds the trees take. */
export const TREE_EVENT_KINDS = ["zswap-output", "dust-spend-processed", "dust-initial-utxo", "dust-generation-dtime-update"] as const;

/** The hash every tree is built with: the `v9` package's (every package gives the same, `ledger-hash.test.ts`). */
export const LEDGER_HASH: LedgerHashFunctions = RAW.v9 as unknown as LedgerHashFunctions;
export const TREE_HASH: TreeHash = ledgerTreeHash(LEDGER_HASH);

/** The package that decodes an event of `ledger`'s blocks. */
function packageOf(ledger: string): { Event: { deserialize(bytes: Uint8Array): { content: unknown } }; dustCommitment(output: unknown): bigint } {
  const raw = (RAW as Record<string, unknown>)[ledger];
  if (raw === undefined) throw new Error(`no vendored package for ledger ${ledger}`);
  return raw as never;
}

/** A field element (a bigint) as 32 little-endian bytes. */
export function fieldBytes(value: bigint): Uint8Array {
  const out = new Uint8Array(NODE_BYTES);
  let v = value;
  for (let i = 0; i < NODE_BYTES; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) throw new RangeError("a field element of more than 32 bytes");
  return out;
}

/** The ledger's major version: `v9-rc5` and `v9` are one era. */
export const eraOf = (ledger: string): string => ledger.replace(/-.*$/, "");

/** A package's `DustGenerationInfo` as a record. */
interface PackageGeneration {
  readonly value: bigint;
  readonly owner: bigint;
  readonly nonce: string;
  readonly dtime: Date | undefined;
}

export function generationRecord(info: PackageGeneration): GenerationRecord {
  return {
    value: info.value,
    owner: info.owner,
    nonce: Uint8Array.from(Buffer.from(info.nonce, "hex")),
    dtime: info.dtime === undefined ? undefined : BigInt(Math.round(info.dtime.getTime() / 1000)),
  };
}

/** What one event did to the trees. */
export type TreeChange =
  | { readonly tree: TreeName; readonly kind: "append"; readonly position: number; readonly value: Uint8Array; readonly record?: GenerationRecord }
  | { readonly tree: "dust-generation"; readonly kind: "set"; readonly position: number; readonly value: Uint8Array; readonly record: GenerationRecord };

/** The changes `event` makes to the trees (none for an event of another kind). */
export function changesOf(event: StoredEvent): TreeChange[] {
  switch (event.kind) {
    case "zswap-output":
      return [{ tree: "zswap", kind: "append", position: Number(event.treeIndex), value: event.commitment! }];
    case "dust-spend-processed":
      return [{ tree: "dust-commitment", kind: "append", position: Number(event.treeIndex), value: event.commitment! }];
    case "dust-initial-utxo": {
      const ledger = packageOf(event.ledger);
      const content = ledger.Event.deserialize(event.bytes).content as {
        readonly output: { readonly mtIndex: bigint };
        readonly generation: PackageGeneration;
        readonly generationIndex: bigint;
      };
      const record = generationRecord(content.generation);
      return [
        { tree: "dust-commitment", kind: "append", position: Number(content.output.mtIndex), value: fieldBytes(ledger.dustCommitment(content.output)) },
        { tree: "dust-generation", kind: "append", position: Number(content.generationIndex), value: generationValue(LEDGER_HASH, record), record },
      ];
    }
    case "dust-generation-dtime-update": {
      const content = packageOf(event.ledger).Event.deserialize(event.bytes).content as {
        readonly update: { readonly leafHash: string; readonly annotation: PackageGeneration; readonly path: readonly { readonly goesLeft: boolean }[] };
      };
      const { leafHash, annotation, path } = content.update;
      let position = 0;
      path.forEach((entry, level) => {
        if (!entry.goesLeft) position += 2 ** level;
      });
      return [{ tree: "dust-generation", kind: "set", position, value: Uint8Array.from(Buffer.from(leafHash, "hex")), record: generationRecord(annotation) }];
    }
    default:
      return [];
  }
}

/** The three trees, fed stored events in chain order. */
export class ChainTrees {
  readonly trees: Record<TreeName, GroupedTree>;
  #era: string | undefined;

  constructor(trees?: Partial<Record<TreeName, GroupedTree>>, era?: string) {
    this.trees = {
      zswap: trees?.zswap ?? new GroupedTree(TREE_HASH),
      "dust-commitment": trees?.["dust-commitment"] ?? new GroupedTree(TREE_HASH),
      "dust-generation": trees?.["dust-generation"] ?? new GroupedTree(TREE_HASH, { inPlace: true }),
    };
    this.#era = era;
  }

  /** Starts block `ledger`'s: a new era empties the Dust trees. */
  block(ledger: string): void {
    const era = eraOf(ledger);
    if (this.#era !== undefined && era !== this.#era) {
      this.trees["dust-commitment"] = new GroupedTree(TREE_HASH);
      this.trees["dust-generation"] = new GroupedTree(TREE_HASH, { inPlace: true });
    }
    this.#era = era;
  }

  /** Applies `event`, checking each append lands where the event says and each update's value is the record's. */
  apply(event: StoredEvent): TreeChange[] {
    const changes = changesOf(event);
    for (const change of changes) {
      const tree = this.trees[change.tree];
      if (change.kind === "append") {
        if (change.position !== tree.size) {
          throw new Error(`${event.kind} at ${event.height} appends ${change.tree} position ${change.position}, where its size is ${tree.size}`);
        }
        tree.append(change.value);
      } else {
        const value = generationValue(LEDGER_HASH, change.record);
        if (Buffer.compare(value, change.value) !== 0) throw new Error(`the update at ${event.height} stores another value than its record's`);
        tree.set(change.position, change.value);
      }
    }
    return changes;
  }

  /** The trees whose size or root differ from `stored`, described. */
  problems(height: bigint, stored: Readonly<Record<TreeName, StoredTree>>): string[] {
    const problems: string[] = [];
    for (const name of TREE_NAMES) {
      const tree = this.trees[name];
      const want = stored[name];
      if (BigInt(tree.size) !== want.size) problems.push(`${name} at ${height}: size ${tree.size}, stored ${want.size}`);
      else if (Buffer.compare(tree.root(), rootFromStored(want.root)) !== 0) problems.push(`${name} at ${height}: the root is not the stored one`);
    }
    return problems;
  }
}
