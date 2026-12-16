import { createHash } from "node:crypto";

import { DUST_GENERATIONS_MIGRATIONS } from "../../../src/backbone/core-dust-generations/sql.js";
import { ledgerStateSchema, STATE_ROW_SQL, TreeRows } from "../../backbone/ledger-state-rows.js";
import { GROUP_RECORD_BYTES, GROUP_SIZE, GroupedTree, NODE_BYTES, type TreeHash } from "../../../src/private-sync/merkle/index.js";
import type { InPlaceTreeRows, PositionRange, PositionValue, RowRead, StoredLeaf, StoredTree } from "../../../src/private-sync/tables/module/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import type { StoredChain } from "../../private-sync/tables/module/paths/databases.js";
import { type ChainBlock, FirstCoinChain } from "../mod-dust-first-coins/chain.js";
import { elementOf, recordLeaf } from "../mod-dust-first-coins/ledger.js";
import { ledgerHash, scaleCompact } from "../mod-dust-paths/dust-chain.js";

/**
 * The Dust generation tree of a first-coin chain (`FirstCoinChain`, the first coins' tests' own), for the tests of
 * `mod-dust-generation-paths`: each first coin's generation record (its Night's value, its owner's key, its initial
 * nonce, its spent time) hashed to its leaf by the vendored `v9` ledger package (`generationValue`, the same function a
 * wallet's `recordLeaf` calls), the leaf appended at the coin's generation index and rewritten when its Night is spent,
 * and the tree's root after each block by the hash given (the ledger's by default; the tests' check holds it to a
 * ledger `DustLocalState` given every record as at the height). Heights below the era hold an earlier era's sizes and
 * drawn roots.
 *
 * It is the generation tree's stored rows ({@link InPlaceTreeRows}), with knobs that break them, and writes them, with
 * the first coins and updates the first-coins submodule reads, into the core's own tables ({@link storedRows}).
 */

const sha = (...parts: (string | number)[]): Buffer => createHash("sha256").update(parts.join("/")).digest();

export class GenerationChain implements InPlaceTreeRows, StoredChain {
  /** The first coins and their Nights spent, as the first-coins submodule reads them. */
  readonly coins: FirstCoinChain;
  readonly hash: TreeHash;
  /** The tree's root after each block, from block 0. */
  readonly roots: Uint8Array[] = [];
  /** Stored roots changed by the test, by height. */
  readonly forcedRoots = new Map<number, Uint8Array>();
  /** Stored leaves changed by the test: a first coin's (`index`) or an update's (`index@height`). */
  readonly forcedLeaves = new Map<string, Uint8Array>();
  /** The lowest height read; undefined before a read. */
  lowestRead: number | undefined;
  readonly #tree: GroupedTree;
  readonly #leaves = new Map<string, Uint8Array>();

  constructor(stream: string, era: number, hash: TreeHash = ledgerHash) {
    this.coins = new FirstCoinChain(stream, era);
    this.hash = hash;
    this.#tree = new GroupedTree(hash, { inPlace: true });
    for (let h = 0; h < era; h++) this.roots.push(this.#drawnRoot(`earlier root ${h}`));
  }

  #drawnRoot(label: string): Uint8Array {
    const out = Uint8Array.from(sha(this.coins.stream, label));
    out[NODE_BYTES - 1] = 0;
    return out;
  }

  get first(): number {
    return this.coins.era;
  }

  get head(): number {
    return this.coins.head;
  }

  /** The tree's size after block `height`. */
  size(height: number): number {
    return this.coins.sizes[height]!;
  }

  /** The owner of first coin `index`, a field element. */
  owner(index: number): bigint {
    return elementOf(this.coins.coinOf(index).owner);
  }

  /** The leaf of first coin `index` with spent time `spent` (seconds since 1970; null while unspent). */
  leafOf(index: number, spent: bigint | null): Uint8Array {
    const key = `${index}/${spent ?? "-"}`;
    let leaf = this.#leaves.get(key);
    if (leaf === undefined) {
      const c = this.coins.coinOf(index);
      leaf = recordLeaf(this.owner(index), { nightValue: c.nightValue, initialNonce: c.initialNonce, spentTime: spent });
      this.#leaves.set(key, leaf);
    }
    return leaf;
  }

  /** The leaf of `index` as at `height`. */
  leafAt(index: number, height: number): Uint8Array {
    return this.leafOf(index, this.coins.spentAt(index, height));
  }

  /** Every leaf as at `height`. */
  leavesAt(height: number): Uint8Array[] {
    return Array.from({ length: this.coins.count(height) }, (_, i) => this.leafAt(i, height));
  }

  /** Group `g`'s record as at `height`: zero past the size. */
  record(group: number, height: number): Uint8Array {
    const out = new Uint8Array(GROUP_RECORD_BYTES);
    const size = this.coins.count(height);
    for (let s = 0; s < GROUP_SIZE && group * GROUP_SIZE + s < size; s++) out.set(this.leafAt(group * GROUP_SIZE + s, height), s * NODE_BYTES);
    return out;
  }

  /** Adds blocks (first coins, and the indexes whose Nights they spend); returns the last height. */
  add(...blocks: readonly ChainBlock[]): number {
    for (const block of blocks) {
      const before = this.coins.coins.length;
      const height = this.coins.add(block);
      for (let i = before; i < this.coins.coins.length; i++) this.#tree.append(this.leafOf(i, null));
      for (const index of block.spends ?? []) this.#tree.set(index, this.leafOf(index, this.coins.timeOf(height)));
      this.#tree.commit();
      this.roots.push(this.#tree.root());
    }
    return this.head;
  }

  /** The ledger's own generation tree root at `height`: a fresh `DustLocalState` given every record as at the height. */
  ledgerRoot(height: number): Uint8Array {
    const ledger = RAW.v9;
    let state = new ledger.DustLocalState(new ledger.DustParameters(5_000_000_000n, 8_267n, 10_800n));
    for (let i = 0; i < this.coins.count(height); i++) {
      const c = this.coins.coinOf(i);
      const spent = this.coins.spentAt(i, height);
      state = state.insertGenerationInfo(BigInt(i), {
        value: c.nightValue,
        owner: this.owner(i),
        nonce: Buffer.from(c.initialNonce).toString("hex"),
        dtime: spent === null ? undefined : new Date(Number(spent) * 1000),
      });
    }
    const root = state.generatingTreeRoot() ?? 0n;
    return Uint8Array.from({ length: NODE_BYTES }, (_, i) => Number((root >> BigInt(8 * i)) & 0xffn));
  }

  // ── the stored rows ───────────────────────────────────────────────────────────────────────────────────────

  #saw(height: number): void {
    if (this.lowestRead === undefined || height < this.lowestRead) this.lowestRead = height;
  }

  async tree(_read: RowRead, height: number): Promise<StoredTree> {
    this.#saw(height);
    if (!Number.isSafeInteger(height) || height < 0 || height > this.head) throw new Error(`no ledger state is stored for height ${height}`);
    return { size: this.coins.forcedSizes.get(height) ?? this.size(height), root: this.forcedRoots.get(height) ?? this.roots[height]! };
  }

  async appended(_read: RowRead, from: number, to: number): Promise<StoredLeaf[]> {
    this.#saw(from);
    return this.coins.coins
      .filter((c) => c.height >= from && c.height <= to)
      .map((c) => ({ height: c.height, position: c.index, value: this.forcedLeaves.get(`${c.index}`) ?? this.leafOf(c.index, null) }));
  }

  async rewritten(_read: RowRead, from: number, to: number): Promise<StoredLeaf[]> {
    this.#saw(from);
    return this.coins.nightSpends
      .filter((u) => u.height >= from && u.height <= to)
      .map((u) => ({ height: u.height, position: u.index, value: this.forcedLeaves.get(`${u.index}@${u.height}`) ?? this.leafOf(u.index, u.spentTime) }));
  }

  async values(_read: RowRead, range: PositionRange): Promise<PositionValue[]> {
    this.#saw(range.low);
    const out: PositionValue[] = [];
    for (const c of this.coins.coins) {
      if (c.height < range.low || c.height > range.height || c.index < range.first || c.index >= range.end || this.coins.hidden.has(c.index)) continue;
      const last = this.coins.nightSpends.filter((u) => u.index === c.index && u.height >= range.low && u.height <= range.height).at(-1);
      const value = last === undefined ? (this.forcedLeaves.get(`${c.index}`) ?? this.leafOf(c.index, null)) : (this.forcedLeaves.get(`${c.index}@${last.height}`) ?? this.leafOf(c.index, last.spentTime));
      out.push({ position: c.index, value });
    }
    return out;
  }

  /**
   * The statements that make the core's tables (`core-ledger-state`'s and `core-dust-generations`' migrations) and write
   * this chain's rows into them: per block its first coins (with their leaves), its updates (with the leaf after each)
   * and its state, and the generation tree's size and root where they change (a root stored as the ledger stores one).
   */
  storedRows(): { readonly schema: string; readonly inserts: readonly (readonly [string, unknown[]])[] } {
    const schema = [ledgerStateSchema(), "CREATE SCHEMA core_dust_generations;", ...DUST_GENERATIONS_MIGRATIONS.map((m) => m.sql)].join("\n");
    const inserts: [string, unknown[]][] = [];
    const coin =
      "INSERT INTO core_dust_generations.first_coins (height, tx_index, event_index, logical_segment, physical_segment, initial_value, " +
      "owner, nonce, initial_nonce, creation_time, commitment_index, commitment, generation_index, night_value, generation_leaf) " +
      "VALUES ($1, 0, $2, 0, 0, $3::numeric, $4, $5, $6, $7, $8, $9, $10, $11::numeric, $12)";
    const update =
      "INSERT INTO core_dust_generations.updates (height, tx_index, event_index, logical_segment, physical_segment, generation_index, " +
      "dtime, generation_leaf) VALUES ($1, 1, $2, 0, 0, $3, $4, $5)";
    const trees = new TreeRows();
    const zero = Uint8Array.of(0);
    const filler = (label: string): Uint8Array => Uint8Array.from(sha(this.coins.stream, "filler", label));
    const stored = (root: Uint8Array): Uint8Array => scaleCompact(elementOf(root));
    for (let h = 0; h <= this.head; h++) {
      this.coins.coins
        .filter((c) => c.height === h)
        .forEach((c, k) => {
          const f = this.coins.coinOf(c.index);
          inserts.push([
            coin,
            [h, k, f.initialValue.toString(), f.owner, filler(`nonce/${c.index}`), f.initialNonce, f.creationTime, f.position, filler(`commitment/${c.index}`), c.index, f.nightValue.toString(), this.forcedLeaves.get(`${c.index}`) ?? this.leafOf(c.index, null)],
          ]);
        });
      this.coins.nightSpends
        .filter((u) => u.height === h)
        .forEach((u, k) => {
          inserts.push([update, [h, k, u.index, u.spentTime, this.forcedLeaves.get(`${u.index}@${h}`) ?? this.leafOf(u.index, u.spentTime)]]);
        });
      const key = filler(`state/${h}`);
      inserts.push([STATE_ROW_SQL, [h, key, key]]);
      const generation = { firstFree: this.coins.forcedSizes.get(h) ?? this.size(h), root: stored(this.forcedRoots.get(h) ?? this.roots[h]!) };
      inserts.push(...trees.at(h, { zswap: { firstFree: 0, root: zero }, "dust-commitment": { firstFree: 0, root: zero }, "dust-generation": generation }));
    }
    return { schema, inserts };
  }
}

/**
 * The tests' generation chain: an era from height 3 (heights 0 to 2 another era's), 700 first coins by height 8 (group 0
 * full from 5, group 1 from 7, group 2 filling), and Nights spent in group 0's first half (5, at 6) and second half
 * (200, at 7), in full group 1 (300, at 9), in the open group's second half (650, at 10), of a coin made in the same
 * block (701, at 11), one Night spent twice in a block (10, at 12), and a block of nothing (13).
 */
export function generationChain(stream: string, hash: TreeHash = ledgerHash): GenerationChain {
  const chain = new GenerationChain(stream, 3, hash);
  chain.add(
    { coins: 120 }, // 3: 120
    { coins: 120 }, // 4: 240
    { coins: 130 }, // 5: 370, closes group 0
    { coins: 130, spends: [5] }, // 6: 500
    { coins: 100, spends: [200] }, // 7: 600, closes group 1
    { coins: 100 }, // 8: 700
    { coins: 0, spends: [300] }, // 9
    { coins: 1, spends: [650] }, // 10: 701, the open group
    { coins: 1, spends: [701] }, // 11: 702, made and spent in one block
    { coins: 0, spends: [10, 10] }, // 12
    { coins: 0 }, // 13
  );
  return chain;
}
