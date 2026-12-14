import { PGlite } from "@electric-sql/pglite";

import type { ReadSource, RowRead } from "../../../../../src/private-sync/tables/module/index.js";
import { type PostgresTestServer, startPostgresServer } from "../../../../db/postgres-server.js";

/**
 * The two backends for a path submodule's tests, holding a chain's rows in the core's own tables (made by their
 * migrations): PGlite in memory, and PostgreSQL 18 on a Testcontainers server (a free port, removed at the end). The
 * submodule reads them through its own SQL, by reads as the core's `db` item gives them, each at the highest height
 * written (the tree reads refuse a height above it).
 */

/** A chain whose rows a database holds: the statements that make the tables, and those that write each height's rows. */
export interface StoredChain {
  /** `schema` makes the tables; each insert's first parameter is its row's height. */
  storedRows(): { readonly schema: string; readonly inserts: readonly (readonly [string, unknown[]])[] };
}

export interface RowsDatabase {
  readonly reads: ReadSource;
  /** Adds the chain's rows from height `from` on (all by default). */
  write(chain: StoredChain, from?: number): Promise<void>;
  /** Runs one statement with its parameters. */
  run(sql: string, params?: unknown[]): Promise<void>;
  close(): Promise<void>;
}

export interface RowsBackend {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** An empty database with the chain's tables. */
  database(chain: StoredChain): Promise<RowsDatabase>;
}

/** The inserts of heights `from` on. */
function insertsFrom(chain: StoredChain, from: number): readonly (readonly [string, unknown[]])[] {
  const { inserts } = chain.storedRows();
  return inserts.filter(([, params]) => (params[0] as number) >= from);
}

/** The highest height of `inserts`, or `current` when it is higher or none is written. */
function highest(inserts: readonly (readonly [string, unknown[]])[], current: bigint | null): bigint | null {
  let height = current;
  for (const [, params] of inserts) {
    const h = BigInt(params[0] as number | bigint);
    if (height === null || h > height) height = h;
  }
  return height;
}

const pglite: RowsBackend = {
  name: "PGlite",
  start: async () => undefined,
  stop: async () => undefined,
  async database(chain) {
    const pg = new PGlite();
    await pg.exec(chain.storedRows().schema);
    let height: bigint | null = null;
    const read: RowRead = Object.freeze({
      get height() {
        return height;
      },
      query: async (sql: string, params?: unknown[]) => (await pg.query<Record<string, unknown>>(sql, params ?? [])).rows,
    });
    return {
      reads: { read: (body) => body(read) },
      async write(c, from = 0) {
        const inserts = insertsFrom(c, from);
        await pg.transaction(async (tx) => {
          for (const [sql, params] of inserts) await tx.query(sql, params);
        });
        height = highest(inserts, height);
      },
      async run(sql, params = []) {
        await pg.query(sql, params);
      },
      close: () => pg.close(),
    };
  },
};

function postgresBackend(): RowsBackend {
  let server: PostgresTestServer | undefined;
  return {
    name: "PostgreSQL 18",
    async start() {
      server = await startPostgresServer();
    },
    async stop() {
      await server?.stop();
      server = undefined;
    },
    async database(chain) {
      if (server === undefined) throw new Error("the PostgreSQL backend is not started");
      const db = await server.createDatabase();
      await db.exec(chain.storedRows().schema);
      const param = (value: unknown): unknown => (value instanceof Uint8Array ? Buffer.from(value) : value);
      let height: bigint | null = null;
      const read: RowRead = Object.freeze({
        get height() {
          return height;
        },
        query: async (sql: string, params?: unknown[]) => [...(await db.admin.unsafe(sql, (params ?? []).map(param) as never[]))] as Record<string, unknown>[],
      });
      return {
        reads: { read: (body) => body(read) },
        async write(c, from = 0) {
          const inserts = insertsFrom(c, from);
          await db.admin.begin(async (tx) => {
            for (const [sql, params] of inserts) await tx.unsafe(sql, params.map(param) as never[]);
          });
          height = highest(inserts, height);
        },
        async run(sql, params = []) {
          await db.admin.unsafe(sql, params.map(param) as never[]);
        },
        close: async () => undefined,
      };
    },
  };
}

export const ROWS_BACKENDS: readonly RowsBackend[] = [pglite, postgresBackend()];
