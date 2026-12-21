/**
 * The table that keeps the hub's sessions over a restart (`persistSessions`). Its rows hold credentials in clear.
 *
 * Requests write it under their frontend module's role, so through functions of this module's. Two requests may commit
 * in either order: only opening inserts, so a late save never brings a closed session back, and a save gives way to a
 * later version.
 */

import type { BlockWriteHandle, ReadHandle, RequestWrites } from "../../db/api.js";
import type { Migration } from "../../modules/declaration.js";

export const SESSIONS_SCHEMA = "confidential_holdings";
export const SESSIONS_TABLE = "sessions";

const SESSIONS = `${SESSIONS_SCHEMA}.${SESSIONS_TABLE}`;

/** A session as it is stored. */
export interface SavedSession {
  /** The SHA-256 of its token, in hex. */
  readonly key: string;
  /** Goes up at every change. */
  readonly version: bigint;
  /** Its JSON, credentials included. */
  readonly session: string;
}

const definer = (signature: string, body: string): string => `CREATE FUNCTION ${SESSIONS_SCHEMA}.${signature} RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ${SESSIONS_SCHEMA}, pg_temp
  AS $$ ${body} $$;`;

export const SESSIONS_MIGRATIONS: Migration[] = [
  {
    id: "001",
    sql: `CREATE TABLE ${SESSIONS} (
  token_sha256 bytea PRIMARY KEY,
  version bigint NOT NULL,
  session json NOT NULL
);
${definer("open_session(bytea, bigint, json)", `INSERT INTO ${SESSIONS} (token_sha256, version, session) VALUES ($1, $2, $3)`)}
${definer("save_session(bytea, bigint, json)", `UPDATE ${SESSIONS} SET version = $2, session = $3 WHERE token_sha256 = $1 AND version < $2`)}
${definer("close_session(bytea)", `DELETE FROM ${SESSIONS} WHERE token_sha256 = $1`)}`,
  },
];

const bytesOf = (key: string): Uint8Array => new Uint8Array(Buffer.from(key, "hex"));

export async function loadSessions(read: ReadHandle): Promise<SavedSession[]> {
  const rows = await read.query(`SELECT token_sha256, version, session::text AS session FROM ${SESSIONS}`);
  return rows.map((row) => ({
    key: Buffer.from(row.token_sha256 as Uint8Array).toString("hex"),
    version: row.version as bigint,
    session: row.session as string,
  }));
}

export async function deleteSessions(write: BlockWriteHandle): Promise<void> {
  await write.execute(`DELETE FROM ${SESSIONS}`);
}

export async function isStored(read: ReadHandle, key: string): Promise<boolean> {
  return (await read.query(`SELECT 1 AS stored FROM ${SESSIONS} WHERE token_sha256 = $1`, [bytesOf(key)])).length > 0;
}

export function openStored({ queueWrite }: RequestWrites, { key, version, session }: SavedSession): void {
  queueWrite(`SELECT ${SESSIONS_SCHEMA}.open_session($1, $2, $3)`, [bytesOf(key), version, session]);
}

export function saveStored({ queueWrite }: RequestWrites, { key, version, session }: SavedSession): void {
  queueWrite(`SELECT ${SESSIONS_SCHEMA}.save_session($1, $2, $3)`, [bytesOf(key), version, session]);
}

export function closeStored({ queueWrite }: RequestWrites, key: string): void {
  queueWrite(`SELECT ${SESSIONS_SCHEMA}.close_session($1)`, [bytesOf(key)]);
}
