/**
 * What a backup's manifest records of its database. It is read through one read handle, the snapshot the dump is
 * taken in.
 *
 * The facts:
 * - the committed height and its block's hash, from `core-block-commit`'s cursor;
 * - the chain's identity (`core_chain.identity`);
 * - every `core_chain.config` and `core_chain.migrations` row;
 * - the ledger state root stored for that height, when `core_ledger_state.states` exists;
 * - the server's version.
 */

import { readCursor } from "../backbone/core-block-commit/sql.js";
import { readHistoryProvides, readIdentity } from "../backbone/core-chain/sql.js";
import { storedStateRoot } from "../backbone/core-ledger-state/sql.js";
import type { ReadHandle } from "../db/api.js";
import { UmbraError } from "../db/errors.js";
import { readAppliedRows } from "../db/migrate.js";
import { serverVersion } from "../db/sql.js";
import type { Manifest, ManifestHistoryRow, ManifestMigration } from "./manifest.js";

/** `0x`-prefixed lowercase hex of `bytes`. */
export function hex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`;
}

/** What {@link readBackupFacts} reads: the manifest's fields of the database. */
export interface BackupFacts {
  readonly manifest: Omit<Manifest, "format" | "umbradb" | "tool">;
}

/**
 * Reads the manifest's fields of the database `read` sees (see the module comment). Rejects with
 * `no-committed-height` when nothing is committed yet: a backup holds one committed height.
 */
export async function readBackupFacts(read: Pick<ReadHandle, "query">): Promise<BackupFacts> {
  const cursor = await readCursor(read);
  const identity = await readIdentity(read);
  if (cursor === null || identity === null) {
    throw new UmbraError(
      "no-committed-height",
      "the database has no committed height yet, and a backup holds one: back it up once its first block (S) has " +
        "committed",
    );
  }
  const history: ManifestHistoryRow[] = (await readHistoryProvides(read)).map((row) =>
    Object.freeze({
      id: row.id,
      start: String(row.start),
      stop: row.stop === null ? null : String(row.stop),
      version: row.version,
      data: row.data,
      dataHash: row.dataHash === null ? null : hex(row.dataHash),
      provides: row.provides,
    }),
  );
  const migrations: ManifestMigration[] = (await readAppliedRows(read)).map((row) =>
    Object.freeze({
      module: row.module,
      migration: row.migration_id,
      checksum: row.checksum,
      position: Number(row.position),
    }),
  );
  const root = await storedStateRoot(read, cursor.height);
  const stateRoot = root === null ? null : hex(root);
  const server = await serverVersion(read);
  return Object.freeze({
    manifest: Object.freeze({
      genesisHash: hex(identity.genesisHash),
      start: String(identity.start),
      height: String(cursor.height),
      blockHash: hex(cursor.hash),
      stateRoot,
      history: Object.freeze(history),
      migrations: Object.freeze(migrations),
      postgres: String(server),
    }),
  });
}
