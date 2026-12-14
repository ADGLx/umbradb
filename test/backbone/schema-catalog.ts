import type { ProcessDatabase } from "../runner/process-backends.js";

/**
 * The shape of the core schemas as PostgreSQL's catalog holds it, for the schema test (`./schema.test.ts`): each table
 * as `schema.table`, with its kind, its columns (`name type`, `NOT NULL` where set), its constraints (primary key,
 * unique, checks and foreign keys as `pg_get_constraintdef` gives them, sorted) and its other indexes (as
 * `pg_get_indexdef` gives them, sorted). Not-null constraints are in the columns only.
 */

/** A table's shape. */
export interface TableShape {
  /** `r`, a plain table; `p`, a partitioned one. */
  readonly kind: string;
  /** Whether it is a partition of another table. */
  readonly partition: boolean;
  readonly columns: readonly string[];
  readonly constraints: readonly string[];
  readonly indexes: readonly string[];
}

/** The core schemas: `core_*`, and `contract_logs` of the log providers. */
const SCHEMAS_SQL = `SELECT nspname AS name FROM pg_catalog.pg_namespace
  WHERE nspname LIKE 'core\\_%' OR nspname = 'contract_logs' ORDER BY nspname COLLATE "C"`;

/** `text` as an SQL string literal. */
const literal = (text: string): string => `'${text.replace(/'/g, "''")}'`;

const tablesSql = (schema: string): string => `SELECT c.oid::bigint::text AS oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
    c.relispartition AS partition
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ${literal(schema)} AND c.relkind IN ('r', 'p') ORDER BY c.relname COLLATE "C"`;

const columnsSql = (oid: string): string => `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null
  FROM pg_catalog.pg_attribute a WHERE a.attrelid = ${oid}::oid AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY a.attnum`;

const constraintsSql = (oid: string): string => `SELECT pg_catalog.pg_get_constraintdef(k.oid) AS def FROM pg_catalog.pg_constraint k
  WHERE k.conrelid = ${oid}::oid AND k.contype IN ('p', 'u', 'c', 'f', 'x')`;

const indexesSql = (oid: string): string => `SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS def FROM pg_catalog.pg_index i
  WHERE i.indrelid = ${oid}::oid
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid)`;

const sorted = (values: readonly string[]): string[] => [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The shape of every table of the core schemas of `db`, by `schema.table`, read from outside the process. */
export async function coreTables(db: ProcessDatabase): Promise<Map<string, TableShape>> {
  const tables = new Map<string, TableShape>();
  for (const { name: schema } of await db.query(SCHEMAS_SQL)) {
    for (const table of await db.query(tablesSql(schema as string))) {
      const oid = String(table.oid);
      if (!/^[0-9]+$/.test(oid)) throw new Error(`the catalog gave the oid ${oid}`);
      const columns = (await db.query(columnsSql(oid))).map(
        (column) => `${column.name as string} ${column.type as string}${column.not_null === true ? " NOT NULL" : ""}`,
      );
      const constraints = sorted((await db.query(constraintsSql(oid))).map((row) => row.def as string));
      const indexes = sorted((await db.query(indexesSql(oid))).map((row) => row.def as string));
      tables.set(`${schema as string}.${table.name as string}`, {
        kind: table.kind as string,
        partition: table.partition === true,
        columns,
        constraints,
        indexes,
      });
    }
  }
  return tables;
}
