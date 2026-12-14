/**
 * What `mod-shielded-nullifiers` reads of the stored chain: the `zswap-input` rows of `core_ledger_state.events`
 * (`core-ledger-state`'s `ledger-events` item), each a shielded nullifier the ledger added to its set, in chain order
 * `(height, tx_index, event_index)`. A Dust spend is another kind and is never read. Rows are selected by height, so a
 * read at a later committed height gives the heights asked. The table has no index on its kind: every statement is
 * bounded by height, which its primary key starts with.
 *
 * Each orders by the table's columns, never by the text columns it returns. Three statements: the nullifiers of one height; the nullifiers from a row on, in chain order, a page at a time; the
 * count of nullifiers of each height of a range.
 */

import type { RowRead } from "../../private-sync/tables/module/index.js";

/** Bytes of a stored nullifier. */
const NULLIFIER_BYTES = 32;

/** One stored nullifier: where it was spent, and its 32 bytes. */
export interface NullifierRow {
  readonly height: number;
  /** The transaction's index in its block, in application order. */
  readonly transactionIndex: number;
  /** The event's index in its transaction. */
  readonly eventIndex: number;
  readonly nullifier: Uint8Array;
}

/** Runs one statement: a read's `query`, or one that opens a read of its own for each statement. */
export type Query = RowRead["query"];

/** The nullifiers of block `$1`, in chain order. */
export const NULLIFIERS_OF_HEIGHT = `SELECT e.height::text AS height, e.tx_index::text AS tx_index, e.event_index::text AS event_index, e.nullifier
  FROM core_ledger_state.events e
  WHERE e.height = $1::bigint AND e.kind = 'zswap-input'
  ORDER BY e.tx_index, e.event_index`;

/**
 * At most `$5` nullifiers after the row `($1, $3, $4)` (height, transaction, event) and at heights up to `$2`, in chain
 * order. `$3` and `$4` of −1 start at height `$1`'s first row.
 */
export const NULLIFIERS_AFTER = `SELECT e.height::text AS height, e.tx_index::text AS tx_index, e.event_index::text AS event_index, e.nullifier
  FROM core_ledger_state.events e
  WHERE e.kind = 'zswap-input' AND e.height >= $1::bigint AND e.height <= $2::bigint
    AND (e.height, e.tx_index, e.event_index) > ($1::bigint, $3::bigint, $4::bigint)
  ORDER BY e.height, e.tx_index, e.event_index
  LIMIT $5::integer`;

/** The nullifiers of each height of [`$1`, `$2`) that has any, in height order. */
export const NULLIFIER_COUNTS = `SELECT e.height::text AS height, count(*)::text AS count
  FROM core_ledger_state.events e
  WHERE e.kind = 'zswap-input' AND e.height >= $1::bigint AND e.height < $2::bigint
  GROUP BY e.height
  ORDER BY e.height`;

/** Nullifiers one page of {@link NULLIFIERS_AFTER} reads. */
export const PAGE_ROWS = 4096;

/** Heights one statement of {@link NULLIFIER_COUNTS} counts. */
export const COUNT_HEIGHTS = 10_000;

function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`mod-shielded-nullifiers: a stored ${what} of ${String(value)}`);
  return n;
}

function rowOf(row: Record<string, unknown>): NullifierRow {
  const height = whole(row.height, "height");
  const bytes = row.nullifier;
  if (!(bytes instanceof Uint8Array) || bytes.length !== NULLIFIER_BYTES) {
    throw new Error(`mod-shielded-nullifiers: a zswap-input row at height ${height} whose nullifier is not ${NULLIFIER_BYTES} bytes`);
  }
  return { height, transactionIndex: whole(row.tx_index, "transaction index"), eventIndex: whole(row.event_index, "event index"), nullifier: Uint8Array.from(bytes) };
}

/** The nullifiers of block `height`, in chain order. */
export async function nullifiersOf(query: Query, height: number): Promise<NullifierRow[]> {
  return (await query(NULLIFIERS_OF_HEIGHT, [height])).map(rowOf);
}

/** Where a read of rows in chain order goes on from: after this row, or (`undefined`) from its height's first row. */
export type RowKey = readonly [height: number, transactionIndex: number, eventIndex: number];

/**
 * The nullifiers from height `from` on (after `after`, a row of that height, when given) up to height `last`, in
 * chain order, a page of at most {@link PAGE_ROWS} at a time.
 */
export async function* nullifiersFrom(query: Query, from: number, last: number, after?: RowKey): AsyncGenerator<NullifierRow[]> {
  let key: RowKey = after ?? [from, -1, -1];
  for (;;) {
    if (key[0] > last) return;
    const page = (await query(NULLIFIERS_AFTER, [key[0], last, key[1], key[2], PAGE_ROWS])).map(rowOf);
    if (page.length === 0) return;
    yield page;
    if (page.length < PAGE_ROWS) return;
    const end = page.at(-1)!;
    key = [end.height, end.transactionIndex, end.eventIndex];
  }
}

/** The count of nullifiers of each height of [`from`, `to`) that has any, in height order, in ranges of {@link COUNT_HEIGHTS}. */
export async function* nullifierCounts(query: Query, from: number, to: number): AsyncGenerator<readonly [height: number, count: number]> {
  for (let a = from; a < to; a += COUNT_HEIGHTS) {
    const b = Math.min(to, a + COUNT_HEIGHTS);
    for (const row of await query(NULLIFIER_COUNTS, [a, b])) yield [whole(row.height, "height"), whole(row.count, "count")];
  }
}
