import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkParent,
  commitBlock,
  CORE_BLOCK_COMMIT,
  coreBlockCommit,
  MAX_BLOCK_TIME_MS,
  writeBlockRow,
} from "../../src/backbone/core-block-commit/core-block-commit.js";
import {
  BLOCKS_HASH_KEY,
  BLOCKS_TABLE,
  CORE_BLOCK_COMMIT_MIGRATIONS,
  CURSOR_TABLE,
  cursorHeight,
  openedCursorHeight,
  readCursor,
  RUNTIMES_TABLE,
} from "../../src/backbone/core-block-commit/sql.js";
import { UMBRADB_VERSION } from "../../src/config/build.js";
import type { BlockWriteHandle, Database } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import { startDatabase } from "../../src/db/migrate.js";
import { type Statement, statementText } from "../../src/db/repeated-statements.js";
import type { SchemaPlan } from "../../src/db/roles.js";
import { openBlockWrites } from "../../src/db/write-handles.js";
import { migrationPart, schemaPlan } from "../../src/modules/adapters.js";
import type { BlockContext, ProcessContext } from "../../src/modules/declaration.js";
import { validateDeclarations } from "../../src/modules/validation.js";
import type { BlockRef } from "../../src/runner/block-source.js";
import { inMemoryBlock } from "../../src/runner/in-memory-source.js";
import { BACKENDS, type TestBackend } from "../db/backends.js";
import { STAND_IN_LEDGER, STAND_IN_SPEC_VERSION, standInHeader, standInItems } from "./block-fetch-stand-in.js";
import { CORE_CHAIN_STAND_IN } from "./core-chain-stand-in.js";

/**
 * `core-block-commit`. It has:
 * - the `blocks` table: height, hash and block time; its last row is the cursor; the unique index on its hash makes a
 *   repeated hash fail the block with `duplicate-block-hash`;
 * - the `runtimes` table: the spec and ledger versions, a row at S and wherever either changes;
 * - the parent check, after the block's row, which fails with `parent-mismatch` a block whose parent is not the block
 *   stored at h − 1, or a block other than S with no block stored at h − 1 (its stored hash null), or block S whose
 *   parent is not the one `core_chain.identity` holds. S comes from the part's process context, as the runner gives
 *   it (`contextAt`).
 *
 * The block time is the node's milliseconds, converted to `timestamptz` exactly (by PostgreSQL's integer interval
 * input, never through a floating-point value) and read back as RFC 3339 text.
 *
 * The blocks here are written as the finalized loop writes them: `core-block-commit`'s `on-db-write` through its block
 * write handle (`openBlockWrites`), one block transaction per block, with the block items the stand-in `core-block-fetch`
 * puts (`./block-fetch-stand-in.ts`). The same checks through the real process are in `chain-process.ts`.
 */

/**
 * The part's process context in a process whose start height is `start`. The runner gives every backbone part the
 * `core` entry's revisions, in start order (`processRevisions`), so the first one starts at S: the parent check reads
 * S there.
 */
function contextAt(start: bigint): ProcessContext {
  const core = Object.freeze({ start, stop: null, version: UMBRADB_VERSION, settings: Object.freeze({}) });
  return Object.freeze({ items: new Map(), revisions: Object.freeze([core]), publish: () => undefined, provided: () => false });
}

/**
 * The block context of `block`, with the stand-in's items unless `items` are given; `continues` false (a run's first
 * height) unless given.
 */
function contextOf(block: BlockRef, items: ReadonlyMap<string, unknown> = standInItems(block.height), continues = false): BlockContext {
  return Object.freeze({ ...block, items, settings: Object.freeze({}), active: () => true, refetch: !continues });
}

/** A block at `height` whose hash and parent are the given ones (the default chain's otherwise). */
function blockAt(height: bigint, rest: { hash?: Uint8Array; parentHash?: Uint8Array } = {}): BlockRef {
  return { ...inMemoryBlock(height), ...rest };
}

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** `on-db-write` callbacks for the block: the part's, or a negative control's. */
type Commit = (w: BlockWriteHandle, b: BlockContext) => Promise<unknown>;

/** A database with `core-block-commit` started (its migration, as the runner runs it), and blocks written through it. */
interface Committed {
  readonly db: Database;
  readonly plan: SchemaPlan;
  /**
   * One block transaction writing `b` through `commit` (the part's own `on-db-write` unless given), after the stand-in
   * `core-chain`'s, which records block S's row of the identity, unless `chain` is false.
   */
  block(b: BlockContext, commit?: Commit, chain?: boolean): Promise<void>;
  /** Rows of `sql` through a read. */
  rows(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  /** Runs `sql` outside the API, as another writer of the database would. */
  exec(sql: string): Promise<void>;
}

/** The part's own `on-db-write`, in a process whose S is `start`. */
const partWrite =
  (start: bigint): Commit =>
  (w, b) => {
    const write = CORE_BLOCK_COMMIT.points["on-db-write"];
    if (write === undefined) throw new Error("core-block-commit registers no on-db-write");
    return write.call(CORE_BLOCK_COMMIT.points, contextAt(start), b, w);
  };

/** The stand-in `core-chain`'s own `on-db-write`, in a process whose S is `start`: block S's row of the identity. */
const chainWrite =
  (start: bigint): Commit =>
  (w, b) => {
    const write = CORE_CHAIN_STAND_IN.points["on-db-write"];
    if (write === undefined) throw new Error("the core-chain stand-in registers no on-db-write");
    return write.call(CORE_CHAIN_STAND_IN.points, contextAt(start), b, w);
  };

/** The two parts' schema plan and migration parts, for a process whose S is `start`. */
function partsAt(start: bigint) {
  const plan = schemaPlan([CORE_CHAIN_STAND_IN, CORE_BLOCK_COMMIT]);
  const parts = [migrationPart(CORE_CHAIN_STAND_IN, contextAt(start)), migrationPart(CORE_BLOCK_COMMIT, contextAt(start))];
  return { plan, parts };
}

/**
 * A database started for a process whose S is `start` (1 unless given), the default chain's first height, with the
 * stand-in `core-chain` (`./core-chain-stand-in.ts`) before the part, as the backbone orders them: block S's
 * transaction records the identity's row, with block S's parent hash.
 */
async function committed(backend: TestBackend, start = 1n): Promise<Committed> {
  const { db, exec } = await backend.database("SELECT 1", cursorHeight);
  const { plan, parts } = partsAt(start);
  await startDatabase(db, { plan, parts, committedVersions: new Map(), handles: { height: null } });
  return {
    db,
    plan,
    exec,
    async block(b, commit = partWrite(start), chain = true) {
      const previous = await db.read((read) => cursorHeight(read));
      await db.transaction(async (tx) => {
        const writes = openBlockWrites(tx, plan, { height: previous });
        if (chain) await writes.write("core-chain", (w) => chainWrite(start)(w, b));
        await writes.write("core-block-commit", (w) => commit(w, b));
      });
    },
    rows: (sql, params) => db.read((read) => read.query(sql, params)),
  };
}

/** What a block failed with: its error (the test fails if it committed). */
async function failureOf(run: Promise<void>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("expected the block to fail");
}

/** The code of an error, or its message for one without a code. */
const codeOf = (error: unknown): string =>
  error instanceof UmbraError ? error.code : error instanceof Error ? `${error.name}: ${error.message}` : String(error);

describe("core-block-commit's declaration", () => {
  it("is a valid backbone part with defineModule's entry builder, starting mid-chain, at UmbraDB's version", () => {
    const set = validateDeclarations({ backbone: [CORE_BLOCK_COMMIT], core: [], user: [] });
    expect(set.backbone).toEqual([CORE_BLOCK_COMMIT]);
    expect(CORE_BLOCK_COMMIT.id).toBe("core-block-commit");
    expect(CORE_BLOCK_COMMIT.version).toBe(UMBRADB_VERSION);
    // Every backbone part starts at S, a mid-chain start when S is above 0.
    expect(CORE_BLOCK_COMMIT.startsMidChain).toBe(true);
    expect(typeof (CORE_BLOCK_COMMIT as { entry?: unknown }).entry).toBe("function");
    expect(Object.keys(CORE_BLOCK_COMMIT)).not.toContain("entry");
  });

  it("requires block-header and ledger-version, provides the append-only table item blocks, and writes at on-db-write only", () => {
    expect(CORE_BLOCK_COMMIT.requires).toEqual(["block-header", "ledger-version"]);
    expect(CORE_BLOCK_COMMIT.provides).toEqual([
      {
        name: "blocks",
        lifetimes: ["table"],
        table: { schema: "core_block_commit", tables: ["blocks", "runtimes"], kind: "append-only" },
      },
    ]);
    expect(Object.keys(CORE_BLOCK_COMMIT.points)).toEqual(["on-db-write"]);
    expect(CORE_BLOCK_COMMIT.migrations).toEqual(CORE_BLOCK_COMMIT_MIGRATIONS.map(({ id, sql }) => ({ id, sql })));
  });

  it("names its tables the blocks table and the runtimes table; the cursor is the blocks table's last row (the note)", () => {
    expect(BLOCKS_TABLE).toBe("core_block_commit.blocks");
    expect(RUNTIMES_TABLE).toBe("core_block_commit.runtimes");
    expect(BLOCKS_HASH_KEY).toBe("blocks_hash_key");
    // The old name, kept for the finalized loop's message until it says BLOCKS_TABLE (the cursor-table helper is
    // another thing, `cursorTable`).
    expect(CURSOR_TABLE).toBe(BLOCKS_TABLE);
  });

  it("has one migration, 001, whose text is fixed: its SHA-256 is in every database's record", () => {
    expect(CORE_BLOCK_COMMIT_MIGRATIONS.map(({ id }) => id)).toEqual(["001"]);
    const [migration] = CORE_BLOCK_COMMIT_MIGRATIONS;
    const sql = migration?.sql as string;
    expect(sql).not.toContain("PARTITION");
    expect(sql).toContain("block_time timestamptz NOT NULL");
    expect(createHash("sha256").update(sql, "utf8").digest("hex")).toBe(MIGRATION_001_SHA256);
  });
});

/** The pinned SHA-256 of migration 001's text: changing the text changes every database's checksum. */
const MIGRATION_001_SHA256 = "f9a963ca09105daa5356f3a2e22aee7d0929b73cde83302b8f50100ee26e8f9f";

describe("the block items core-block-commit reads (the block-header and ledger-version)", () => {
  // Refused before anything is sent: a handle that records every statement shows none.
  const recording = (): { readonly w: BlockWriteHandle; readonly sent: string[] } => {
    const sent: string[] = [];
    return {
      sent,
      w: {
        height: null,
        query: async (sql) => {
          sent.push(statementText(sql));
          return [];
        },
        execute: async (sql) => {
          sent.push(sql);
          return 1;
        },
      },
    };
  };
  // Each item given, or left out for undefined (no default parameter: an explicit undefined must stay absent).
  const items = (header: unknown, ledger: unknown): Map<string, unknown> =>
    new Map<string, unknown>([
      ...(header === undefined ? [] : ([["block-header", header]] as const)),
      ...(ledger === undefined ? [] : ([["ledger-version", ledger]] as const)),
    ]);
  const good = standInHeader(1n);

  for (const [what, header, ledger, says] of [
    ["no block-header item", undefined, STAND_IN_LEDGER, /block-header/],
    ["a block-header that is no object", 7, STAND_IN_LEDGER, /block-header/],
    ["a spec version that is no integer", { ...good, specVersion: 1.5 }, STAND_IN_LEDGER, /spec version/],
    ["a negative spec version", { ...good, specVersion: -1 }, STAND_IN_LEDGER, /spec version/],
    ["a spec version above 2^31 − 1 (an int column)", { ...good, specVersion: 2 ** 31 }, STAND_IN_LEDGER, /spec version/],
    ["a time in a number, not a bigint", { ...good, timestampMs: 1_750_000_000_000 }, STAND_IN_LEDGER, /time/],
    ["a time before 1970", { ...good, timestampMs: -1n }, STAND_IN_LEDGER, /time/],
    ["a time after 9999-12-31T23:59:59.999Z", { ...good, timestampMs: MAX_BLOCK_TIME_MS + 1n }, STAND_IN_LEDGER, /time/],
    ["no ledger-version item", good, undefined, /ledger-version/],
    ["an empty ledger version", good, "", /ledger-version/],
    ["a ledger version that is no text", good, 9, /ledger-version/],
  ] as const) {
    it(`fails the block for ${what}, sending nothing`, async () => {
      const { w, sent } = recording();
      const error = await failureOf(writeBlockRow(w, contextOf(inMemoryBlock(1n), items(header, ledger))));
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toMatch(says);
      expect((error as Error).message).toContain("height 1");
      expect(sent).toEqual([]);
    });
  }

  it("accepts the bounds: spec versions 0 and 2^31 − 1, times 0 and 9999-12-31T23:59:59.999Z", async () => {
    for (const header of [
      { specVersion: 0, timestampMs: 0n },
      { specVersion: 2 ** 31 - 1, timestampMs: MAX_BLOCK_TIME_MS },
    ]) {
      const { w, sent } = recording();
      await writeBlockRow(w, contextOf(inMemoryBlock(1n), items(header, STAND_IN_LEDGER)));
      expect(sent).toHaveLength(1);
    }
    expect(MAX_BLOCK_TIME_MS).toBe(253_402_300_799_999n);
  });
});

describe("the blocks table's error translation", () => {
  const failing = (error: unknown): BlockWriteHandle => ({
    height: null,
    query: async () => [],
    execute: async () => {
      throw error;
    },
  });
  const b = contextOf(inMemoryBlock(4n));

  it("passes every other failure of the block's row on unchanged: the height's key, another constraint, another code, a lost connection", async () => {
    for (const error of [
      new UmbraError("database-error", "check", { sqlstate: "23514", constraint: "blocks_hash_check" }),
      // A height already stored: never a repeated hash.
      new UmbraError("database-error", "unique", { sqlstate: "23505", constraint: "blocks_pkey" }),
      // The hash's unique index named with another code: only its unique violation is a repeated hash.
      new UmbraError("database-error", "other code", { sqlstate: "23514", constraint: "blocks_hash_key" }),
      new UmbraError("database-error", "no details"),
      new UmbraError("connection-lost", "gone"),
      new Error("not an UmbraError"),
      "a thrown string",
    ]) {
      expect(await failureOf(writeBlockRow(failing(error), b))).toBe(error);
    }
  });

  it("turns only the violation of the unique index on the hash into duplicate-block-hash, its cause kept", async () => {
    const violation = new UmbraError("database-error", "duplicate", { sqlstate: "23505", constraint: "blocks_hash_key" });
    const error = await failureOf(writeBlockRow(failing(violation), b));
    expect(codeOf(error)).toBe("duplicate-block-hash");
    expect((error as UmbraError).cause).toBe(violation);
  });
});

describe.each(BACKENDS)("core_block_commit's tables on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("creates both tables as plain tables, no partition of either", async () => {
    const { rows } = await committed(backend);
    expect(
      await rows(
        "SELECT c.relname AS name, c.relkind AS kind, c.relispartition AS partition FROM pg_class c " +
          "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'core_block_commit' AND c.relkind IN ('r', 'p') ORDER BY 1",
      ),
    ).toEqual([
      { name: "blocks", kind: "r", partition: false },
      { name: "runtimes", kind: "r", partition: false },
    ]);
  }, 60_000);

  it("gives both tables the columns, keys and checks, owned by the part's role", async () => {
    const { rows } = await committed(backend);
    const columns = await rows(
      "SELECT table_name AS t, column_name AS c, data_type AS type, is_nullable AS nullable FROM information_schema.columns " +
        "WHERE table_schema = 'core_block_commit' AND table_name IN ('blocks', 'runtimes') ORDER BY table_name, ordinal_position",
    );
    expect(columns).toEqual([
      { t: "blocks", c: "height", type: "bigint", nullable: "NO" },
      { t: "blocks", c: "hash", type: "bytea", nullable: "NO" },
      { t: "blocks", c: "block_time", type: "timestamp with time zone", nullable: "NO" },
      { t: "runtimes", c: "height", type: "bigint", nullable: "NO" },
      { t: "runtimes", c: "spec_version", type: "integer", nullable: "NO" },
      { t: "runtimes", c: "ledger_version", type: "text", nullable: "NO" },
    ]);
    const keys = await rows(
      "SELECT conrelid::regclass::text AS t, conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint " +
        "WHERE conrelid IN ('core_block_commit.blocks'::regclass, 'core_block_commit.runtimes'::regclass) " +
        "AND contype IN ('p', 'u', 'c') ORDER BY 1, 3",
    );
    expect(keys.map(({ name: _name, ...key }) => key)).toEqual([
      { t: "core_block_commit.blocks", def: "CHECK ((height >= 0))" },
      { t: "core_block_commit.blocks", def: "CHECK ((octet_length(hash) = 32))" },
      { t: "core_block_commit.blocks", def: "PRIMARY KEY (height)" },
      { t: "core_block_commit.blocks", def: "UNIQUE (hash)" },
      { t: "core_block_commit.runtimes", def: "CHECK ((height >= 0))" },
      { t: "core_block_commit.runtimes", def: "CHECK ((ledger_version <> ''::text))" },
      { t: "core_block_commit.runtimes", def: "CHECK ((spec_version >= 0))" },
      { t: "core_block_commit.runtimes", def: "PRIMARY KEY (height)" },
    ]);
    // The unique index's name is the one the duplicate translation matches.
    expect(keys.find((key) => key.def === "UNIQUE (hash)")?.name).toBe(BLOCKS_HASH_KEY);
    const owners = await rows(
      "SELECT tablename AS t, tableowner AS owner FROM pg_tables WHERE schemaname = 'core_block_commit' ORDER BY 1",
    );
    expect(owners.map((row) => row.owner)).toEqual(Array(owners.length).fill("umbradb_m_core_block_commit"));
    expect(owners.map((row) => row.t)).toEqual(["blocks", "runtimes"]);
  }, 60_000);

  it("writes each block's row in the block's transaction, and the runtimes row of S, under the part's role", async () => {
    const { block, rows } = await committed(backend);
    for (const height of [1n, 2n, 3n]) await block(contextOf(inMemoryBlock(height)));
    const blocks = await rows("SELECT height, hash, block_time, xmin::text AS x FROM core_block_commit.blocks ORDER BY height");
    const runtimes = await rows(
      "SELECT height, spec_version, ledger_version, xmin::text AS x FROM core_block_commit.runtimes ORDER BY height",
    );
    expect(blocks.map(({ x: _x, ...row }) => row)).toEqual(
      [1n, 2n, 3n].map((height) => ({
        height,
        hash: inMemoryBlock(height).hash,
        block_time: new Date(Number(standInHeader(height).timestampMs)).toISOString().replace(".000Z", "Z"),
      })),
    );
    // The three blocks have the same versions: one row, S's, written in S's transaction.
    expect(runtimes.map(({ x: _x, ...row }) => row)).toEqual([
      { height: 1n, spec_version: STAND_IN_SPEC_VERSION, ledger_version: STAND_IN_LEDGER },
    ]);
    expect(runtimes[0]?.x).toBe(blocks[0]?.x);
    expect(new Set(blocks.map((row) => row.x)).size).toBe(3);
  }, 60_000);

  it("stores the node's block time in milliseconds exactly, also where a floating-point conversion rounds", async () => {
    const { block, rows } = await committed(backend);
    for (const [index, { ms }] of A145_TIMES.entries()) {
      const height = BigInt(index + 1);
      const header = { specVersion: STAND_IN_SPEC_VERSION, timestampMs: ms };
      await block(contextOf(inMemoryBlock(height), new Map<string, unknown>([["block-header", header], ["ledger-version", "v9"]])));
    }
    expect(await a145Stored(rows)).toEqual(A145_TIMES.map(({ ms, text }) => ({ text, microseconds: ms * 1000n })));
  }, 60_000);

  it("negative control: a block time converted through a float (to_timestamp) fails the exactness", async () => {
    const { block, rows } = await committed(backend);
    const throughFloat: Commit = async (w, b) => {
      const header = b.items.get("block-header") as { specVersion: number; timestampMs: bigint };
      await w.execute(
        "INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, to_timestamp($3::bigint / 1000.0))",
        [b.height, b.hash, header.timestampMs],
      );
    };
    for (const [index, { ms }] of A145_TIMES.entries()) {
      const header = { specVersion: STAND_IN_SPEC_VERSION, timestampMs: ms };
      await block(
        contextOf(inMemoryBlock(BigInt(index + 1)), new Map<string, unknown>([["block-header", header], ["ledger-version", "v9"]])),
        throughFloat,
      );
    }
    const stored = await a145Stored(rows);
    const wrong = stored.filter((row, index) => row.microseconds !== (A145_TIMES[index]?.ms as bigint) * 1000n);
    // The times of the current era survive the float; the far ones do not.
    expect(wrong.map((row) => row.text)).toEqual(["5138-11-16T09:46:39.998992Z", "9999-12-31T23:59:59.999008Z"]);
  }, 60_000);

  it("refuses a hash a block already has, two heights below, with duplicate-block-hash", async () => {
    const { block, rows } = await committed(backend, 999_998n);
    for (const height of [999_998n, 999_999n, 1_000_000n]) await block(contextOf(inMemoryBlock(height)));
    // Height 1,000,001 repeats 999,999's hash; its parent is 1,000,000's: it links.
    const repeated = blockAt(1_000_001n, { hash: inMemoryBlock(999_999n).hash });
    const error = await failureOf(block(contextOf(repeated)));
    expect(codeOf(error)).toBe("duplicate-block-hash");
    expect((error as UmbraError).details).toEqual({ height: 1_000_001n, hash: hex(repeated.hash) });
    expect((error as UmbraError).retryable).toBe(false);
    expect((error as UmbraError).message).toContain("height 1000001");
    expect((error as UmbraError).message).toContain(hex(repeated.hash));
    // Raised from the unique index on the hash, not from the height's key.
    expect((error as UmbraError).cause).toMatchObject({
      code: "database-error",
      details: { sqlstate: "23505", constraint: BLOCKS_HASH_KEY },
    });
    expect(await rows("SELECT max(height) AS h FROM core_block_commit.blocks")).toEqual([{ h: 1_000_000n }]);
    expect(await rows("SELECT count(*)::int AS n FROM core_block_commit.blocks")).toEqual([{ n: 3 }]);
    // The same block with a fresh hash commits.
    await block(contextOf(blockAt(1_000_001n)));
    expect(await rows("SELECT height FROM core_block_commit.blocks WHERE height IN (999999, 1000001) ORDER BY 1")).toEqual([
      { height: 999_999n },
      { height: 1_000_001n },
    ]);
  }, 60_000);

  it("refuses a block whose parent is not the block stored at h − 1 with parent-mismatch", async () => {
    const { block, rows } = await committed(backend, 5n);
    for (const height of [5n, 6n]) await block(contextOf(inMemoryBlock(height)));
    const other = new Uint8Array(32).fill(9);
    const error = await failureOf(block(contextOf(blockAt(7n, { parentHash: other }))));
    expect(codeOf(error)).toBe("parent-mismatch");
    expect((error as UmbraError).details).toEqual({
      height: 7n,
      parentHash: hex(other),
      stored: hex(inMemoryBlock(6n).hash),
    });
    expect((error as UmbraError).message).toContain("height 7");
    expect(await rows("SELECT max(height) AS h FROM core_block_commit.blocks")).toEqual([{ h: 6n }]);
  }, 60_000);

  it("refuses another hash at a stored height as the height's conflict, never as duplicate-block-hash", async () => {
    const { block, rows } = await committed(backend);
    for (const height of [1n, 2n]) await block(contextOf(inMemoryBlock(height)));
    const other = blockAt(2n, { hash: new Uint8Array(32).fill(0x42), parentHash: inMemoryBlock(1n).hash });
    const error = await failureOf(block(contextOf(other)));
    expect(codeOf(error)).toBe("database-error");
    expect((error as UmbraError).details).toMatchObject({ sqlstate: "23505", constraint: "blocks_pkey" });
    expect(await rows("SELECT count(*)::int AS n FROM core_block_commit.blocks")).toEqual([{ n: 2 }]);
  }, 60_000);

  it("checks block S against the parent hash core-chain records in the same transaction, the only parent below S", async () => {
    const parent = new Uint8Array(32).fill(3);
    const s = contextOf(blockAt(40n, { parentHash: parent }));
    // core-chain records the block's own parent hash first: it commits.
    const recorded = await committed(backend, 40n);
    await recorded.block(s);
    expect(await recorded.rows("SELECT height FROM core_block_commit.blocks")).toEqual([{ height: 40n }]);
    // The identity holds another parent hash: parent-mismatch, naming it.
    const other = await committed(backend, 40n);
    await other.exec(
      "INSERT INTO core_chain.identity (id, genesis_hash, start_height, start_parent_hash) " +
        `VALUES (1, decode('${"00".repeat(32)}', 'hex'), 40, decode('${"04".repeat(32)}', 'hex'))`,
    );
    const error = await failureOf(other.block(s, partWrite(40n), false));
    expect(codeOf(error)).toBe("parent-mismatch");
    expect((error as UmbraError).details).toEqual({ height: 40n, parentHash: hex(parent), stored: `0x${"04".repeat(32)}` });
    expect((error as UmbraError).message).toContain("block S, at height 40");
    // No parent hash recorded at all: parent-mismatch with none stored.
    const none = await committed(backend, 40n);
    const missing = await failureOf(none.block(s, partWrite(40n), false));
    expect(codeOf(missing)).toBe("parent-mismatch");
    expect((missing as UmbraError).details).toEqual({ height: 40n, parentHash: hex(parent), stored: null });
    expect((missing as UmbraError).message).toContain("holds no parent hash of block S");
    expect(await none.rows("SELECT count(*)::int AS n FROM core_block_commit.blocks")).toEqual([{ n: 0 }]);
  }, 60_000);

  it("refuses a block above S whose h − 1 holds no block, never written or deleted by another writer, with parent-mismatch and no stored hash", async () => {
    const { block, rows, exec } = await committed(backend, 5n);
    for (const height of [5n, 6n]) await block(contextOf(inMemoryBlock(height)));
    const refusedAbove = async (height: bigint): Promise<void> => {
      const error = await failureOf(block(contextOf(inMemoryBlock(height))));
      expect(codeOf(error)).toBe("parent-mismatch");
      expect((error as UmbraError).retryable).toBe(false);
      expect((error as UmbraError).details).toEqual({
        height,
        parentHash: hex(inMemoryBlock(height).parentHash),
        stored: null,
      });
      expect((error as UmbraError).message).toContain(`no block at height ${height - 1n}`);
    };
    // Height 7 never written: block 8 would leave a hole every later block extends.
    await refusedAbove(8n);
    expect(await rows("SELECT height FROM core_block_commit.blocks ORDER BY height")).toEqual([{ height: 5n }, { height: 6n }]);
    // Height 7 written, then deleted by another writer of the database: block 8 is refused alike.
    await block(contextOf(inMemoryBlock(7n)));
    await exec("DELETE FROM core_block_commit.blocks WHERE height = 7");
    await refusedAbove(8n);
    expect(await rows("SELECT count(*)::int AS n FROM core_block_commit.blocks")).toEqual([{ n: 2 }]);
    // Negative control: with block 7 stored again, the same block 8 commits; only the missing parent refused it.
    await block(contextOf(inMemoryBlock(7n)));
    await block(contextOf(inMemoryBlock(8n)));
    expect(await rows("SELECT max(height) AS h FROM core_block_commit.blocks")).toEqual([{ h: 8n }]);
  }, 60_000);

  it("refuses as the first block of an empty database any block but S, with parent-mismatch and no stored hash", async () => {
    const { block, rows } = await committed(backend, 5n);
    for (const height of [6n, 4n]) {
      const error = await failureOf(block(contextOf(inMemoryBlock(height))));
      expect(codeOf(error)).toBe("parent-mismatch");
      expect((error as UmbraError).details).toMatchObject({ height, stored: null });
    }
    expect(await rows("SELECT count(*)::int AS n FROM core_block_commit.blocks")).toEqual([{ n: 0 }]);
  }, 60_000);

  it("names duplicate-block-hash before parent-mismatch for a block that is both: an earlier block delivered again", async () => {
    const { block } = await committed(backend);
    for (const height of [1n, 2n, 3n]) await block(contextOf(inMemoryBlock(height)));
    // Block 2 again at height 4: its hash repeats 2's and its parent is 1's, not 3's.
    const again = blockAt(4n, { hash: inMemoryBlock(2n).hash, parentHash: inMemoryBlock(1n).hash });
    expect(codeOf(await failureOf(block(contextOf(again))))).toBe("duplicate-block-hash");
  }, 60_000);

  it("negative controls: the parent check before the block's row names parent-mismatch; without the unique index the repeat commits", async () => {
    const { block, rows, exec } = await committed(backend);
    for (const height of [1n, 2n, 3n]) await block(contextOf(inMemoryBlock(height)));
    const again = contextOf(blockAt(4n, { hash: inMemoryBlock(2n).hash, parentHash: inMemoryBlock(1n).hash }));
    const parentFirst: Commit = async (w, b) => {
      await checkParent(w, b, 1n);
      await writeBlockRow(w, b);
    };
    expect(codeOf(await failureOf(block(again, parentFirst)))).toBe("parent-mismatch");
    await exec(`ALTER TABLE core_block_commit.blocks DROP CONSTRAINT ${BLOCKS_HASH_KEY}`);
    const linking = contextOf(blockAt(4n, { hash: inMemoryBlock(2n).hash }));
    await block(linking);
    expect(await rows("SELECT count(*)::int AS n FROM core_block_commit.blocks WHERE hash = $1", [inMemoryBlock(2n).hash])).toEqual([
      { n: 2 },
    ]);
    // The part itself, in its order, is what refuses it.
    const { block: fresh } = await committed(backend);
    for (const height of [1n, 2n, 3n]) await fresh(contextOf(inMemoryBlock(height)));
    expect(codeOf(await failureOf(fresh(linking, (w, b) => commitBlock(w, b, 1n))))).toBe("duplicate-block-hash");
  }, 60_000);

  it("reads the cursor as the highest height, none before the table exists or while it is empty", async () => {
    const { db } = await backend.database("SELECT 1", cursorHeight);
    expect(await db.read((read) => readCursor(read))).toBeNull();
    expect(await db.read(async (read) => read.height)).toBeNull();
    const { plan, parts } = partsAt(3n);
    await startDatabase(db, { plan, parts, committedVersions: new Map(), handles: { height: null } });
    expect(await db.read((read) => readCursor(read))).toBeNull();
    // The row only, without the parent check, which refuses a block above a missing height: this reads the cursor.
    const rowsOnly: Commit = (w, b) => writeBlockRow(w, b);
    const write = (b: BlockRef) =>
      db.transaction(async (tx) => {
        const writes = openBlockWrites(tx, plan, { height: null });
        await writes.write("core-chain", (w) => chainWrite(3n)(w, contextOf(b)));
        await writes.write("core-block-commit", (w) => rowsOnly(w, contextOf(b)));
      });
    // A high row, then lower heights written after it: the highest is the cursor, its parent the hash below it.
    for (const height of [5_000_007n, 3n, 5_000_006n]) await write(inMemoryBlock(height));
    const cursor = await db.read((read) => readCursor(read));
    expect(cursor).toEqual(inMemoryBlock(5_000_007n));
    expect(Object.isFrozen(cursor)).toBe(true);
    expect(await db.read(async (read) => read.height)).toBe(5_000_007n);
    // Inside a block, the block's own row is already the cursor.
    await db.transaction(async (tx) => {
      await openBlockWrites(tx, plan, { height: 5_000_007n }).write("core-block-commit", (w) =>
        partWrite(3n)(w, contextOf(inMemoryBlock(5_000_008n))),
      );
      expect(await readCursor(tx)).toEqual(inMemoryBlock(5_000_008n));
    });
  }, 60_000);

  it("fails a block whose height is already there", async () => {
    const { block } = await committed(backend);
    await block(contextOf(inMemoryBlock(1n)));
    expect(await failureOf(block(contextOf(inMemoryBlock(1n))))).toMatchObject({
      code: "database-error",
      details: { sqlstate: "23505" },
    });
  }, 60_000);

  it("keeps the hash of the block it wrote: a block that continues it, the kept block at h − 1, sends no read of h − 1; any other reads it", async () => {
    const { block } = await committed(backend, 5n);
    const writes = keptWrites(contextAt(5n));
    const at = (height: bigint, continues: boolean) => block(contextOf(inMemoryBlock(height), standInItems(height), continues), writes.commit);
    // S, then two blocks that continue the one before: no read of h − 1 at 6 and 7.
    for (const [height, continues] of [[5n, false], [6n, true], [7n, true]] as const) await at(height, continues);
    // A block whose context says it does not continue (a run's first height): it reads h − 1.
    await at(8n, false);
    // Block 9 written, then its transaction rolled back by a later failure; made again with continues said, the kept
    // block is 9 itself, not 8: it reads 8.
    expect(await failureOf(block(contextOf(inMemoryBlock(9n), standInItems(9n), true), writes.failingAfter))).toBeInstanceOf(Error);
    await at(9n, true);
    expect(writes.parentReads()).toEqual(["8 read 7", "9 read 8"]);
    // The runtime versions before a block alike: read where the hash is, taken from memory elsewhere.
    expect(writes.runtimeReads()).toEqual(["8 runtime 7", "9 runtime 8"]);
  }, 60_000);

  it("keeps its own copy of the hash: the block context's hash changed after its write changes nothing the next block's check takes", async () => {
    const { block } = await committed(backend, 5n);
    const writes = keptWrites(contextAt(5n));
    const five = blockAt(5n);
    await block(contextOf(five, standInItems(5n), false), writes.commit);
    // The buffer the block context held, changed by whoever shares it.
    five.hash[0] = (five.hash[0] ?? 0) ^ 0xff;
    await block(contextOf(inMemoryBlock(6n), standInItems(6n), true), writes.commit);
    expect(writes.parentReads()).toEqual([]);
  }, 60_000);

  it("refuses a block that does not extend the kept block with the same parent-mismatch, naming the kept hash, and sends no read", async () => {
    const { block } = await committed(backend, 5n);
    const writes = keptWrites(contextAt(5n));
    await block(contextOf(inMemoryBlock(5n), standInItems(5n), false), writes.commit);
    const other = new Uint8Array(32).fill(9);
    const error = await failureOf(block(contextOf(blockAt(6n, { parentHash: other }), standInItems(6n), true), writes.commit));
    expect(codeOf(error)).toBe("parent-mismatch");
    expect((error as UmbraError).details).toEqual({ height: 6n, parentHash: hex(other), stored: hex(inMemoryBlock(5n).hash) });
    expect(writes.parentReads()).toEqual([]);
  }, 60_000);

  it("another writer deleting h − 1 while the hash is kept: the block commits on the kept hash; with the checking option it fails naming the kept hash and the database's", async () => {
    const { block, exec, rows } = await committed(backend, 5n);
    const plain = keptWrites(contextAt(5n));
    for (const [height, continues] of [[5n, false], [6n, true]] as const) {
      await block(contextOf(inMemoryBlock(height), standInItems(height), continues), plain.commit);
    }
    await exec("DELETE FROM core_block_commit.blocks WHERE height = 6");
    // The writer lock refuses such a writer; without the checking option nothing reads h − 1 to see it.
    await block(contextOf(inMemoryBlock(7n), standInItems(7n), true), plain.commit);
    expect(await rows("SELECT height FROM core_block_commit.blocks ORDER BY height")).toEqual([{ height: 5n }, { height: 7n }]);
    // The same with the checking option: the kept hash is read and compared.
    const { block: checkedBlock, exec: checkedExec } = await committed(backend, 5n);
    const checked = keptWrites(contextAt(5n), { checkKept: true });
    for (const [height, continues] of [[5n, false], [6n, true]] as const) {
      await checkedBlock(contextOf(inMemoryBlock(height), standInItems(height), continues), checked.commit);
    }
    expect(checked.parentReads()).toEqual(["6 read 5"]);
    await checkedExec("DELETE FROM core_block_commit.blocks WHERE height = 6");
    const error = await failureOf(checkedBlock(contextOf(inMemoryBlock(7n), standInItems(7n), true), checked.commit));
    expect((error as Error).message).toBe(
      `block 7: the block before as core-block-commit kept it in memory differs from the database: the hash of block 6 is ` +
        `${hex(inMemoryBlock(6n).hash)} in memory and none in the database`,
    );
  }, 60_000);

  it("writes a runtimes row at S and where the spec or the ledger version changes, none where neither does, from the database or from memory alike", async () => {
    // The versions of heights 5 to 10: the spec version changes at 7 and 10, the ledger at 8 and 10.
    const versions = new Map<bigint, readonly [number, string]>([
      [5n, [100, "v8"]],
      [6n, [100, "v8"]],
      [7n, [101, "v8"]],
      [8n, [101, "v9"]],
      [9n, [101, "v9"]],
      [10n, [102, "v10"]],
    ]);
    const itemsAt = (height: bigint): Map<string, unknown> => {
      const [specVersion, ledger] = versions.get(height) as readonly [number, string];
      return new Map<string, unknown>([
        ["block-header", { specVersion, timestampMs: standInHeader(height).timestampMs }],
        ["ledger-version", ledger],
      ]);
    };
    const expected = [5n, 7n, 8n, 10n].map((height) => {
      const [spec_version, ledger_version] = versions.get(height) as readonly [number, string];
      return { height, spec_version, ledger_version };
    });
    const runtimesOf = (rows: Committed["rows"]) =>
      rows("SELECT height, spec_version, ledger_version FROM core_block_commit.runtimes ORDER BY height");
    // Each block a run's first height: the versions before it read from the database.
    const read = await committed(backend, 5n);
    for (const height of versions.keys()) await read.block(contextOf(inMemoryBlock(height), itemsAt(height)));
    expect(await runtimesOf(read.rows)).toEqual(expected);
    // Each block continuing the one before: the versions before it from memory, no read of the runtimes.
    const kept = await committed(backend, 5n);
    const writes = keptWrites(contextAt(5n));
    for (const height of versions.keys()) {
      await kept.block(contextOf(inMemoryBlock(height), itemsAt(height), height > 5n), writes.commit);
    }
    expect(await runtimesOf(kept.rows)).toEqual(expected);
    expect(writes.runtimeReads()).toEqual([]);
  }, 60_000);

  it("with the checking option, runtime versions kept in memory that differ from the database fail the block naming both", async () => {
    const { block, exec } = await committed(backend, 5n);
    const checked = keptWrites(contextAt(5n), { checkKept: true });
    for (const [height, continues] of [[5n, false], [6n, true]] as const) {
      await block(contextOf(inMemoryBlock(height), standInItems(height), continues), checked.commit);
    }
    expect(checked.runtimeReads()).toEqual(["6 runtime 5"]);
    await exec("UPDATE core_block_commit.runtimes SET spec_version = 99 WHERE height = 5");
    const error = await failureOf(block(contextOf(inMemoryBlock(7n), standInItems(7n), true), checked.commit));
    expect((error as Error).message).toBe(
      "block 7: the runtime versions before it as core-block-commit kept them in memory differ from the database: at " +
        `height 6 spec version ${STAND_IN_SPEC_VERSION}, ledger ${STAND_IN_LEDGER} in memory and spec version 99, ` +
        `ledger ${STAND_IN_LEDGER} in the database`,
    );
  }, 60_000);
});

/**
 * `core-block-commit`'s `on-db-write` in one process context `p` (so that what it keeps carries from block to block),
 * built with `options`, its parent reads recorded as `<h> read <h − 1>` and its reads of the runtimes as
 * `<h> runtime <h − 1>`; and the same followed by a failure, which rolls the block back after the part's write.
 */
function keptWrites(p: ProcessContext, options: Parameters<typeof coreBlockCommit>[0] = {}) {
  const part = coreBlockCommit(options);
  const reads: string[] = [];
  const runtimeReads: string[] = [];
  const commit: Commit = async (w, b) => {
    const write = part.points["on-db-write"];
    if (write === undefined) throw new Error("core-block-commit registers no on-db-write");
    const recording = {
      get height() {
        return w.height;
      },
      query: async (sql: Statement, params?: unknown[]) => {
        if (sql === "SELECT hash FROM core_block_commit.blocks WHERE height = $1") reads.push(`${b.height} read ${String(params?.[0])}`);
        if (statementText(sql).includes("FROM core_block_commit.runtimes")) runtimeReads.push(`${b.height} runtime ${String(params?.[0])}`);
        return w.query(sql, params);
      },
      execute: (sql: string, params?: unknown[]) => w.execute(sql, params),
    };
    await write.call(part.points, p, b, recording);
  };
  return {
    commit,
    failingAfter: (async (w, b) => {
      await commit(w, b);
      throw new Error("a later part failed");
    }) as Commit,
    parentReads: () => [...reads],
    runtimeReads: () => [...runtimeReads],
  };
}

/** The block times under test: the milliseconds, and the RFC 3339 text the database API reads back. */
const A145_TIMES: readonly { readonly ms: bigint; readonly text: string }[] = [
  { ms: 0n, text: "1970-01-01T00:00:00Z" },
  { ms: 1n, text: "1970-01-01T00:00:00.001Z" },
  { ms: 1_747_837_800_123n, text: "2025-05-21T14:30:00.123Z" },
  { ms: 99_999_999_999_999n, text: "5138-11-16T09:46:39.999Z" },
  { ms: MAX_BLOCK_TIME_MS, text: "9999-12-31T23:59:59.999Z" },
];

/** The stored block times, in height order: the text read back and the microseconds since 1970, both exact. */
async function a145Stored(
  rows: Committed["rows"],
): Promise<{ readonly text: unknown; readonly microseconds: unknown }[]> {
  const stored = await rows(
    "SELECT block_time AS text, (extract(epoch FROM block_time) * 1000000)::bigint AS microseconds " +
      "FROM core_block_commit.blocks ORDER BY height",
  );
  return stored.map((row) => ({ text: row.text, microseconds: row.microseconds }));
}

describe("the committed height of one opened database (00033 F3c)", () => {
  /** A read whose blocks table appears when `present` says, holding height 7; counts the existence checks. */
  function stubRead(present: () => boolean) {
    let checks = 0;
    return {
      checks: () => checks,
      read: {
        query: async (sql: Statement) => {
          if (statementText(sql).includes("to_regclass")) {
            checks += 1;
            return [{ present: present() }];
          }
          return [{ height: 7n, hash: new Uint8Array(32), parent_hash: new Uint8Array(32) }];
        },
      },
    };
  }

  it("checks for the blocks table until it exists, then reads the height without checking again", async () => {
    let exists = false;
    const { read, checks } = stubRead(() => exists);
    const height = openedCursorHeight();
    expect(await height(read)).toBeNull();
    expect(await height(read)).toBeNull();
    expect(checks()).toBe(2);
    exists = true;
    expect(await height(read)).toBe(7n);
    expect(await height(read)).toBe(7n);
    expect(await height(read)).toBe(7n);
    expect(checks()).toBe(3);
  });

  it("keeps what it learned per opened database: another one checks again", async () => {
    const { read, checks } = stubRead(() => true);
    await openedCursorHeight()(read);
    await openedCursorHeight()(read);
    expect(checks()).toBe(2);
  });
});
