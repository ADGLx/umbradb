import { createHash } from "node:crypto";
import { CORE_CHAIN_MIGRATIONS } from "../../src/backbone/core-chain/sql.js";
import { CORE_LEDGER_STATE_MIGRATIONS } from "../../src/backbone/core-ledger-state/sql.js";
import { type ManifestMigration, manifestLine, readManifestLine } from "../../src/backup/manifest.js";
import { UmbraError } from "../../src/db/errors.js";
import { inMemoryBlock } from "../../src/runner/in-memory-source.js";

/**
 * A database written by an earlier build, as this build's one migration per part meets it.
 *
 * The builds before one migration per part (`v0.10.0-rc.2`, and this branch before it) gave `core-chain` and
 * `core-ledger-state` two migrations each, `001` and `002`, and a database they wrote
 * recorded both. Their checksums are pinned here (SHA-256 of each migration's SQL as those builds declared it). This
 * build declares one migration per part, `001`, whose SQL creates every table of the two, so its checksum is not the
 * recorded `001`'s: startup refuses such a database before any migration runs (`migration-checksum-changed`), and a
 * restore refuses its backup (`backup-build-mismatch`).
 *
 * A test makes such a database by recording the earlier build's rows of a part in `core_chain.migrations` in place of
 * this build's ({@link earlierRowsSql}), and such a backup by rewriting the rows its manifest and dump hold
 * ({@link earlierBackup}).
 */

/** The parts whose two migrations this build folds into one. */
export type FoldedPart = "core-chain" | "core-ledger-state";

/** The checksums an earlier build recorded for each part's `001` and `002`, as lowercase hex. */
export const EARLIER_BUILD: Readonly<Record<FoldedPart, readonly [string, string]>> = Object.freeze({
  "core-chain": [
    "33861745ea470f413c9f6d042c2398e366d3b42be2e5dbf12e2c0147eff43a74",
    "c5474e25be7bdd0bf5a68965a20471039819cbb222750a5099252d130e074fc1",
  ],
  "core-ledger-state": [
    "03d6dfb6e31fc032b6968c47eb2aa56f70c7b4ee18817a21d5b81ea70e313309",
    "89fd6b3df548a5f7ea30b4489804496790d91386e80a18f78b8b12f38328ba47",
  ],
});

/** A recorded migration: its id, its place in the part's list and its checksum (hex). */
export interface RecordedMigration {
  readonly id: string;
  readonly position: number;
  readonly checksum: string;
}

const sha256 = (sql: string): string => createHash("sha256").update(sql, "utf8").digest("hex");

const recorded = (migrations: readonly { readonly id: string; readonly sql: string }[]): readonly RecordedMigration[] =>
  Object.freeze(migrations.map(({ id, sql }, index) => Object.freeze({ id, position: index + 1, checksum: sha256(sql) })));

/** The migrations this build records for each part: what a new database holds. */
export const THIS_BUILD: Readonly<Record<FoldedPart, readonly RecordedMigration[]>> = Object.freeze({
  "core-chain": recorded(CORE_CHAIN_MIGRATIONS),
  "core-ledger-state": recorded(CORE_LEDGER_STATE_MIGRATIONS),
});

/** The migrations an earlier build recorded for `part`. */
export function earlierRows(part: FoldedPart): readonly RecordedMigration[] {
  const [first, second] = EARLIER_BUILD[part];
  return [
    { id: "001", position: 1, checksum: first },
    { id: "002", position: 2, checksum: second },
  ];
}

/** The statements (one each) that record `rows` as `part`'s migrations, in place of the ones recorded. */
export function rowsSql(part: FoldedPart, rows: readonly RecordedMigration[]): string[] {
  const values = rows.map((row) => `('${part}', '${row.id}', decode('${row.checksum}', 'hex'), ${row.position})`);
  return [
    `DELETE FROM core_chain.migrations WHERE module = '${part}'`,
    `INSERT INTO core_chain.migrations (module, migration_id, checksum, position) VALUES ${values.join(", ")}`,
  ];
}

/** The statements that record an earlier build's migrations of `part` in place of this build's. */
export const earlierRowsSql = (part: FoldedPart): string[] => rowsSql(part, earlierRows(part));

/**
 * The statements that make an empty database hold `core_chain.migrations`, as startup's bootstrap creates it, and in it
 * only an earlier build's rows of `parts`: what an earlier build recorded, with none of the tables its migrations made.
 */
export function earlierBootstrapSql(parts: readonly FoldedPart[]): string[] {
  return [
    "CREATE SCHEMA core_chain",
    `CREATE TABLE core_chain.migrations (
  module text NOT NULL,
  migration_id text NOT NULL,
  checksum bytea NOT NULL CHECK (octet_length(checksum) = 32),
  position integer NOT NULL CHECK (position >= 1),
  PRIMARY KEY (module, migration_id),
  UNIQUE (module, position)
)`,
    ...parts.flatMap(earlierRowsSql),
  ];
}

/** `core_chain.migrations` as startup's bootstrap creates it. */
const MIGRATIONS_TABLE_SQL = `CREATE TABLE core_chain.migrations (
  module text NOT NULL,
  migration_id text NOT NULL,
  checksum bytea NOT NULL CHECK (octet_length(checksum) = 32),
  position integer NOT NULL CHECK (position >= 1),
  PRIMARY KEY (module, migration_id),
  UNIQUE (module, position)
)`;

/**
 * `core-chain`'s `001` as the build before one block hash per database declared it: `core_chain.identity` holds
 * `anchor_hash`, the hash of block S, and no parent hash of S. Its SHA-256 is
 * {@link EARLIER_STORAGE}`["core-chain"]`.
 */
export const EARLIER_CORE_CHAIN_SQL = `CREATE TABLE core_chain.config (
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
CREATE TABLE core_chain.identity (
  id smallint PRIMARY KEY CHECK (id = 1),
  genesis_hash bytea NOT NULL CHECK (octet_length(genesis_hash) = 32),
  start_height bigint NOT NULL CHECK (start_height >= 0),
  anchor_hash bytea CHECK (octet_length(anchor_hash) = 32)
);`;

/**
 * The checksums the build before one block hash per database recorded for the `001` of `core-chain` and of
 * `core-block-commit`, as lowercase hex. That build's `core_block_commit.blocks` held `parent_hash`, `spec_version`
 * and `ledger_version`, range-partitioned by height, beside a `hashes (hash) → height` table.
 */
export const EARLIER_STORAGE = Object.freeze({
  "core-chain": "b8656c45d3574634d6622d017d06fc97a0aa9eeea5827ba0c31eb69e26048ef3",
  "core-block-commit": "709223680f3fa5cdc25fd580b8c9eab24cf3cef6cd3891618b54a9e16a85d3da",
});

const bytes = (value: Uint8Array): string => `'\\x${Buffer.from(value).toString("hex")}'`;

/**
 * The statements that make an empty database one the build before one block hash per database wrote, from S =
 * `start` to `start` + 2 over the in-memory chain ({@link inMemoryBlock}): its `core_chain` and `core_block_commit`
 * tables, their rows, and its records of both parts' `001`. Its blocks table is a plain table here: its partitions
 * change nothing a read of it meets.
 */
export function earlierStorageSql(start: bigint): string[] {
  const blocks = [start, start + 1n, start + 2n].map((height) => inMemoryBlock(height));
  const record = (part: keyof typeof EARLIER_STORAGE) => `('${part}', '001', decode('${EARLIER_STORAGE[part]}', 'hex'), 1)`;
  return [
    "CREATE SCHEMA core_chain",
    MIGRATIONS_TABLE_SQL,
    ...EARLIER_CORE_CHAIN_SQL.split(";\n").map((statement) => statement.replace(/;$/, "")),
    "CREATE SCHEMA core_block_commit",
    `CREATE TABLE core_block_commit.blocks (
  height bigint NOT NULL CHECK (height >= 0),
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  parent_hash bytea NOT NULL CHECK (octet_length(parent_hash) = 32),
  spec_version integer NOT NULL CHECK (spec_version >= 0),
  ledger_version text NOT NULL CHECK (ledger_version <> ''),
  block_time timestamptz NOT NULL,
  PRIMARY KEY (height)
)`,
    `CREATE TABLE core_block_commit.hashes (
  hash bytea PRIMARY KEY CHECK (octet_length(hash) = 32),
  height bigint NOT NULL CHECK (height >= 0)
)`,
    `INSERT INTO core_chain.identity (id, genesis_hash, start_height, anchor_hash) VALUES (1, ${bytes(inMemoryBlock(0n).hash)}, ${start}, ${bytes(blocks[0]!.hash)})`,
    `INSERT INTO core_block_commit.blocks (height, hash, parent_hash, spec_version, ledger_version, block_time) VALUES ${blocks
      .map((b) => `(${b.height}, ${bytes(b.hash)}, ${bytes(b.parentHash)}, 2001100, 'v9', timestamptz 'epoch')`)
      .join(", ")}`,
    `INSERT INTO core_block_commit.hashes (hash, height) VALUES ${blocks.map((b) => `(${bytes(b.hash)}, ${b.height})`).join(", ")}`,
    `INSERT INTO core_chain.migrations (module, migration_id, checksum, position) VALUES ${record("core-chain")}, ${record("core-block-commit")}`,
  ];
}

/**
 * What is wrong with `error` as the refusal of an earlier build's records of `part`, none when it is right: startup's
 * `migration-checksum-changed` (or, for a restore, `backup-build-mismatch` whose `details.refusal` is that code)
 * naming the part, its `001` at position 1, the checksum recorded and this build's, both also in its message.
 */
export function earlierRefusalProblems(
  error: unknown,
  part: FoldedPart,
  code: "migration-checksum-changed" | "backup-build-mismatch" = "migration-checksum-changed",
): string[] {
  if (!(error instanceof UmbraError)) return [`the start was not refused with an UmbraError: ${String(error)}`];
  const problems: string[] = [];
  const [applied] = EARLIER_BUILD[part];
  const build = THIS_BUILD[part][0]?.checksum as string;
  const { details } = error;
  if (error.code !== code) problems.push(`refused with ${error.code}, not ${code}`);
  if (code === "backup-build-mismatch" && details.refusal !== "migration-checksum-changed") {
    problems.push(`its refusal is ${String(details.refusal)}, not migration-checksum-changed`);
  }
  const named = { module: details.module, migration: details.migration, position: details.position, applied: details.applied, build: details.build };
  const expected = { module: part, migration: "001", position: 1, applied, build };
  if (JSON.stringify(named) !== JSON.stringify(expected)) {
    problems.push(`it names ${JSON.stringify(named)}, not ${JSON.stringify(expected)}`);
  }
  if (applied === build) problems.push(`this build's 001 of ${part} has the earlier build's checksum`);
  if (!error.message.includes(applied) || !error.message.includes(build)) problems.push("its message does not name both checksums");
  return problems;
}

/** The rows of `core_chain.migrations`, each as `module/id@position:checksum`, in module and position order. */
export const MIGRATION_ROWS_SQL = `SELECT module || '/' || migration_id || '@' || position || ':' || encode(checksum, 'hex') AS row
  FROM core_chain.migrations ORDER BY module COLLATE "C", position`;

/** Every schema and table of a database outside PostgreSQL's own, each as `schema` or `schema.table`, in order. */
export const CATALOG_SQL = `SELECT name FROM (
    SELECT nspname AS name FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
    UNION ALL
    SELECT schemaname || '.' || tablename FROM pg_tables WHERE schemaname NOT LIKE 'pg\\_%' AND schemaname <> 'information_schema'
  ) AS c ORDER BY name COLLATE "C"`;

/**
 * The text of a backup file with `part`'s recorded migrations an earlier build's: in its manifest (its first line) and
 * in the dump's rows of `core_chain.migrations` (`COPY` or `INSERT`). Throws when the backup holds no row of `part`.
 */
export function earlierBackup(text: string, part: FoldedPart): string {
  const end = text.indexOf("\n");
  const manifest = readManifestLine(text.slice(0, end));
  const at = manifest.migrations.findIndex((row) => row.module === part);
  if (at < 0) throw new Error(`the backup's manifest records no migration of ${part}`);
  const earlier: ManifestMigration[] = earlierRows(part).map((row) => ({
    module: part,
    migration: row.id,
    checksum: row.checksum,
    position: row.position,
  }));
  const others = manifest.migrations.filter((row) => row.module !== part);
  const migrations = [...others.slice(0, at), ...earlier, ...others.slice(at)];
  const line = manifestLine({ ...manifest, migrations });
  const dump = text.slice(end + 1).split("\n");
  const copy = dump.findIndex((statement) => statement.startsWith("COPY core_chain.migrations "));
  const done = copy < 0 ? -1 : dump.indexOf("\\.", copy);
  // PostgreSQL's pg_dump writes COPY rows (tab-separated); PGlite's forces --inserts.
  const isRow = (row: string, index: number): boolean =>
    copy < 0
      ? row.startsWith("INSERT INTO core_chain.migrations ") && row.includes(`'${part}'`)
      : index > copy && index < done && row.startsWith(`${part}\t`);
  const rows = dump.flatMap((row, index) => (isRow(row, index) ? [index] : []));
  if (rows.length !== THIS_BUILD[part].length) {
    throw new Error(`the backup's dump holds ${rows.length} rows of ${part}'s migrations, not ${THIS_BUILD[part].length}`);
  }
  const [first] = rows as [number];
  const template = dump[first] as string;
  const own = THIS_BUILD[part][0] as RecordedMigration;
  if (!template.includes(own.checksum)) throw new Error(`the dump's row of ${part}'s 001 does not hold its checksum`);
  const copied = earlierRows(part).map((row) => {
    if (copy < 0) {
      return template
        .replace(own.checksum, row.checksum)
        .replace(`'${own.id}'`, `'${row.id}'`)
        .replace(new RegExp(`, ${own.position}\\);$`), `, ${row.position});`);
    }
    const [, , checksum] = template.split("\t") as [string, string, string, string];
    return [part, row.id, checksum.replace(own.checksum, row.checksum), String(row.position)].join("\t");
  });
  const rewritten = dump.flatMap((row, index) => (index === first ? copied : rows.includes(index) ? [] : [row]));
  return line + rewritten.join("\n");
}
