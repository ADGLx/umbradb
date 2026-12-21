/**
 * The SQL of `core-block-commit` (`./core-block-commit.ts`): its tables, its migration, the statements it writes each
 * block with, and the cursor reads.
 *
 * **The tables**, created by its migration `001` under the part's role:
 * - `core_block_commit.blocks (height) → hash, block_time`. A hash is 32 bytes (`CHECK`) and unique: the unique index
 *   {@link BLOCKS_HASH_KEY} refuses a block whose hash an earlier block already has. `block_time` is the block's own
 *   time, a `timestamptz` converted exactly from the node's milliseconds and read back as RFC 3339 text. The conversion
 *   uses PostgreSQL's integer interval input (`'<ms> milliseconds'`), never a floating-point value: `to_timestamp`, and
 *   `bigint * interval` (which multiplies by a `double precision`), both round far from 1970. On PostgreSQL 18.6 and
 *   PGlite 0.5.10, 253402300799999 ms becomes `…59.999008Z` that way.
 * - `core_block_commit.runtimes (height) → spec_version, ledger_version`: a row at the first stored height (S) and at
 *   each height whose spec version or ledger version differs from the height before's. The versions of a height are
 *   the last row at or below it ({@link runtimeAt}).
 *
 * A block's parent hash is not stored with it: it is the hash at the height below, and block S's is the one
 * `core_chain.identity` holds ({@link parentHashAt}).
 */

import type { BlockWriteHandle, CommittedHeight, ReadHandle } from "../../db/api.js";
import { repeatedStatement } from "../../db/repeated-statements.js";
import type { BlockRef } from "../../runner/block-source.js";
import { IDENTITY_TABLE } from "../core-chain/sql.js";

/** The blocks table, whose last row is the cursor. */
export const BLOCKS_TABLE = "core_block_commit.blocks";

/** The runtimes table: the spec and ledger versions, a row where they change. */
export const RUNTIMES_TABLE = "core_block_commit.runtimes";

/**
 * The blocks table's former name, being retired (the cursor-table helper, `cursorTable`, is a different thing).
 * `src/runner/loop.ts` still imports it.
 * @deprecated Use {@link BLOCKS_TABLE}.
 */
export const CURSOR_TABLE = BLOCKS_TABLE;

/** The blocks table's unique constraint on `hash`, whose violation is `duplicate-block-hash`. */
export const BLOCKS_HASH_KEY = "blocks_hash_key";

/** `core-block-commit`'s migrations: applied once and recorded under `core-block-commit`; they never change. */
export const CORE_BLOCK_COMMIT_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${BLOCKS_TABLE} (
  height bigint PRIMARY KEY CHECK (height >= 0),
  hash bytea NOT NULL UNIQUE CHECK (octet_length(hash) = 32),
  block_time timestamptz NOT NULL
);
CREATE TABLE ${RUNTIMES_TABLE} (
  height bigint PRIMARY KEY CHECK (height >= 0),
  spec_version integer NOT NULL CHECK (spec_version >= 0),
  ledger_version text NOT NULL CHECK (ledger_version <> '')
);`,
  },
]);

const PRESENT_SQL = "SELECT to_regclass('core_block_commit.blocks') IS NOT NULL AS present";
/**
 * The committed height, read first in every read: prepared on PostgreSQL (`../../db/repeated-statements.ts`). It names
 * only `blocks.height`, a column every schema of the table has, so it runs on a database an earlier build wrote and the
 * startup's migration checksum check can refuse that database by name.
 */
const HEIGHT_SQL = repeatedStatement(`SELECT height FROM ${BLOCKS_TABLE} ORDER BY height DESC LIMIT 1`);
/** The head read, in every block's transaction (the cursor check): prepared on PostgreSQL. */
const CURSOR_SQL = repeatedStatement(`SELECT height, hash FROM ${BLOCKS_TABLE} ORDER BY height DESC LIMIT 1`);
/**
 * Block h's parent hash: the hash stored at h − 1, or for block S the parent hash `core-chain` recorded in the
 * identity. Null below S, without an identity row, or with neither stored.
 */
const PARENT_HASH_SQL = `SELECT CASE WHEN i.start_height = $1::bigint THEN i.start_parent_hash ELSE b.hash END AS parent_hash
  FROM ${IDENTITY_TABLE} i LEFT JOIN ${BLOCKS_TABLE} b ON b.height = $1::bigint - 1 AND i.start_height < $1::bigint
  WHERE i.id = 1`;
const START_PRESENT_SQL = `SELECT to_regclass('${IDENTITY_TABLE}') IS NOT NULL
  AND to_regclass('${BLOCKS_TABLE}') IS NOT NULL AS present`;
const START_HASH_SQL = `SELECT b.hash FROM ${IDENTITY_TABLE} i JOIN ${BLOCKS_TABLE} b ON b.height = i.start_height
  WHERE i.id = 1`;
const BLOCK_SQL = `INSERT INTO ${BLOCKS_TABLE} (height, hash, block_time)
  VALUES ($1, $2, timestamptz 'epoch' + ($3::bigint::text || ' milliseconds')::interval)`;
const RUNTIME_SQL = `INSERT INTO ${RUNTIMES_TABLE} (height, spec_version, ledger_version) VALUES ($1, $2, $3)`;
const RUNTIME_AT_SQL = `SELECT height, spec_version, ledger_version FROM ${RUNTIMES_TABLE}
  WHERE height <= $1::bigint ORDER BY height DESC LIMIT 1`;
const PARENT_SQL = `SELECT hash FROM ${BLOCKS_TABLE} WHERE height = $1`;

/** One row of the blocks table, as {@link insertBlockRow} writes it. */
export interface BlockRow {
  readonly height: bigint;
  readonly hash: Uint8Array;
  /** The block's own time in milliseconds since 1970, converted exactly (see the file comment). */
  readonly timestampMs: bigint;
}

/** Inserts one row of the blocks table; a hash already there violates {@link BLOCKS_HASH_KEY}. */
export async function insertBlockRow(w: Pick<BlockWriteHandle, "execute">, row: BlockRow): Promise<void> {
  const { height, hash, timestampMs } = row;
  await w.execute(BLOCK_SQL, [height, hash, timestampMs]);
}

/**
 * A block's runtime versions: the spec version of the runtime that built it, and the ledger version it was applied
 * with.
 */
export interface RuntimeVersions {
  readonly specVersion: number;
  readonly ledgerVersion: string;
}

/** One row of the runtimes table: the versions in force from `height` on, until the next row. */
export interface RuntimeRow extends RuntimeVersions {
  readonly height: bigint;
}

/** Inserts one row of the runtimes table. */
export async function insertRuntimeRow(w: Pick<BlockWriteHandle, "execute">, row: RuntimeRow): Promise<void> {
  await w.execute(RUNTIME_SQL, [row.height, row.specVersion, row.ledgerVersion]);
}

/**
 * The runtime versions in force at `height`: the runtimes table's last row at or below it; null when none is (below
 * the first stored height). The table holds rows of committed blocks only, so a read handle never sees one above the
 * committed cursor. Takes any handle that reads.
 */
export async function runtimeAt(read: Pick<ReadHandle, "query">, height: bigint): Promise<RuntimeRow | null> {
  const [row] = await read.query(RUNTIME_AT_SQL, [height]);
  if (row === undefined) return null;
  return Object.freeze({
    height: BigInt(row.height as bigint | number | string),
    specVersion: Number(row.spec_version),
    ledgerVersion: row.ledger_version as string,
  });
}

const BOUNDS_SQL = `SELECT min(height) AS low, max(height) AS high FROM ${BLOCKS_TABLE} WHERE height <= $1::bigint`;
const ALL_BOUNDS_SQL = `SELECT min(height) AS low, max(height) AS high FROM ${BLOCKS_TABLE}`;
const RUNTIMES_UP_TO_SQL = `SELECT height, ledger_version FROM ${RUNTIMES_TABLE} WHERE height <= $1::bigint ORDER BY height`;

/**
 * The lowest and highest heights the blocks table holds, up to `upTo` when given; both null when it holds none. Takes
 * any handle that reads.
 */
export async function blockBounds(
  read: Pick<ReadHandle, "query">,
  upTo?: bigint,
): Promise<{ readonly low: bigint | null; readonly high: bigint | null }> {
  const [bounds] = upTo === undefined ? await read.query(ALL_BOUNDS_SQL) : await read.query(BOUNDS_SQL, [upTo]);
  const heightOf = (value: unknown): bigint | null =>
    value === null || value === undefined ? null : BigInt(value as bigint | number | string);
  return { low: heightOf(bounds?.low), high: heightOf(bounds?.high) };
}

/** The runtimes rows at or below `height`, in height order, as `height` and `ledger_version`. Takes any handle that reads. */
export function runtimeRowsUpTo(read: Pick<ReadHandle, "query">, height: bigint): Promise<Record<string, unknown>[]> {
  return read.query(RUNTIMES_UP_TO_SQL, [height]);
}

const BLOCK_SECONDS_SQL = `SELECT hash, floor(extract(epoch FROM block_time))::bigint AS seconds FROM ${BLOCKS_TABLE}
  WHERE height = $1::bigint`;

/**
 * The hash of the block stored at `height` and its time in whole seconds since 1970, rounded down; null when no block
 * of that height is stored. Takes any handle that reads.
 */
export async function blockHashAndSeconds(
  read: Pick<ReadHandle, "query">,
  height: bigint | number,
): Promise<{ readonly hash: Uint8Array; readonly seconds: bigint } | null> {
  const [row] = await read.query(BLOCK_SECONDS_SQL, [height]);
  if (row === undefined) return null;
  return { hash: row.hash as Uint8Array, seconds: BigInt(row.seconds as bigint | number | string) };
}

/** The hash of the block stored at `height`, or `undefined` if none is. Takes any handle that reads. */
export async function hashAt(read: Pick<ReadHandle, "query">, height: bigint): Promise<Uint8Array | undefined> {
  const [row] = await read.query(PARENT_SQL, [height]);
  return row?.hash as Uint8Array | undefined;
}

/**
 * The parent hash of block `height`, in one statement: the hash of the block stored at `height` − 1, or for block S
 * the parent hash `core_chain.identity` holds (S = 0 included). Null below S, before the identity has a row, and when
 * neither is stored (block S not committed yet, or no block at `height` − 1). Takes any handle that reads.
 */
export async function parentHashAt(read: Pick<ReadHandle, "query">, height: bigint): Promise<Uint8Array | null> {
  const [row] = await read.query(PARENT_HASH_SQL, [height]);
  return (row?.parent_hash as Uint8Array | null | undefined) ?? null;
}

/**
 * The hash of block S, from its blocks row (the row at `core_chain.identity`'s start height); null before both tables
 * exist, before the identity has a row and until block S commits. Takes any handle that reads.
 */
export async function readStartHash(read: Pick<ReadHandle, "query">): Promise<Uint8Array | null> {
  const [tables] = await read.query(START_PRESENT_SQL);
  if (tables?.present !== true) return null;
  const [row] = await read.query(START_HASH_SQL);
  return (row?.hash as Uint8Array | undefined) ?? null;
}

/**
 * The cursor, read through `read` (a read handle, or the block's transaction): the blocks table's row of the highest
 * height, with its parent hash from {@link parentHashAt}; null before the table exists (a database before its first
 * startup) or while it holds no row. Throws a plain `Error` for a cursor whose parent hash is stored nowhere, which a
 * database this build wrote never has: block S's transaction records it with the block.
 */
export async function readCursor(read: Pick<ReadHandle, "query">): Promise<BlockRef | null> {
  const [table] = await read.query(PRESENT_SQL);
  if (table?.present !== true) return null;
  const [row] = await read.query(CURSOR_SQL);
  if (row === undefined) return null;
  const height = row.height as bigint;
  const parentHash = await parentHashAt(read, height);
  if (parentHash === null) {
    throw new Error(
      `the cursor, block ${height}, has no parent hash stored: neither a block at ${height - 1n} in ${BLOCKS_TABLE} ` +
        `nor, for block S, the parent hash in ${IDENTITY_TABLE}; the database was not written by this build's backbone`,
    );
  }
  return Object.freeze({ height, hash: row.hash as Uint8Array, parentHash });
}

/** The database API's committed height: the cursor's height, read through the read's own handle. */
export const cursorHeight: CommittedHeight = async (read) => {
  const [table] = await read.query(PRESENT_SQL);
  if (table?.present !== true) return null;
  const [row] = await read.query(HEIGHT_SQL);
  return (row?.height as bigint | undefined) ?? null;
};

/**
 * {@link cursorHeight} for one opened database: once a read found the blocks table, later reads skip the `to_regclass`
 * check, one statement fewer in every read. The table is append-only and never dropped while the database is open.
 */
export function openedCursorHeight(): CommittedHeight {
  let present = false;
  return async (read) => {
    if (!present) {
      const [table] = await read.query(PRESENT_SQL);
      if (table?.present !== true) return null;
      present = true;
    }
    const [row] = await read.query(HEIGHT_SQL);
    return (row?.height as bigint | undefined) ?? null;
  };
}
