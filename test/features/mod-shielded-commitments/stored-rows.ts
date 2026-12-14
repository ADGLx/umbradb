import { createHash } from "node:crypto";

import { writeLedgerEvents } from "../../../src/backbone/core-ledger-state/events.js";
import { ZSWAP_OUTPUTS_TABLE } from "../../../src/backbone/core-ledger-state/sql.js";
import type { Database, Transaction } from "../../../src/db/api.js";
import type { LedgerEvent } from "../../../src/ledger/types.js";
import { commitmentEntry } from "../../../src/private-sync/tables/index.js";
import type { ReadSource, RowRead } from "../../../src/private-sync/tables/module/index.js";
import type { ChainModel } from "../../private-sync/tables/module/model.js";
import { ledgerStateSchema, STATE_ROW_SQL, writeZswapTree } from "../../backbone/ledger-state-rows.js";

/**
 * Stored shielded outputs for the tests of `mod-shielded-commitments` without a ledger: the rows of
 * `core_ledger_state.zswap_outputs` and the Zswap tree's size (`core_ledger_state.zswap_tree`, a row where it changes)
 * that `core-ledger-state` would store for a chain, written into a database that holds only `core-ledger-state`'s
 * tables (its migrations) and the configuration entry its tree reads check. Read it at its highest stored height
 * (`STORED_HEIGHT`). The
 * outputs' count per block and their positions are a `ChainModel`'s (`test/private-sync/tables/module/model.ts`), so
 * the sync module's test submodules give the other parts consistently; each output's ciphertext starts with the model's
 * 36-byte entry, its other 188 bytes drawn, except every `noneEvery`-th output, which has no ciphertext (evidence
 * `none`): its entry is zeros.
 */

/** `core-ledger-state`'s tables, as its migrations create them, and its configuration entry. */
export const LEDGER_TABLES_SQL = ledgerStateSchema();

const drawn = (label: string, length: number): Uint8Array => {
  const out = new Uint8Array(length);
  for (let at = 0, i = 0; at < length; i++, at += 32) out.set(createHash("sha256").update(`${label}/${i}`).digest().subarray(0, Math.min(32, length - at)), at);
  return out;
};

/** One stored output. */
export interface StoredOutputRow {
  readonly height: number;
  readonly position: number;
  readonly ciphertext: Uint8Array | null;
}

/** How rows are written wrong, for the failures. */
export interface Damage {
  /** This position is left out (a gap). */
  readonly skip?: number;
  /** The state of this height stores a tree size one more than the outputs. */
  readonly wrongSize?: number;
}

/** A chain's stored outputs (see the module comment). */
export class StoredChain {
  readonly model: ChainModel;
  readonly noneEvery: number;

  constructor(model: ChainModel, options: { readonly noneEvery?: number } = {}) {
    this.model = model;
    this.noneEvery = options.noneEvery ?? 5;
  }

  /** The outputs of block `height`, in chain order. */
  outputs(height: number): StoredOutputRow[] {
    const [first, end] = this.model.outputs(height);
    const rows: StoredOutputRow[] = [];
    for (let p = first; p < end; p++) {
      const none = this.noneEvery > 0 && p % this.noneEvery === this.noneEvery - 1;
      const ciphertext = none ? null : Uint8Array.from([...this.model.commitmentEntry(p), ...drawn(`${this.model.stream}/ciphertext/${p}`, 188)]);
      rows.push({ height, position: p, ciphertext });
    }
    return rows;
  }

  /** The entries block `height` adds to the file. */
  added(height: number): Uint8Array {
    return Buffer.concat(this.outputs(height).map((o) => commitmentEntry(o.ciphertext)));
  }

  /** The file after block `height`: every output's entry, in tree order. */
  fileAfter(height: number): Uint8Array {
    return Buffer.concat(Array.from({ length: height + 1 }, (_, h) => this.added(h)));
  }

  /** Writes the rows of the blocks `from` to `to` into `db`, in one transaction. */
  async write(db: Database, from: number, to: number, damage: Damage = {}): Promise<void> {
    await db.transaction(async (tx) => {
      for (let h = from; h <= to; h++) {
        const outputs = this.outputs(h).filter((o) => o.position !== damage.skip);
        const size = this.model.outputsBefore(h + 1) + (damage.wrongSize === h ? 1 : 0);
        await writeBlock(tx, this.model.stream, h, outputs, size);
      }
    });
  }
}

/**
 * Writes block `height`'s `outputs` (evidence `none` for one with no ciphertext) and its state, the tree's size after
 * it being `size`; the commitments and the state's keys are drawn from `stream`.
 */
export async function writeBlock(tx: Transaction, stream: string, height: number, outputs: readonly StoredOutputRow[], size: number): Promise<void> {
  const events: LedgerEvent[] = outputs.map((o, i) => ({
    transaction: i,
    logicalSegment: 0,
    physicalSegment: 0,
    bytes: Uint8Array.of(height & 0xff, i),
    nullifier: null,
    commitment: drawn(`${stream}/commitment/${o.position}`, 32),
    treeIndex: BigInt(o.position),
    contractAddress: null,
    dust: null,
    kind: "zswap-output",
    evidence: o.ciphertext === null ? "none" : "ciphertext",
    ciphertext: o.ciphertext,
  }));
  if (events.length > 0) await writeLedgerEvents(tx, BigInt(height), events);
  const key = drawn(`${stream}/state/${height}`, 32);
  await tx.execute(STATE_ROW_SQL, [BigInt(height), key, key]);
  await writeZswapTree(tx, BigInt(height), BigInt(size));
}

/** A database's reads as the sync module's `ReadSource`. */
export const readsOf = (db: Database): ReadSource => ({ read: <T>(body: (read: RowRead) => Promise<T>) => db.read((read) => body(read as unknown as RowRead)) });

/** How many zswap outputs `db` holds. */
export async function storedOutputCount(db: Database): Promise<number> {
  const [row] = await db.read((read) => read.query(`SELECT count(*)::int AS n FROM ${ZSWAP_OUTPUTS_TABLE}`));
  return Number(row!.n);
}
