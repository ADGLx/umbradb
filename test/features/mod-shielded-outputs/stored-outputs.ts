import { createHash } from "node:crypto";

import { writeLedgerEvents } from "../../../src/backbone/core-ledger-state/events.js";
import type { Database } from "../../../src/db/api.js";
import type { LedgerEvent } from "../../../src/ledger/types.js";
import { commitmentEntry, readRecord } from "../../../src/private-sync/tables/index.js";
import type { ReadSource, RowRead } from "../../../src/private-sync/tables/module/index.js";
import { STATE_ROW_SQL, writeZswapTree } from "../../backbone/ledger-state-rows.js";

/**
 * Stored shielded outputs for the tests of `mod-shielded-outputs` without a ledger: the rows of
 * `core_ledger_state.zswap_outputs` and the Zswap tree's size (`core_ledger_state.zswap_tree`, a row where it changes)
 * that `core-ledger-state` would store, written into a database holding only `core-ledger-state`'s tables (`LEDGER_TABLES_SQL` of
 * `../mod-shielded-commitments/stored-rows.ts`). The outputs of each block are given by count, so a test can have
 * blocks of none, one or tens of thousands; each output's commitment (32 bytes) and ciphertext (224 bytes) are drawn
 * from the stream, except every `noneEvery`-th position, which has no ciphertext (evidence `none`).
 */

const drawn = (label: string, length: number): Uint8Array => {
  const out = new Uint8Array(length);
  for (let at = 0, i = 0; at < length; i++, at += 32) out.set(createHash("sha256").update(`${label}/${i}`).digest().subarray(0, Math.min(32, length - at)), at);
  return out;
};

/** How rows are written wrong, for the failures. */
export interface OutputDamage {
  /** This position is left out (a gap). */
  readonly skip?: number;
}

/** The most rows one insert writes. */
const INSERT_ROWS = 4096;

export class StoredOutputs {
  readonly stream: string;
  readonly noneEvery: number;
  /** Outputs of each block, by height. */
  readonly counts: number[] = [];
  /** The tree's size after each block, by height. */
  readonly sizes: number[] = [];
  readonly #commitments = new Map<number, Uint8Array>();
  readonly #ciphertexts = new Map<number, Uint8Array | null>();

  constructor(stream: string, counts: readonly number[] = [], options: { readonly noneEvery?: number } = {}) {
    this.stream = stream;
    this.noneEvery = options.noneEvery ?? 7;
    this.add(...counts);
  }

  /** Adds blocks with these counts of outputs after the last. */
  add(...counts: readonly number[]): this {
    for (const n of counts) {
      this.counts.push(n);
      this.sizes.push((this.sizes.at(-1) ?? 0) + n);
    }
    return this;
  }

  /** Adds blocks until the tree holds `size` positions, at most `perBlock` a block; returns the last height. */
  growTo(size: number, perBlock: number): number {
    while ((this.sizes.at(-1) ?? 0) < size) this.add(Math.min(perBlock, size - (this.sizes.at(-1) ?? 0)));
    return this.head;
  }

  get head(): number {
    return this.counts.length - 1;
  }

  /** The positions of block `height`: [first, end). */
  positions(height: number): readonly [number, number] {
    return [height === 0 ? 0 : this.sizes[height - 1]!, this.sizes[height]!];
  }

  commitment(p: number): Uint8Array {
    let c = this.#commitments.get(p);
    if (c === undefined) this.#commitments.set(p, (c = drawn(`${this.stream}/commitment/${p}`, 32)));
    return c;
  }

  ciphertext(p: number): Uint8Array | null {
    let c = this.#ciphertexts.get(p);
    if (c === undefined) {
      c = this.noneEvery > 0 && p % this.noneEvery === this.noneEvery - 1 ? null : drawn(`${this.stream}/ciphertext/${p}`, 224);
      this.#ciphertexts.set(p, c);
    }
    return c;
  }

  /** The read record of position `p`. */
  record(p: number): Uint8Array {
    return readRecord(this.commitment(p), this.ciphertext(p));
  }

  /** The records of every position the tree holds after block `height`. */
  records(height: number): Uint8Array[] {
    return Array.from({ length: this.sizes[height]! }, (_, p) => this.record(p));
  }

  /** The commitments file's entries of every position the tree holds after block `height`. */
  file(height: number): Uint8Array {
    return Buffer.concat(Array.from({ length: this.sizes[height]! }, (_, p) => commitmentEntry(this.ciphertext(p))));
  }

  /** Writes the rows of the blocks `from` to `to` into `db`, a block a transaction. */
  async write(db: Database, from = 0, to = this.head, damage: OutputDamage = {}): Promise<void> {
    for (let h = from; h <= to; h++) {
      const [first, end] = this.positions(h);
      await db.transaction(async (tx) => {
        for (let at = first; at < end; at += INSERT_ROWS) {
          const events: LedgerEvent[] = [];
          for (let p = at; p < Math.min(end, at + INSERT_ROWS); p++) {
            if (p === damage.skip) continue;
            const ciphertext = this.ciphertext(p);
            events.push({
              transaction: p - first,
              logicalSegment: 0,
              physicalSegment: 0,
              bytes: Uint8Array.of(h & 0xff, p & 0xff),
              nullifier: null,
              commitment: this.commitment(p),
              treeIndex: BigInt(p),
              contractAddress: null,
              dust: null,
              kind: "zswap-output",
              evidence: ciphertext === null ? "none" : "ciphertext",
              ciphertext,
            });
          }
          if (events.length > 0) await writeLedgerEvents(tx, BigInt(h), events);
        }
        const key = drawn(`${this.stream}/state/${h}`, 32);
        await tx.execute(STATE_ROW_SQL, [BigInt(h), key, key]);
        await writeZswapTree(tx, BigInt(h), BigInt(this.sizes[h]!));
      });
    }
  }
}

/** A database's reads as the sync module's `ReadSource`, counting the statements run. */
export function countedReads(db: Database): ReadSource & { statements: number; reads: number } {
  const counted = {
    statements: 0,
    reads: 0,
    read<T>(body: (read: RowRead) => Promise<T>): Promise<T> {
      counted.reads++;
      return db.read((read) =>
        body({
          get height() {
            return read.height;
          },
          query: (sql: string, params?: unknown[]) => {
            counted.statements++;
            return read.query(sql, params) as Promise<Record<string, unknown>[]>;
          },
        }),
      );
    },
  };
  return counted;
}
