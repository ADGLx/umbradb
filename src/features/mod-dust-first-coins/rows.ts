/**
 * What `mod-dust-first-coins` reads of the core: the stored first coins and generation updates of
 * `core-dust-generations` (the item `dust-generations`: `core_dust_generations.first_coins` and `.updates`, each keyed
 * `(height, tx_index, event_index)` and indexed by `(generation_index, height)`), and the generation tree's size after a
 * block (the last `core_ledger_state.dust_generation_tree` row at or below it, the item `ledger-state`, through
 * `treeAt`, which refuses a height above the committed one or outside the heights `core-ledger-state` stored).
 *
 * Every statement selects rows by height, so a read whose committed height is later gives the heights asked; the
 * records of a height are read by the index on `generation_index`, bounded below by the ledger era's first block (the
 * generation indexes start again at 0 in each era), so an update is joined to its first coin within the era only. A
 * first coin's record is created unspent: its spent time is null until an update of the era at or below the height
 * sets it.
 *
 * The builder takes the reads through {@link FirstCoinRows}, so its tests can give the rows without a database;
 * {@link STORED_FIRST_COIN_ROWS} is the SQL over the core's tables.
 */

import { FIRST_COINS_TABLE, UPDATES_TABLE } from "../../backbone/core-dust-generations/sql.js";
import { treeAt } from "../../backbone/core-ledger-state/sql.js";
import type { FirstCoinValues } from "../../private-sync/tables/index.js";
import type { RowRead } from "../../private-sync/tables/module/index.js";

/** One statement and its parameters, run in a read. */
export type Query = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

/** A stored first coin, as the map and the record take it. */
export interface StoredFirstCoin {
  readonly height: number;
  /** Its generation index: the map's and the table's index. */
  readonly index: number;
  /** Its owner's Dust public key, 32 bytes little-endian. */
  readonly owner: Uint8Array;
  /** Its record's values; `spentTime` null, as the ledger creates every record. */
  readonly values: FirstCoinValues;
}

/** A stored generation update: a record's Night spent. */
export interface StoredUpdate {
  readonly height: number;
  readonly index: number;
  /** The new spent time, seconds since 1970. */
  readonly spentTime: bigint;
}

/** A record as at a height: its index and values, the spent time that of its latest update at or below the height. */
export interface StoredRecord {
  readonly index: number;
  readonly values: FirstCoinValues;
}

/** The reads the builder and its source make. */
export interface FirstCoinRows {
  /** The first coins of blocks `from` to `to`, in chain order. */
  firstCoins(query: Query, from: number, to: number): Promise<StoredFirstCoin[]>;
  /** The generation updates of blocks `from` to `to`, in chain order. */
  updates(query: Query, from: number, to: number): Promise<StoredUpdate[]>;
  /** How many generation updates blocks `from` to `to` hold. */
  updateCount(query: Query, from: number, to: number): Promise<number>;
  /** The generation tree's size after block `height`, read through `read`; throws where `treeAt` refuses. */
  treeSize(read: RowRead, height: number): Promise<number>;
  /**
   * The records of indexes [`first`, `end`) at `height`, in index order, from the rows of blocks `era` to `height`:
   * each first coin with the spent time of its latest update at or below `height`. Gives what it finds; the caller
   * checks that every index is there.
   */
  records(query: Query, era: number, height: number, first: number, end: number): Promise<StoredRecord[]>;
}

const FIRST_COINS_SQL = `SELECT height, generation_index, owner, initial_nonce, initial_value, creation_time, commitment_index,
    night_value
  FROM ${FIRST_COINS_TABLE}
  WHERE height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

const UPDATES_SQL = `SELECT height, generation_index, dtime
  FROM ${UPDATES_TABLE}
  WHERE height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

const UPDATE_COUNT_SQL = `SELECT count(*) AS n FROM ${UPDATES_TABLE} WHERE height >= $1::bigint AND height <= $2::bigint`;

/**
 * The records of indexes [$3, $4) as at height $2, from the era's first block $1: by the index on `(generation_index,
 * height)` of both tables, each first coin with the `dtime` of its latest update in [$1, $2], null without one.
 */
const RECORDS_SQL = `SELECT f.generation_index, f.initial_nonce, f.initial_value, f.creation_time, f.commitment_index, f.night_value,
    (SELECT u.dtime FROM ${UPDATES_TABLE} u
      WHERE u.generation_index = f.generation_index AND u.height >= $1::bigint AND u.height <= $2::bigint
      ORDER BY u.height DESC, u.tx_index DESC, u.event_index DESC LIMIT 1) AS spent
  FROM ${FIRST_COINS_TABLE} f
  WHERE f.generation_index >= $3::bigint AND f.generation_index < $4::bigint AND f.height >= $1::bigint AND f.height <= $2::bigint
  ORDER BY f.generation_index`;

const big = (value: unknown, what: string): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new TypeError(`the stored ${what} is not an integer: ${String(value)}`);
};

const whole = (value: unknown, what: string): number => {
  const n = big(value, what);
  if (n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`the stored ${what} is outside 0 to 2^53 - 1: ${n}`);
  return Number(n);
};

const bytes = (value: unknown, what: string): Uint8Array => {
  if (!(value instanceof Uint8Array)) throw new TypeError(`the stored ${what} is not bytes`);
  return Uint8Array.from(value);
};

const time = (value: unknown, what: string): bigint | null => (value === null || value === undefined ? null : big(value, what));

function valuesOf(row: Record<string, unknown>, spent: unknown): FirstCoinValues {
  return {
    initialNonce: bytes(row.initial_nonce, "initial nonce"),
    initialValue: big(row.initial_value, "initial value"),
    creationTime: big(row.creation_time, "creation time"),
    position: big(row.commitment_index, "commitment index"),
    nightValue: big(row.night_value, "Night value"),
    spentTime: time(spent, "spent time"),
  };
}

/** The SQL over the core's tables (see the module comment). */
export const STORED_FIRST_COIN_ROWS: FirstCoinRows = Object.freeze({
  async firstCoins(query: Query, from: number, to: number): Promise<StoredFirstCoin[]> {
    return (await query(FIRST_COINS_SQL, [from, to])).map((row) => ({
      height: whole(row.height, "height"),
      index: whole(row.generation_index, "generation index"),
      owner: bytes(row.owner, "owner"),
      values: valuesOf(row, null),
    }));
  },
  async updates(query: Query, from: number, to: number): Promise<StoredUpdate[]> {
    return (await query(UPDATES_SQL, [from, to])).map((row) => ({
      height: whole(row.height, "height"),
      index: whole(row.generation_index, "generation index"),
      spentTime: big(row.dtime, "dtime"),
    }));
  },
  async updateCount(query: Query, from: number, to: number): Promise<number> {
    const [row] = await query(UPDATE_COUNT_SQL, [from, to]);
    return whole(row?.n ?? 0, "count of updates");
  },
  async treeSize(read: RowRead, height: number): Promise<number> {
    return whole((await treeAt(read, "dust-generation", BigInt(height))).firstFree, "generation tree's size");
  },
  async records(query: Query, era: number, height: number, first: number, end: number): Promise<StoredRecord[]> {
    return (await query(RECORDS_SQL, [era, height, first, end])).map((row) => ({
      index: whole(row.generation_index, "generation index"),
      values: valuesOf(row, row.spent),
    }));
  },
});
