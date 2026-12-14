import { createHash } from "node:crypto";

import { DUST_SPENDS_MIGRATIONS, SPENDS_TABLE } from "../../../src/backbone/core-dust-spends/sql.js";
import { TREE_AT_SQL } from "../../../src/backbone/core-ledger-state/sql.js";
import type { Database } from "../../../src/db/api.js";
import { SPENDS_SQL } from "../../../src/features/mod-dust-spends/rows.js";
import { encodeSpendChunk, SPEND_CHUNK_ENTRIES, type SpendFileEntry, spendEntryOf, spendIndexEntry } from "../../../src/private-sync/tables/index.js";
import type { ReadSource, RowRead } from "../../../src/private-sync/tables/module/index.js";
import { ledgerStateSchema, STATE_ROW_SQL, treeRowSql } from "../../backbone/ledger-state-rows.js";

/**
 * Stored Dust spends for the tests of `mod-dust-spends` without a ledger: the rows of `core_dust_spends.spends` and the
 * two Dust tree counts of `core-ledger-state`'s tree tables that the core modules would store for a chain, written into a
 * database that holds only those two modules' tables (their migrations), or answered by a stand-in read. Before the
 * ledger era's first block the states hold an earlier era's counts, as a real chain's do, and a stored spend there
 * (which the core never writes) shows that no query reaches below the era. The expected files are computed here from
 * the rows, with the table layer's codec, whose bytes the codec's vector ties to the proof of concept's.
 */

/** `core-ledger-state`'s and `core-dust-spends`' tables, as their migrations create them. */
export const DUST_SPENDS_TABLES_SQL = [
  ledgerStateSchema(),
  "CREATE SCHEMA core_dust_spends;",
  ...DUST_SPENDS_MIGRATIONS.map((m) => m.sql),
].join("\n");

/** A stored spend, as `core_dust_spends.spends` holds it. */
export interface SpendRow {
  readonly height: number;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly nullifier: Uint8Array;
  readonly declaredTime: number;
  readonly fee: bigint;
  readonly commitment: Uint8Array;
  readonly position: number;
}

/** The two Dust tree counts after a block. */
export interface DustCounts {
  readonly commitmentFirstFree: number;
  readonly generationFirstFree: number;
}

/** A chain's stored Dust spends and counts, by height. */
export interface StoredDust {
  /** The ledger era's first block. */
  readonly first: number;
  /** The last height it holds. */
  readonly head: number;
  /** The spends stored at `height`, in chain order. */
  rowsAt(height: number): readonly SpendRow[];
  /** The counts stored after `height`; undefined when none is. */
  countsAt(height: number): DustCounts | undefined;
}

const drawn = (label: string): Buffer => createHash("sha256").update(label).digest();

/** The block times of the tests' chains: an hour a block from 2026-01-01, as `DustModel`'s. */
export const blockTime = (height: number): number => Date.UTC(2026, 0, 1) / 1000 + height * 3600;

/** How a generated chain is made. */
export interface GeneratedDustOptions {
  readonly first: number;
  readonly head: number;
  /** Heights with this many spends in place of the drawn count. */
  readonly spendsAt?: ReadonlyMap<number, number>;
  /** The most spends a block draws (3 by default). */
  readonly most?: number;
  /** A stored spend at the block before the era, which the core never writes (none by default). */
  readonly strayBelow?: boolean;
}

/**
 * A chain of drawn spends: per block of the era a drawn count of spends (or `spendsAt`'s) and 0 to 2 first coins, in
 * a drawn chain order, taking the commitment tree's positions one after another from 0 at the era's first block; times
 * a little before the block's; fees from a short list that repeats, or unique.
 */
export class GeneratedDust implements StoredDust {
  readonly stream: string;
  readonly first: number;
  readonly head: number;
  readonly #rows = new Map<number, SpendRow[]>();
  readonly #counts = new Map<number, DustCounts>();

  constructor(stream: string, options: GeneratedDustOptions) {
    this.stream = stream;
    this.first = options.first;
    this.head = options.head;
    const most = options.most ?? 3;
    for (let h = 0; h < this.first; h++) this.#counts.set(h, { commitmentFirstFree: 1000 + 7 * h, generationFirstFree: 300 + 2 * h });
    if (options.strayBelow === true && this.first > 0) {
      const h = this.first - 1;
      this.#rows.set(h, [{ height: h, txIndex: 0, eventIndex: 0, nullifier: drawn(`${stream}/stray`), declaredTime: blockTime(h), fee: 1n, commitment: drawn(`${stream}/stray/c`), position: 999_999 }]);
    }
    let position = 0;
    let coins = 0;
    let spends = 0;
    const FEES = [602_664_300n, 99_204_000n, 820_391_825_458_659n];
    for (let h = this.first; h <= this.head; h++) {
      const at = drawn(`${stream}/height/${h}`);
      const count = options.spendsAt?.get(h) ?? at[0]! % (most + 1);
      const firstCoins = at[1]! % 3;
      const rows: SpendRow[] = [];
      let made = 0;
      let tx = 0;
      for (let k = 0; made < count || k < firstCoins; ) {
        const d = drawn(`${stream}/${h}/${tx}`);
        // A first coin where the draw says so and some are left, else a spend.
        if (k < firstCoins && (made >= count || d[0]! % 4 === 0)) {
          k++;
          coins++;
        } else {
          const fee = d[1]! % 5 < 2 ? FEES[d[2]! % FEES.length]! : 100_000_000_000_000n + d.readBigUInt64LE(8) % 900_000_000_000_000n;
          rows.push({ height: h, txIndex: tx, eventIndex: 0, nullifier: drawn(`${stream}/nullifier/${h}/${tx}`), declaredTime: blockTime(h) - (d[3]! % 120), fee, commitment: drawn(`${stream}/commitment/${h}/${tx}`), position });
          made++;
          spends++;
        }
        position++;
        tx++;
      }
      this.#rows.set(h, rows);
      this.#counts.set(h, { commitmentFirstFree: position, generationFirstFree: coins });
    }
  }

  rowsAt(height: number): readonly SpendRow[] {
    return this.#rows.get(height) ?? [];
  }

  countsAt(height: number): DustCounts | undefined {
    return this.#counts.get(height);
  }
}

/** The file entry of a stored spend. */
export const entryOfRow = (row: SpendRow): SpendFileEntry => spendEntryOf(row.nullifier, row.declaredTime, row.fee, row.position);

/** The era's spends up to and with `height`, with their heights. */
export function spendsUpTo(chain: StoredDust, height: number): { readonly height: number; readonly entry: SpendFileEntry }[] {
  const out: { height: number; entry: SpendFileEntry }[] = [];
  for (let h = chain.first; h <= height; h++) for (const row of chain.rowsAt(h)) out.push({ height: h, entry: entryOfRow(row) });
  return out;
}

/** What the two files hold after `height`: the spend file's bytes, its mark, the index's bytes, and the entries. */
export function filesAfter(chain: StoredDust, height: number): { readonly spends: Uint8Array; readonly mark: number; readonly index: Uint8Array; readonly entries: number } {
  const all = spendsUpTo(chain, height);
  const chunks: Uint8Array[] = [];
  const starts: Uint8Array[] = [];
  let at = 0;
  let mark = 0;
  for (let first = 0; first < all.length; first += SPEND_CHUNK_ENTRIES) {
    const part = all.slice(first, first + SPEND_CHUNK_ENTRIES);
    const bytes = encodeSpendChunk(first, part[0]!.height, part.map((s) => s.entry));
    starts.push(spendIndexEntry(at));
    chunks.push(bytes);
    at += bytes.length;
    if (part.length === SPEND_CHUNK_ENTRIES) mark = at;
  }
  return { spends: Buffer.concat(chunks), mark, index: Buffer.concat(starts), entries: all.length };
}

/** How rows are stored wrong, for the failures. */
export interface Damage {
  /** The counts after this height give one spend more than the rows. */
  readonly wrongCount?: number;
  /** The second spend of this height takes the first's position. */
  readonly samePosition?: number;
}

/** `chain` with `damage`. */
export function damaged(chain: StoredDust, damage: Damage): StoredDust {
  return {
    first: chain.first,
    head: chain.head,
    rowsAt: (height) => {
      const rows = chain.rowsAt(height);
      if (damage.samePosition !== height || rows.length < 2) return rows;
      return rows.map((row, i) => (i === 1 ? { ...row, position: rows[0]!.position } : row));
    },
    countsAt: (height) => {
      const counts = chain.countsAt(height);
      if (counts === undefined || damage.wrongCount !== height) return counts;
      return { ...counts, commitmentFirstFree: counts.commitmentFirstFree + 1 };
    },
  };
}

/**
 * A read that answers the builder's statements from `chain`, as the database would (the spends' columns in the types
 * the core's read gives them; each Dust tree's row at a height, the count stored there), and counts the rows and the
 * heights it is asked for.
 */
export function standInRead(chain: StoredDust, asked: { rows: number; lowest: number } = { rows: 0, lowest: Number.POSITIVE_INFINITY }): RowRead {
  return {
    height: BigInt(chain.head),
    async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
      if (sql === SPENDS_SQL) {
        const [from, to] = params.map(Number) as [number, number];
        asked.lowest = Math.min(asked.lowest, from);
        const out: Record<string, unknown>[] = [];
        for (let h = from; h <= Math.min(to, chain.head); h++) {
          for (const row of chain.rowsAt(h)) {
            out.push({ height: BigInt(h), nullifier: Uint8Array.from(row.nullifier), declared_time: BigInt(row.declaredTime), fee: row.fee.toString(), commitment_index: BigInt(row.position) });
          }
        }
        asked.rows += out.length;
        return out;
      }
      const tree = sql === TREE_AT_SQL["dust-commitment"] ? "commitment" : sql === TREE_AT_SQL["dust-generation"] ? "generation" : undefined;
      if (tree !== undefined) {
        const height = Number(params[0]);
        asked.lowest = Math.min(asked.lowest, height);
        const counts = chain.countsAt(height);
        if (counts === undefined) return [{ covered: true, height: null, first_free: null, root: null }];
        const size = tree === "commitment" ? counts.commitmentFirstFree : counts.generationFirstFree;
        return [{ covered: true, height: BigInt(height), first_free: BigInt(size), root: Uint8Array.of(0) }];
      }
      throw new Error(`the stand-in read does not answer ${sql.slice(0, 60)}`);
    },
  };
}

/** `standInRead` as the sync module's reads. */
export const standInReads = (chain: StoredDust): ReadSource => ({ read: (body) => body(standInRead(chain)) });

/** Writes the rows and counts of the heights `from` to `to` into `db`, in one transaction. */
export async function writeStored(db: Database, chain: StoredDust, from: number, to: number): Promise<void> {
  await db.transaction(async (tx) => {
    for (let h = from; h <= to; h++) {
      const rows = chain.rowsAt(h);
      for (const row of rows) {
        await tx.execute(
          `INSERT INTO ${SPENDS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment, nullifier, declared_time, fee,
             commitment, commitment_index) VALUES ($1, $2, $3, 0, 0, $4, $5, $6, $7, $8)`,
          [BigInt(h), BigInt(row.txIndex), BigInt(row.eventIndex), row.nullifier, BigInt(row.declaredTime), row.fee, row.commitment, BigInt(row.position)],
        );
      }
      const counts = chain.countsAt(h);
      if (counts === undefined) continue;
      const key = drawn(`state/${h}`);
      await tx.execute(STATE_ROW_SQL, [BigInt(h), key, key]);
      // A tree row where the tree changes from the height before, and every tree at the first height stored.
      const before = chain.countsAt(h - 1);
      const zero = Uint8Array.of(0);
      if (before === undefined) await tx.execute(treeRowSql("zswap"), [BigInt(h), 0n, zero]);
      if (before?.commitmentFirstFree !== counts.commitmentFirstFree) {
        await tx.execute(treeRowSql("dust-commitment"), [BigInt(h), BigInt(counts.commitmentFirstFree), zero]);
      }
      if (before?.generationFirstFree !== counts.generationFirstFree) {
        await tx.execute(treeRowSql("dust-generation"), [BigInt(h), BigInt(counts.generationFirstFree), zero]);
      }
    }
  });
}

/** A database's reads as the sync module's `ReadSource`. */
export const readsOf = (db: Database): ReadSource => ({ read: <T>(body: (read: RowRead) => Promise<T>) => db.read((read) => body(read as unknown as RowRead)) });
