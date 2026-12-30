/**
 * The SQL of `token-metadata`: its migrations ({@link MIGRATIONS}), the statements by name ({@link STATEMENTS}), and the
 * functions that bind them: its write path, whose tables `./schema.ts` describes, and the reads its start makes of the
 * core's and the `contract-logs` item's tables.
 */

import type { BlockWriteHandle, SchemaWriteHandle } from "../../db/api.js";
import { TOKEN_METADATA_SCHEMA } from "./schema.js";

/** Migration `001`: the two tables and their indexes. Never edited once released; a change is a new migration. */
export const MIGRATION_001 = `CREATE TABLE ${TOKEN_METADATA_SCHEMA}.tokens (
  id bytea NOT NULL CHECK (octet_length(id) = 32),
  kind smallint NOT NULL CHECK (kind IN (1, 2, 3)),
  contract_address bytea NOT NULL CHECK (octet_length(contract_address) = 32),
  domain_sep bytea NOT NULL CHECK (octet_length(domain_sep) = 32),
  symbol bytea CHECK (symbol IS NULL OR octet_length(symbol) <= 255),
  PRIMARY KEY (id, kind)
);
CREATE UNIQUE INDEX tokens_contract_idx ON ${TOKEN_METADATA_SCHEMA}.tokens (contract_address, domain_sep, kind);
CREATE INDEX tokens_symbol_idx ON ${TOKEN_METADATA_SCHEMA}.tokens (contract_address, symbol, domain_sep, kind) WHERE symbol IS NOT NULL;
CREATE TABLE ${TOKEN_METADATA_SCHEMA}.fields (
  token_id bytea NOT NULL,
  kind smallint NOT NULL,
  key bytea NOT NULL CHECK (octet_length(key) BETWEEN 1 AND 255),
  val_type smallint NOT NULL CHECK (val_type BETWEEN 0 AND 4),
  value bytea NOT NULL CHECK (octet_length(value) <= 255),
  uint_value numeric(80, 0) CHECK (uint_value IS NULL OR uint_value >= 0),
  usable boolean,
  set_height bigint NOT NULL CHECK (set_height >= 0),
  set_tx integer NOT NULL CHECK (set_tx >= 0),
  set_event integer NOT NULL CHECK (set_event >= 0),
  set_record integer NOT NULL CHECK (set_record >= 0),
  CHECK ((val_type = 2) = (uint_value IS NOT NULL)),
  PRIMARY KEY (token_id, kind, key),
  FOREIGN KEY (token_id, kind) REFERENCES ${TOKEN_METADATA_SCHEMA}.tokens (id, kind) ON DELETE CASCADE
);`;

/**
 * Migration `002`: where each token was last updated (`./schema.ts`), filled for the tokens already stored from their
 * fields, so an upgraded database holds what a new one does; and the index that lists tokens by it. An event describes
 * one token, so no two tokens share a position.
 */
export const MIGRATION_002 = `ALTER TABLE ${TOKEN_METADATA_SCHEMA}.tokens
  ADD COLUMN updated_height bigint CHECK (updated_height >= 0),
  ADD COLUMN updated_tx integer CHECK (updated_tx >= 0),
  ADD COLUMN updated_event integer CHECK (updated_event >= 0);
UPDATE ${TOKEN_METADATA_SCHEMA}.tokens t SET (updated_height, updated_tx, updated_event) =
  (SELECT f.set_height, f.set_tx, f.set_event FROM ${TOKEN_METADATA_SCHEMA}.fields f WHERE f.token_id = t.id AND f.kind = t.kind
   ORDER BY f.set_height DESC, f.set_tx DESC, f.set_event DESC LIMIT 1);
ALTER TABLE ${TOKEN_METADATA_SCHEMA}.tokens
  ALTER COLUMN updated_height SET NOT NULL,
  ALTER COLUMN updated_tx SET NOT NULL,
  ALTER COLUMN updated_event SET NOT NULL;
CREATE UNIQUE INDEX tokens_updated_idx ON ${TOKEN_METADATA_SCHEMA}.tokens (updated_height, updated_tx, updated_event);`;

/** The module's migrations, in order. */
export const MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  Object.freeze({ id: "001", sql: MIGRATION_001 }),
  Object.freeze({ id: "002", sql: MIGRATION_002 }),
]);

/** A token: its id (the hash of domain separator and contract), kind, contract and domain separator. */
export interface TokenRef {
  readonly id: Uint8Array;
  readonly kind: number;
  readonly contract: Uint8Array;
  readonly domainSep: Uint8Array;
}

/** A position on the chain: height, transaction, event within the transaction. */
export interface Position {
  readonly height: bigint;
  readonly tx: number;
  readonly event: number;
}

/** One `fields` row's value and where it was set. */
export interface FieldRow {
  readonly key: Uint8Array;
  readonly valType: number;
  readonly value: Uint8Array;
  readonly uint: bigint | null;
  readonly usable: boolean | null;
  readonly record: number;
}

type Write = Pick<BlockWriteHandle, "execute" | "query">;

/**
 * Every statement the indexer sends, by name: the catalog `test/features/token-metadata/sql-plans.test.ts` plans on
 * both backends (no scan of a `token_metadata` table, every index used). The functions below only bind and map.
 */
export const STATEMENTS = Object.freeze({
  /** A token's row, if it has none: last updated where its first field is set. */
  insertToken: `INSERT INTO ${TOKEN_METADATA_SCHEMA}.tokens (id, kind, contract_address, domain_sep, updated_height, updated_tx, updated_event)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id, kind) DO NOTHING`,
  /** Where a token was last updated, from its fields; nothing is written when that is what its row holds. */
  setTokenUpdated: `UPDATE ${TOKEN_METADATA_SCHEMA}.tokens t SET updated_height = f.set_height, updated_tx = f.set_tx, updated_event = f.set_event
     FROM (SELECT set_height, set_tx, set_event FROM ${TOKEN_METADATA_SCHEMA}.fields WHERE token_id = $1 AND kind = $2
       ORDER BY set_height DESC, set_tx DESC, set_event DESC LIMIT 1) f
     WHERE t.id = $1 AND t.kind = $2
       AND (t.updated_height, t.updated_tx, t.updated_event) IS DISTINCT FROM (f.set_height, f.set_tx, f.set_event)`,
  /** A token's current usable symbol, or null. */
  setTokenSymbol: `UPDATE ${TOKEN_METADATA_SCHEMA}.tokens SET symbol = $3 WHERE id = $1 AND kind = $2`,
  /** Deletes a token (its fields are gone already). */
  deleteToken: `DELETE FROM ${TOKEN_METADATA_SCHEMA}.tokens WHERE id = $1 AND kind = $2`,
  /** Whether a token has a field. */
  tokenHasFields: `SELECT 1 AS one FROM ${TOKEN_METADATA_SCHEMA}.fields WHERE token_id = $1 AND kind = $2 LIMIT 1`,
  /** Sets one field's current value, inserting or replacing its row. */
  setField: `INSERT INTO ${TOKEN_METADATA_SCHEMA}.fields (token_id, kind, key, val_type, value, uint_value, usable, set_height, set_tx,
      set_event, set_record) VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $8, $9, $10, $11)
     ON CONFLICT (token_id, kind, key) DO UPDATE SET val_type = EXCLUDED.val_type, value = EXCLUDED.value,
      uint_value = EXCLUDED.uint_value, usable = EXCLUDED.usable, set_height = EXCLUDED.set_height,
      set_tx = EXCLUDED.set_tx, set_event = EXCLUDED.set_event, set_record = EXCLUDED.set_record`,
  /** Deletes one field. */
  deleteField: `DELETE FROM ${TOKEN_METADATA_SCHEMA}.fields WHERE token_id = $1 AND kind = $2 AND key = $3`,
  /** S, the database's first height (the core's one-row table). */
  databaseStart: "SELECT start_height FROM core_chain.identity WHERE id = 1",
  /** The revisions of every entry that provides the item `$1`, in start order (the core's configuration history). */
  providerRevisions: 'SELECT start, stop FROM core_chain.config WHERE $1 = ANY(provides) ORDER BY start',
  /**
   * A page of the stored `Misc` logs below height `$1` whose data holds the bytes `$2`, in chain order: the first `$6`
   * after the log (`$3`, `$4`, `$5`). It reads the stored logs below `$1` once over its pages; a start runs it once.
   */
  earlierNamedLogs: `SELECT height, tx_index, log_index, data FROM contract_logs.logs
     WHERE (height, tx_index, log_index) > ($3::bigint, $4::int, $5::int) AND height < $1 AND event_type = 'Misc'
       AND position($2::bytea in data) > 0
     ORDER BY height, tx_index, log_index LIMIT $6`,
  /** The first stored unresolved log site below height `$1`. */
  earlierUnresolvedSite: "SELECT height FROM contract_logs.unresolved WHERE height < $1 ORDER BY height LIMIT 1",
});

const tokenParams = (t: TokenRef): unknown[] => [t.id, t.kind];

/** Creates the token's row, last updated `at`, unless it has one. */
export async function insertToken(w: Write, t: TokenRef, at: Position): Promise<void> {
  await w.execute(STATEMENTS.insertToken, [t.id, t.kind, t.contract, t.domainSep, at.height, at.tx, at.event]);
}

/** Sets where the token was last updated: its newest field's position. Nothing for a token without a field. */
export async function setTokenUpdated(w: Write, t: TokenRef): Promise<void> {
  await w.execute(STATEMENTS.setTokenUpdated, tokenParams(t));
}

/** Sets the token's current usable symbol (whole), or null. */
export async function setTokenSymbol(w: Write, t: TokenRef, symbol: Uint8Array | null): Promise<void> {
  await w.execute(STATEMENTS.setTokenSymbol, [...tokenParams(t), symbol]);
}

/** Deletes the token's row. */
export async function deleteToken(w: Write, t: TokenRef): Promise<void> {
  await w.execute(STATEMENTS.deleteToken, tokenParams(t));
}

/** Whether the token has a field. */
export async function tokenHasFields(w: Write, t: TokenRef): Promise<boolean> {
  return (await w.query(STATEMENTS.tokenHasFields, tokenParams(t))).length > 0;
}

/** Sets one field's current value (inserting or replacing its row). */
export async function setField(w: Write, t: TokenRef, at: Position, field: FieldRow): Promise<void> {
  await w.execute(STATEMENTS.setField, [
    ...tokenParams(t),
    field.key,
    field.valType,
    field.value,
    field.uint === null ? null : field.uint.toString(),
    field.usable,
    at.height,
    at.tx,
    at.event,
    field.record,
  ]);
}

/** Deletes one field; resolves with whether it was there. */
export async function deleteField(w: Write, t: TokenRef, key: Uint8Array): Promise<boolean> {
  return (await w.execute(STATEMENTS.deleteField, [...tokenParams(t), key])) > 0;
}

/** S, the database's first height, from `core_chain.identity`; null before it is recorded. */
export async function databaseStart(read: Pick<SchemaWriteHandle, "query">): Promise<bigint | null> {
  const [row] = await read.query(STATEMENTS.databaseStart);
  return row === undefined ? null : (row.start_height as bigint);
}

/** The revisions of every entry that provides `item`, in start order. */
export async function providerRevisions(read: Pick<SchemaWriteHandle, "query">, item: string): Promise<{ start: bigint; stop: bigint | null }[]> {
  return (await read.query(STATEMENTS.providerRevisions, [item])).map((r) => ({ start: r.start as bigint, stop: (r.stop as bigint | null) ?? null }));
}

/** One stored log, as a later start reads it. */
export interface StoredLog {
  readonly height: bigint;
  readonly transaction: number;
  readonly index: number;
  readonly data: Uint8Array;
}

/** How many stored logs one read of {@link earlierNamedLogs} takes. */
export const EARLIER_LOGS_PAGE = 500;

/** The stored `Misc` logs below `height` whose data holds `bytes`, in chain order, read a page at a time. */
export async function* earlierNamedLogs(read: Pick<SchemaWriteHandle, "query">, height: bigint, bytes: Uint8Array, page = EARLIER_LOGS_PAGE): AsyncGenerator<StoredLog> {
  let after: readonly [bigint, number, number] = [-1n, 0, 0];
  for (;;) {
    const rows = await read.query(STATEMENTS.earlierNamedLogs, [height, bytes, ...after, page]);
    for (const r of rows) yield { height: BigInt(r.height as bigint | string), transaction: Number(r.tx_index), index: Number(r.log_index), data: r.data as Uint8Array };
    const last = rows.at(-1);
    if (last === undefined || rows.length < page) return;
    after = [BigInt(last.height as bigint | string), Number(last.tx_index), Number(last.log_index)];
  }
}

/** The height of the first stored unresolved log site below `height`, or null. */
export async function earlierUnresolvedSite(read: Pick<SchemaWriteHandle, "query">, height: bigint): Promise<bigint | null> {
  const [row] = await read.query(STATEMENTS.earlierUnresolvedSite, [height]);
  return row === undefined ? null : (row.height as bigint);
}
