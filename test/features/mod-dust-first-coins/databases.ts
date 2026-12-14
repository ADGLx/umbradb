import { PGlite } from "@electric-sql/pglite";

import type { ReadSource, RowRead } from "../../../src/private-sync/tables/module/index.js";
import { type PostgresTestServer, startPostgresServer } from "../../db/postgres-server.js";
import type { FirstCoinChain } from "./chain.js";

/**
 * The two backends for the first-coins tests, holding a chain's rows in the core's own tables (`core-ledger-state`'s
 * and `core-dust-generations`' migrations): PGlite in memory, and PostgreSQL 18 on a Testcontainers server (a free
 * port, removed at the end). The submodule reads them through its own SQL, by reads as the core's `db` item gives
 * them, each at the height of the last block written (the tree reads refuse a height above it).
 */

export interface RowsDatabase {
  readonly reads: ReadSource;
  /** One read, for a builder's call. */
  readonly read: RowRead;
  /** Adds the chain's rows from height `from` on (all by default). */
  write(chain: FirstCoinChain, from?: number): Promise<void>;
  close(): Promise<void>;
}

export interface RowsBackend {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** An empty database with the core's tables. */
  database(chain: FirstCoinChain): Promise<RowsDatabase>;
}

function insertsFrom(chain: FirstCoinChain, from: number): readonly (readonly [string, unknown[]])[] {
  return chain.storedRows(from).inserts;
}

const pglite: RowsBackend = {
  name: "PGlite",
  start: async () => undefined,
  stop: async () => undefined,
  async database(chain) {
    const pg = new PGlite();
    await pg.exec(chain.storedRows(chain.head + 1).schema);
    let height: bigint | null = null;
    const read: RowRead = Object.freeze({
      get height() {
        return height;
      },
      query: async (sql: string, params?: unknown[]) => (await pg.query<Record<string, unknown>>(sql, params ?? [])).rows,
    });
    return {
      read,
      reads: { read: (body) => body(read) },
      async write(c, from = 0) {
        await pg.transaction(async (tx) => {
          for (const [sql, params] of insertsFrom(c, from)) await tx.query(sql, params.map((v) => (typeof v === "bigint" ? v.toString() : v)));
        });
        height = BigInt(c.head);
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
      await db.exec(chain.storedRows(chain.head + 1).schema);
      const param = (value: unknown): unknown => (value instanceof Uint8Array ? Buffer.from(value) : typeof value === "bigint" ? value.toString() : value);
      let height: bigint | null = null;
      const read: RowRead = Object.freeze({
        get height() {
          return height;
        },
        query: async (sql: string, params?: unknown[]) => [...(await db.admin.unsafe(sql, (params ?? []).map(param) as never[]))] as Record<string, unknown>[],
      });
      return {
        read,
        reads: { read: (body) => body(read) },
        async write(c, from = 0) {
          await db.admin.begin(async (tx) => {
            for (const [sql, params] of insertsFrom(c, from)) await tx.unsafe(sql, params.map(param) as never[]);
          });
          height = BigInt(c.head);
        },
        close: async () => undefined,
      };
    },
  };
}

export const ROWS_BACKENDS: readonly RowsBackend[] = [pglite, postgresBackend()];
