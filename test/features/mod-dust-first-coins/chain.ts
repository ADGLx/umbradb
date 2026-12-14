import { createHash } from "node:crypto";

import { DUST_GENERATIONS_MIGRATIONS } from "../../../src/backbone/core-dust-generations/sql.js";
import type { FirstCoinRows, Query, StoredFirstCoin, StoredRecord, StoredUpdate } from "../../../src/features/mod-dust-first-coins/rows.js";
import type { RowRead } from "../../../src/private-sync/tables/module/index.js";
import { ledgerStateSchema, STATE_ROW_SQL, TreeRows } from "../../backbone/ledger-state-rows.js";

/**
 * A Dust chain's first coins and generation updates for the submodule's tests, as the core's rows hold them: per block
 * its first coins (in chain order, generation indexes from 0 at the era's first block) and its updates (a Night
 * spent), and the generation tree's size after each block. Ledger 8 blocks before the era hold no row and a tree size
 * of their own (the era starts the count again). It stands in for the stored rows ({@link FirstCoinRows}), with knobs
 * that break them, and writes them into the core's own tables for a database ({@link FirstCoinChain.storedRows}).
 *
 * Its references are the tests' own, not the module's: {@link mapAt}, {@link changesAt} and {@link recordAt} pack the
 * bytes with `Buffer`'s own writers from the values, so a test compares the module's files and records with them.
 */

const sha = (...parts: (string | number)[]): Buffer => createHash("sha256").update(parts.join("/")).digest();

/** 2000-01-01 in seconds since 1970. */
const EPOCH = 946_684_800n;

/** A first coin of the chain. */
export interface ChainCoin {
  readonly height: number;
  readonly index: number;
  /** Its owner's key, 32 bytes little-endian. */
  readonly owner: Uint8Array;
  readonly initialNonce: Uint8Array;
  readonly initialValue: bigint;
  readonly creationTime: bigint;
  readonly position: bigint;
  readonly nightValue: bigint;
}

/** What a block of the chain holds. */
export interface ChainBlock {
  readonly coins: number;
  /** The indexes whose Nights it spends. */
  readonly spends?: readonly number[];
  /** Owners for its coins, in order (drawn when not given). */
  readonly owners?: readonly Uint8Array[];
}

export class FirstCoinChain implements FirstCoinRows {
  readonly stream: string;
  /** The era's first block. */
  readonly era: number;
  /** Every first coin, in chain order (its index its place). */
  readonly coins: ChainCoin[] = [];
  /** Every update (a Night spent), in chain order. */
  readonly nightSpends: StoredUpdate[] = [];
  /** The tree's size after each block, from block 0. */
  readonly sizes: number[] = [];
  /** Reads made, by kind. */
  readonly reads = { firstCoins: 0, updates: 0, records: 0, treeSize: 0, updateCount: 0 };
  /** Every records read: the height, the era bound and the range asked. */
  readonly recordReads: { readonly era: number; readonly height: number; readonly first: number; readonly end: number }[] = [];
  /** Stored tree sizes changed by the test, by height. */
  readonly forcedSizes = new Map<number, number>();
  /** Stored generation indexes changed by the test: index → the index the row says. */
  readonly forcedIndexes = new Map<number, number>();
  /** Stored values changed by the test, by index. */
  readonly forcedValues = new Map<number, Partial<ChainCoin>>();
  /** Indexes the records read leaves out. */
  readonly hidden = new Set<number>();
  /** Gives each new coin its owner when the block does not: drawn by default. */
  ownerOf: (index: number) => Uint8Array;
  /** Block time, seconds since 1970: 6 s a block from 2026-01-01. */
  readonly timeOf = (height: number): bigint => BigInt(Date.UTC(2026, 0, 1) / 1000 + 6 * height);

  constructor(stream: string, era: number) {
    this.stream = stream;
    this.era = era;
    this.ownerOf = (index) => this.drawnKey(`owner/${index}`);
    // Blocks of ledger 8 before the era: a tree of their own, no row.
    for (let h = 0; h < era; h++) this.sizes.push(7 + h);
  }

  /** 32 bytes drawn from `label`, a field element (byte 31 below 0x73). */
  drawnKey(label: string): Uint8Array {
    const out = Uint8Array.from(sha(this.stream, label));
    out[31] = out[31]! % 0x70;
    return out;
  }

  /** The latest height. */
  get head(): number {
    return this.sizes.length - 1;
  }

  /** Adds blocks; returns the last height. */
  add(...blocks: readonly ChainBlock[]): number {
    for (const block of blocks) {
      const height = this.sizes.length;
      if (height < this.era) throw new RangeError("the chain's blocks before its era are made at its construction");
      const at = sha(this.stream, "height", height);
      for (let k = 0; k < block.coins; k++) {
        const index = this.coins.length;
        const d = sha(this.stream, "coin", index);
        this.coins.push({
          height,
          index,
          owner: block.owners?.[k] ?? this.ownerOf(index),
          initialNonce: Uint8Array.from(sha(this.stream, "nonce", index)),
          // Most first coins have no initial value; every fifth has one up to 2^90.
          initialValue: index % 5 === 3 ? d.readBigUInt64LE(0) * 2n ** 26n + BigInt(d[8]!) : 0n,
          creationTime: this.timeOf(height),
          position: BigInt(2 * index + (at[0]! % 2)),
          nightValue: d.readBigUInt64LE(16) % 2n ** 60n,
        });
      }
      for (const index of block.spends ?? []) {
        if (index >= this.coins.length) throw new RangeError(`no first coin ${index} at block ${height}`);
        this.nightSpends.push({ height, index, spentTime: this.timeOf(height) });
      }
      this.sizes.push(this.coins.length);
    }
    return this.head;
  }

  /** Adds `count` blocks drawn from the stream: 0 to 3 first coins, and a Night spent now and then. */
  grow(count: number): number {
    for (let i = 0; i < count; i++) {
      const height = this.sizes.length;
      const at = sha(this.stream, "draw", height);
      const coins = at[0]! % 4;
      const total = this.coins.length + coins;
      const spends = total > 0 && at[1]! % 3 === 0 ? [at.readUInt32LE(2) % total] : [];
      this.add({ coins, spends });
    }
    return this.head;
  }

  /** The first coins of the era at `height`. */
  count(height: number): number {
    return height < this.era ? 0 : this.sizes[height]!;
  }

  /** The spent time of `index` at `height`, seconds since 1970; null while unspent. */
  spentAt(index: number, height: number): bigint | null {
    let spent: bigint | null = null;
    for (const u of this.nightSpends) if (u.index === index && u.height <= height) spent = u.spentTime;
    return spent;
  }

  coinOf(index: number): ChainCoin {
    return { ...this.coins[index]!, ...this.forcedValues.get(index) };
  }

  // ── the tests' own references ───────────────────────────────────────────────────────────────────────────────

  /** `file/first-coins` at `height`: bytes 0 to 3 of each owner's key, in index order. */
  mapAt(height: number): Uint8Array {
    return Buffer.concat(this.coins.slice(0, this.count(height)).map((c) => Buffer.from(c.owner.subarray(0, 4))));
  }

  /** `file/first-coins-changes` at `height`: each update's index and spent time since 2000, u32 each. */
  changesAt(height: number): Uint8Array {
    return Buffer.concat(
      this.nightSpends
        .filter((u) => u.height <= height)
        .map((u) => {
          const b = Buffer.alloc(8);
          b.writeUInt32LE(u.index, 0);
          b.writeUInt32LE(Number(u.spentTime - EPOCH), 4);
          return b;
        }),
    );
  }

  /** The 64-byte record of `index` at `height`, packed by the test. */
  recordAt(index: number, height: number): Uint8Array {
    const c = this.coinOf(index);
    const b = Buffer.alloc(64);
    Buffer.from(c.initialNonce).copy(b, 0);
    b.writeBigUInt64LE(c.initialValue & (2n ** 64n - 1n), 32);
    b.writeUInt32LE(Number(c.initialValue >> 64n), 40);
    b.writeUInt32LE(Number(c.creationTime - EPOCH), 44);
    b.writeUInt32LE(Number(c.position), 48);
    b.writeBigUInt64LE(c.nightValue, 52);
    const spent = this.spentAt(index, height);
    b.writeUInt32LE(spent === null ? 0xffff_ffff : Number(spent - EPOCH), 60);
    return Uint8Array.from(b);
  }

  /** Every record at `height`. */
  recordsAt(height: number): Uint8Array[] {
    return Array.from({ length: this.count(height) }, (_, i) => this.recordAt(i, height));
  }

  // ── the stored rows ───────────────────────────────────────────────────────────────────────────────────────

  #stored(c: ChainCoin): StoredFirstCoin {
    const f = this.coinOf(c.index);
    return {
      height: c.height,
      index: this.forcedIndexes.get(c.index) ?? c.index,
      owner: f.owner,
      values: { initialNonce: f.initialNonce, initialValue: f.initialValue, creationTime: f.creationTime, position: f.position, nightValue: f.nightValue, spentTime: null },
    };
  }

  async firstCoins(query: Query, from: number, to: number): Promise<StoredFirstCoin[]> {
    this.reads.firstCoins++;
    await query("SELECT 1", []);
    return this.coins.filter((c) => c.height >= from && c.height <= to).map((c) => this.#stored(c));
  }

  async updates(query: Query, from: number, to: number): Promise<StoredUpdate[]> {
    this.reads.updates++;
    await query("SELECT 1", []);
    return this.nightSpends.filter((u) => u.height >= from && u.height <= to);
  }

  async updateCount(query: Query, from: number, to: number): Promise<number> {
    this.reads.updateCount++;
    await query("SELECT 1", []);
    return this.nightSpends.filter((u) => u.height >= from && u.height <= to).length;
  }

  async treeSize(read: RowRead, height: number): Promise<number> {
    this.reads.treeSize++;
    await read.query("SELECT 1", []);
    if (!Number.isSafeInteger(height) || height < 0 || height > this.head) throw new Error(`no ledger state of height ${height} is stored`);
    return this.forcedSizes.get(height) ?? this.sizes[height]!;
  }

  async records(query: Query, era: number, height: number, first: number, end: number): Promise<StoredRecord[]> {
    this.reads.records++;
    await query("SELECT 1", []);
    this.recordReads.push({ era, height, first, end });
    return this.coins
      .filter((c) => c.height >= era && c.height <= height && c.index >= first && c.index < end && !this.hidden.has(c.index))
      .map((c) => {
        const stored = this.#stored(c);
        return { index: stored.index, values: { ...stored.values, spentTime: this.spentAt(c.index, height) } };
      });
  }

  /**
   * The statements that create the core's tables (`core-ledger-state`'s and `core-dust-generations`' migrations) and
   * write this chain's rows into them: each block one transaction, its first coins then its updates; a state per block
   * and a generation tree row where its size changes (the tree rows from height 0, so that one written from `from` on
   * has the row at or below `from`).
   */
  storedRows(from = 0): { readonly schema: string; readonly inserts: readonly (readonly [string, unknown[]])[] } {
    const schema = [ledgerStateSchema(), "CREATE SCHEMA core_dust_generations;", ...DUST_GENERATIONS_MIGRATIONS.map((m) => m.sql)].join("\n");
    const inserts: [string, unknown[]][] = [];
    const coin =
      "INSERT INTO core_dust_generations.first_coins (height, tx_index, event_index, logical_segment, physical_segment, initial_value, " +
      "owner, nonce, initial_nonce, creation_time, commitment_index, commitment, generation_index, night_value, generation_leaf) " +
      "VALUES ($1, 0, $2, 0, 0, $3::numeric, $4, $5, $6, $7, $8, $9, $10, $11::numeric, $12)";
    const update =
      "INSERT INTO core_dust_generations.updates (height, tx_index, event_index, logical_segment, physical_segment, generation_index, " +
      "dtime, generation_leaf) VALUES ($1, 1, $2, 0, 0, $3, $4, $5)";
    const filler = (label: string): Uint8Array => Uint8Array.from(sha(this.stream, "filler", label));
    const trees = new TreeRows();
    const root = Uint8Array.of(0);
    for (let h = 0; h < from; h++) trees.at(h, { "dust-generation": { firstFree: this.forcedSizes.get(h) ?? this.sizes[h]!, root } });
    for (let h = from; h <= this.head; h++) {
      this.coins
        .filter((c) => c.height === h)
        .forEach((c, k) => {
          const f = this.coinOf(c.index);
          inserts.push([
            coin,
            [h, k, f.initialValue.toString(), f.owner, filler(`nonce/${c.index}`), f.initialNonce, f.creationTime, f.position, filler(`commitment/${c.index}`), this.forcedIndexes.get(c.index) ?? c.index, f.nightValue.toString(), filler(`leaf/${c.index}`)],
          ]);
        });
      this.nightSpends
        .filter((u) => u.height === h)
        .forEach((u, k) => {
          inserts.push([update, [h, k, u.index, u.spentTime, filler(`leaf/${u.index}/${h}`)]]);
        });
      const key = filler(`state/${h}`);
      inserts.push([STATE_ROW_SQL, [h, key, key]]);
      const size = this.forcedSizes.get(h) ?? this.sizes[h]!;
      inserts.push(...trees.at(h, { zswap: { firstFree: 0, root }, "dust-commitment": { firstFree: 0, root }, "dust-generation": { firstFree: size, root } }));
    }
    return { schema, inserts };
  }
}
