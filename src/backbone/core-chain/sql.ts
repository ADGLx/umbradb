/**
 * The SQL of `core-chain` (`./core-chain.ts`, `./history.ts`): its tables, its migrations, the statements that record
 * the identity and the configuration history, and the reads of both.
 *
 * **Its tables** live in its reserved schema `core_chain`. Its one migration, `001` ({@link CORE_CHAIN_MIGRATION}),
 * creates them as the writer's login, and every module role can read them:
 * - the history's `core_chain.config`;
 * - `core_chain.identity`, one row holding the genesis hash, S, and the parent hash of block S, which is null until
 *   block S commits. Block S's parent is below S, so no `core_block_commit.blocks` row holds its hash: this column is
 *   the one place it is kept, and the parent lookup (`parentHashAt`, `../core-block-commit/sql.ts`) reads it for S.
 *
 * **The history table's columns**:
 * - `(entry_id, start)`: the key;
 * - `stop`: null when absent, and always null for `core`, enforced by a `CHECK` (its stop is operational);
 * - `version`: text, a module's semver or the core version's canonical JSON;
 * - `data` and `data_hash`: the data fields as `jsonb` (written as their canonical JSON) and their SHA-256. Both are
 *   null for a scheduled revision, which records only id, start, stop and version, and otherwise both are present (a
 *   `CHECK`);
 * - `provides`: the names of the `table` items the revision provides (`tableItemsOf`, `./history.ts`): a module's from
 *   the build's declaration of it, and `core`'s from the build's backbone parts.
 *
 * Every module role reads the history table (through the database API's default privileges on `core_chain`); none
 * writes it.
 */

import type { ConfigHashRow, HistoryRow } from "../../config/history.js";
import type { PlainObject } from "../../config/plain-data.js";
import type { BlockWriteHandle, ReadHandle, Transaction } from "../../db/api.js";
import { keyOrderTerm } from "../../deterministic-postgresql/index.js";

/** The identity's table: one row (id = 1). */
export const IDENTITY_TABLE = "core_chain.identity";

/**
 * `core-chain`'s one migration, `001`, which creates the history's table and the identity's. It is applied once and
 * recorded under `core-chain`, and it never changes once a database has applied it, since its checksum is fixed by the
 * databases that applied it; a later version adds its migrations after it. Earlier builds created the two tables with
 * two migrations, `001` and `002`: a database they wrote recorded another `001`, so startup refuses it before any
 * migration runs (`migration-checksum-changed`).
 */
export const CORE_CHAIN_MIGRATION: { readonly id: string; readonly sql: string } = Object.freeze({
  id: "001",
  sql: `CREATE TABLE core_chain.config (
  entry_id text NOT NULL,
  start bigint NOT NULL CHECK (start >= 0),
  stop bigint CHECK (stop >= start),
  version text NOT NULL,
  data jsonb,
  data_hash bytea,
  provides text[] NOT NULL,
  PRIMARY KEY (entry_id, start),
  CHECK ((data IS NULL AND data_hash IS NULL) OR (data IS NOT NULL AND octet_length(data_hash) = 32)),
  CHECK (entry_id <> 'core' OR stop IS NULL)
);
CREATE TABLE ${IDENTITY_TABLE} (
  id smallint PRIMARY KEY CHECK (id = 1),
  genesis_hash bytea NOT NULL CHECK (octet_length(genesis_hash) = 32),
  start_height bigint NOT NULL CHECK (start_height >= 0),
  start_parent_hash bytea CHECK (octet_length(start_parent_hash) = 32)
);`,
});

/** `core-chain`'s migrations: its one, `001`, which creates the history's table and the identity's. */
export const CORE_CHAIN_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  CORE_CHAIN_MIGRATION,
]);

/** The chain's identity as `core_chain.identity` holds it. */
export interface ChainIdentity {
  readonly genesisHash: Uint8Array;
  /** S. */
  readonly start: bigint;
  /** The parent hash of block S, as the block gave it (at S = 0, the genesis block's); null until block S commits. */
  readonly startParentHash: Uint8Array | null;
}

const IDENTITY_PRESENT_SQL = "SELECT to_regclass('core_chain.identity') IS NOT NULL AS present";
const IDENTITY_SQL = `SELECT genesis_hash, start_height, start_parent_hash FROM ${IDENTITY_TABLE} WHERE id = 1`;
const RECORD_IDENTITY_SQL = `INSERT INTO ${IDENTITY_TABLE} (id, genesis_hash, start_height) VALUES (1, $1, $2)
  ON CONFLICT (id) DO UPDATE SET genesis_hash = EXCLUDED.genesis_hash, start_height = EXCLUDED.start_height`;
const START_PARENT_SQL = `UPDATE ${IDENTITY_TABLE} SET start_parent_hash = $1
  WHERE id = 1 AND start_height = $2 AND start_parent_hash IS NULL`;

const PRESENT_SQL = "SELECT to_regclass('core_chain.config') IS NOT NULL AS present";

/**
 * In primary-key order (the component's `keyOrderTerm`: ids by their bytes), so refusals list rows the same way
 * everywhere.
 */
const ROWS_SQL = `SELECT entry_id, start, stop, version, data, data_hash FROM core_chain.config
  ORDER BY ${keyOrderTerm("entry_id", "text")}, ${keyOrderTerm("start", "bigint")}`;
/** {@link ROWS_SQL} with each row's `provides`, as a backup's manifest records them. */
const ROWS_PROVIDES_SQL = `SELECT entry_id, start, stop, version, data, data_hash, provides FROM core_chain.config
  ORDER BY ${keyOrderTerm("entry_id", "text")}, ${keyOrderTerm("start", "bigint")}`;

const DELETE_SQL = "DELETE FROM core_chain.config WHERE entry_id = $1 AND start = $2";

/** The columns the configuration hash reads, from every row, with the data read by its hash only. */
const CONFIG_HASH_SQL = "SELECT entry_id, start, stop, version, data_hash, provides FROM core_chain.config";

const RECORD_SQL = `INSERT INTO core_chain.config (entry_id, start, stop, version, data, data_hash, provides)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::text[])
  ON CONFLICT (entry_id, start) DO UPDATE
  SET stop = EXCLUDED.stop, version = EXCLUDED.version, data = EXCLUDED.data, data_hash = EXCLUDED.data_hash,
    provides = EXCLUDED.provides`;

/** A revision above the cursor given this build's `provides`, only where its row's differ (so nothing else is written). */
const PROVIDES_SQL = `UPDATE core_chain.config SET provides = $3::text[]
  WHERE entry_id = $1 AND start = $2 AND provides IS DISTINCT FROM $3::text[]`;

/**
 * The chain's identity, read through `read` (a read handle, a transaction or a write handle); null before the table
 * exists (a database before its first startup) or while it holds no row.
 */
export async function readIdentity(read: Pick<ReadHandle, "query">): Promise<ChainIdentity | null> {
  const [table] = await read.query(IDENTITY_PRESENT_SQL);
  if (table?.present !== true) return null;
  const [row] = await read.query(IDENTITY_SQL);
  if (row === undefined) return null;
  return Object.freeze({
    genesisHash: row.genesis_hash as Uint8Array,
    start: row.start_height as bigint,
    startParentHash: row.start_parent_hash as Uint8Array | null,
  });
}

/** Records the identity's genesis hash and S (`start`) in its one row, replacing those of a row already there. */
export async function recordIdentity(
  w: Pick<BlockWriteHandle, "execute">,
  genesisHash: Uint8Array,
  start: bigint,
): Promise<void> {
  await w.execute(RECORD_IDENTITY_SQL, [genesisHash, start]);
}

/**
 * Records block S's parent hash in the identity's row, if the row's S is `start` and it holds no parent hash yet;
 * resolves with the rows changed (1, or 0).
 */
export async function recordStartParent(
  w: Pick<BlockWriteHandle, "execute">,
  parentHash: Uint8Array,
  start: bigint,
): Promise<number> {
  return w.execute(START_PARENT_SQL, [parentHash, start]);
}

/**
 * The rows of `core_chain.config`, by id (in UTF-8 byte order) and start; none while the table does not exist (a new
 * database, before `core-chain`'s migration). Takes a read handle, a transaction or a write handle.
 */
export async function readHistory(read: Pick<ReadHandle, "query">): Promise<HistoryRow[]> {
  const [{ present }] = (await read.query(PRESENT_SQL)) as [{ present: boolean }];
  if (!present) return [];
  const rows = await read.query(ROWS_SQL);
  return rows.map((row) =>
    Object.freeze({
      id: row.entry_id as string,
      start: row.start as bigint,
      stop: row.stop as bigint | null,
      version: row.version as string,
      data: row.data as PlainObject | null,
      dataHash: row.data_hash === null ? null : new Uint8Array(row.data_hash as Uint8Array),
    }),
  );
}

/** A row of `core_chain.config` with the `table` items its revision provides. */
export interface ProvidingHistoryRow extends HistoryRow {
  readonly provides: readonly string[];
}

/**
 * {@link readHistory}'s rows, each with its `provides`, in the same order; none while the table does not exist. Takes
 * any handle that reads.
 */
export async function readHistoryProvides(read: Pick<ReadHandle, "query">): Promise<ProvidingHistoryRow[]> {
  const [{ present }] = (await read.query(PRESENT_SQL)) as [{ present: boolean }];
  if (!present) return [];
  const rows = await read.query(ROWS_PROVIDES_SQL);
  return rows.map((row) =>
    Object.freeze({
      id: row.entry_id as string,
      start: row.start as bigint,
      stop: row.stop as bigint | null,
      version: row.version as string,
      data: row.data as PlainObject | null,
      dataHash: row.data_hash === null ? null : new Uint8Array(row.data_hash as Uint8Array),
      provides: Object.freeze([...((row.provides as string[] | null) ?? [])]),
    }),
  );
}

/**
 * The rows of `core_chain.config` as the configuration hash reads them, in no order (`configHashOf` orders them); null
 * while the table does not exist. Takes any handle that reads.
 */
export async function readConfigRows(read: Pick<ReadHandle, "query">): Promise<ConfigHashRow[] | null> {
  const [{ present }] = (await read.query(PRESENT_SQL)) as [{ present: boolean }];
  if (!present) return null;
  const rows = await read.query(CONFIG_HASH_SQL);
  return rows.map((row) =>
    Object.freeze({
      id: row.entry_id as string,
      start: row.start as bigint,
      stop: row.stop as bigint | null,
      version: row.version as string,
      dataHash: row.data_hash === null ? null : new Uint8Array(row.data_hash as Uint8Array),
      provides: Object.freeze([...(row.provides as string[])]),
    }),
  );
}

/** Deletes the row of `(id, start)` from `core_chain.config`. */
export async function deleteConfigRow(tx: Pick<Transaction, "execute">, id: string, start: bigint): Promise<void> {
  await tx.execute(DELETE_SQL, [id, start]);
}

/** One row of `core_chain.config`, as {@link writeConfigRow} writes it. */
export interface ConfigRow {
  readonly id: string;
  readonly start: bigint;
  readonly stop: bigint | null;
  readonly version: string;
  /** The data fields' canonical JSON, or null for a scheduled revision. */
  readonly data: string | null;
  readonly dataHash: Uint8Array | null;
  readonly provides: readonly string[];
}

/** Inserts one row of `core_chain.config`, or replaces the row of its `(id, start)`. */
export async function writeConfigRow(tx: Pick<Transaction, "execute">, row: ConfigRow): Promise<void> {
  const { id, start, stop, version, data, dataHash, provides } = row;
  await tx.execute(RECORD_SQL, [id, start, stop, version, data, dataHash, provides]);
}

/** Gives the row of `(id, start)` the `provides` given, only where its own differ (so nothing else is written). */
export async function updateProvides(
  tx: Pick<Transaction, "execute">,
  id: string,
  start: bigint,
  provides: readonly string[],
): Promise<void> {
  await tx.execute(PROVIDES_SQL, [id, start, provides]);
}
