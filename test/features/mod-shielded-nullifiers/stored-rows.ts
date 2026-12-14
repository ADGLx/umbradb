import { createHash } from "node:crypto";

import { CORE_LEDGER_STATE_MIGRATIONS } from "../../../src/backbone/core-ledger-state/sql.js";
import { writeLedgerEvents } from "../../../src/backbone/core-ledger-state/events.js";
import type { Database } from "../../../src/db/api.js";
import type { LedgerEvent } from "../../../src/ledger/types.js";
import { NULLIFIER_COUNTS, NULLIFIERS_AFTER, NULLIFIERS_OF_HEIGHT, type NullifierRow } from "../../../src/features/mod-shielded-nullifiers/rows.js";
import { nullifierEntry, nullifierRecord } from "../../../src/private-sync/tables/index.js";
import type { ReadSource, RowRead } from "../../../src/private-sync/tables/module/index.js";

/**
 * The zswap inputs of a test chain, as `core_ledger_state.zswap_inputs` would hold them, and a stand-in read that
 * answers the submodule's three statements over them as the database does (`stored-rows.test.ts` holds the two to the
 * same answers on PostgreSQL and PGlite). Its statements are counted by kind.
 *
 * The generated chain draws, per height after genesis, 0 to 3 nullifiers over 0 to 2 transactions from a named stream;
 * every `sharedEvery`-th nullifier takes the first 7 bytes of the one before it, so entries of the file share 7 bytes.
 */

const sha = (...parts: (string | number)[]): Buffer => createHash("sha256").update(parts.join("/")).digest();

/** A row's columns as a statement returns them: numbers as text, the nullifier's bytes. */
type Columns = Record<string, unknown>;

const columns = (row: NullifierRow): Columns => ({
  height: String(row.height),
  tx_index: String(row.transactionIndex),
  event_index: String(row.eventIndex),
  nullifier: Uint8Array.from(row.nullifier),
});

const compare = (a: NullifierRow, b: readonly [number, number, number]): number =>
  a.height - b[0] || a.transactionIndex - b[1] || a.eventIndex - b[2];

/** How a generated chain is drawn. */
export interface ChainOptions {
  /** Every n-th nullifier shares its first 7 bytes with the one before it (none by default). */
  readonly sharedEvery?: number;
  /** Most nullifiers a height draws, 3 by default. */
  readonly most?: number;
}

/** The stored rows of a test chain (see the module comment). */
export class StoredRows {
  readonly rows: NullifierRow[];
  /** Statements answered, by kind: `height`, `after`, `counts`. */
  readonly statements = { height: 0, after: 0, counts: 0 };

  constructor(rows: readonly NullifierRow[] = []) {
    this.rows = [...rows].sort((a, b) => compare(a, [b.height, b.transactionIndex, b.eventIndex]));
  }

  /** A chain of heights 0 to `last` drawn from `stream` (see the module comment). */
  static generated(stream: string, last: number, options: ChainOptions = {}): StoredRows {
    const rows: NullifierRow[] = [];
    const most = options.most ?? 3;
    for (let h = 1; h <= last; h++) {
      const at = sha(stream, "height", h);
      const count = at[0]! % (most + 1);
      let tx = at[1]! % 3;
      let event = 0;
      for (let i = 0; i < count; i++) {
        if (at[2 + i]! % 2 === 1) {
          tx++;
          event = 0;
        }
        const nullifier = Uint8Array.from(sha(stream, "nullifier", rows.length));
        const every = options.sharedEvery;
        if (every !== undefined && rows.length > 0 && rows.length % every === 0) nullifier.set(rows.at(-1)!.nullifier.subarray(0, 7), 0);
        rows.push({ height: h, transactionIndex: tx, eventIndex: event++, nullifier });
      }
    }
    return new StoredRows(rows);
  }

  /** Adds rows (kept in chain order). */
  add(...rows: NullifierRow[]): this {
    this.rows.push(...rows);
    this.rows.sort((a, b) => compare(a, [b.height, b.transactionIndex, b.eventIndex]));
    return this;
  }

  /** The rows up to height `last`. */
  through(last: number): NullifierRow[] {
    return this.rows.filter((r) => r.height <= last);
  }

  /** The nullifiers before block `height`. */
  before(height: number): number {
    return this.rows.filter((r) => r.height < height).length;
  }

  /** The file at height `last`: every row's entry up to it. */
  file(last: number): Uint8Array {
    return Buffer.concat(this.through(last).map((r) => nullifierEntry(r.nullifier)));
  }

  /** The table's records at height `last`, by position. */
  records(last: number): Uint8Array[] {
    return this.through(last).map((r) => nullifierRecord(r.nullifier, r.height, r.transactionIndex));
  }

  /** The stand-in's answer to one statement. */
  answer(sql: string, params: readonly unknown[] = []): Columns[] {
    const p = params.map(Number);
    if (sql === NULLIFIERS_OF_HEIGHT) {
      this.statements.height++;
      return this.rows.filter((r) => r.height === p[0]).map(columns);
    }
    if (sql === NULLIFIERS_AFTER) {
      this.statements.after++;
      const [from, last, tx, event, limit] = p as [number, number, number, number, number];
      return this.rows.filter((r) => r.height >= from && r.height <= last && compare(r, [from, tx, event]) > 0).slice(0, limit).map(columns);
    }
    if (sql === NULLIFIER_COUNTS) {
      this.statements.counts++;
      const [from, to] = p as [number, number];
      const counts = new Map<number, number>();
      for (const r of this.rows) if (r.height >= from && r.height < to) counts.set(r.height, (counts.get(r.height) ?? 0) + 1);
      return [...counts].map(([height, count]) => ({ height: String(height), count: String(count) }));
    }
    throw new Error(`the stand-in read does not answer: ${sql}`);
  }

  /** A read at committed height `height` (null: none). */
  read(height: number | null = null): RowRead {
    return Object.freeze({ height: height === null ? null : BigInt(height), query: async (sql: string, params?: unknown[]) => this.answer(sql, params) });
  }

  /** Reads opened later; `opened` counts them. */
  reads(): ReadSource & { readonly opened: () => number } {
    let opened = 0;
    return {
      read: async <T>(body: (read: RowRead) => Promise<T>): Promise<T> => {
        opened++;
        return body(this.read());
      },
      opened: () => opened,
    };
  }

  /** The statements answered since the last call, and counting again from 0. */
  taken(): { height: number; after: number; counts: number } {
    const taken = { ...this.statements };
    this.statements.height = 0;
    this.statements.after = 0;
    this.statements.counts = 0;
    return taken;
  }
}

/** `core-ledger-state`'s schema and tables, as its migrations create them: the setup of a test database. */
export const LEDGER_STATE_SCHEMA = `CREATE SCHEMA core_ledger_state;\n${CORE_LEDGER_STATE_MIGRATIONS.map((m) => m.sql).join("\n")}`;

const event = (transaction: number, kind: LedgerEvent["kind"], fields: Partial<LedgerEvent>): LedgerEvent => ({
  transaction,
  kind,
  logicalSegment: 0,
  physicalSegment: 0,
  bytes: Uint8Array.of(transaction),
  nullifier: null,
  commitment: null,
  treeIndex: null,
  contractAddress: null,
  evidence: null,
  ciphertext: null,
  dust: null,
  ...fields,
});

/**
 * Writes `rows` with `core-ledger-state`'s own writer, one block at a time, the events of each transaction in emission
 * order so that each input gets its row's `event_index`, with events of other kinds among them: a zswap output after
 * the inputs of each transaction, a transaction of an output only at odd heights, a Dust spend (in no table of
 * `core-ledger-state`, whose nullifier the submodule never reads) at heights divisible by 5. The writer numbers each
 * transaction's events from 0, so a row's `eventIndex` must be its place among its transaction's inputs.
 */
export async function storeRows(db: Database, rows: StoredRows, last: number): Promise<void> {
  let position = 0;
  for (let h = 0; h <= last; h++) {
    const inputs = rows.rows.filter((r) => r.height === h);
    const events: LedgerEvent[] = [];
    const output = (tx: number): void => {
      events.push(event(tx, "zswap-output", { commitment: new Uint8Array(32).fill(position & 0xff), treeIndex: BigInt(position++), evidence: "none" }));
    };
    for (const tx of [...new Set(inputs.map((r) => r.transactionIndex))]) {
      const own = inputs.filter((r) => r.transactionIndex === tx).sort((a, b) => a.eventIndex - b.eventIndex);
      own.forEach((r, i) => {
        if (r.eventIndex !== i) throw new Error(`the input at ${h}/${tx}/${r.eventIndex} is not its transaction's event ${i}`);
        events.push(event(tx, "zswap-input", { nullifier: r.nullifier }));
      });
      output(tx);
    }
    if (h % 2 === 1) output(50);
    if (h % 5 === 0) events.push(event(60, "dust-spend-processed", { nullifier: new Uint8Array(32).fill(h & 0xff), commitment: new Uint8Array(32), treeIndex: 0n }));
    if (events.length > 0) await db.transaction((tx) => writeLedgerEvents(tx as never, BigInt(h), events));
  }
}
