/**
 * The backbone part `core-block-commit`. It owns the blocks table, `core_block_commit.blocks`, with one row per
 * committed block, and the runtimes table, `core_block_commit.runtimes`, with a row where the runtime versions change.
 * The part's `on-db-write` writes them first among the parts that write in every block, inside the block's one
 * transaction.
 *
 * The blocks table's last row is the cursor. (This is the blocks table, not the cursor-table helper in `src/helpers/`.)
 * The block sources read it through the read they are given (`readCursor`, in `./sql.ts`), and so does the database
 * API's committed height (`cursorHeight`), so a read's height and its snapshot always agree.
 *
 * **The tables** and every statement are in `./sql.ts`.
 *
 * **Per block** ({@link commitBlock}), in this order:
 * 1. the block's row ({@link writeBlockRow}, so the cursor comes first): its height and hash from the block context,
 *    its time from the `block` item `block-header`, which `core-block-fetch` puts at `on-fetch`. It is refused before
 *    anything is sent when that item or the `ledger-version` item is missing or unreadable. A hash an earlier block
 *    already has violates the unique index on `blocks.hash` and fails the block with `duplicate-block-hash`.
 * 2. the parent check ({@link checkParent}): a block whose parent hash is not the hash of the block stored at h − 1,
 *    or that has no block stored at h − 1, fails with `parent-mismatch`. Block S, whose parent is below the first
 *    stored height, is checked against the parent hash `core-chain` recorded in `core_chain.identity` in the same
 *    transaction (its `on-db-write` runs first). The part takes S from its process context's revisions
 *    ({@link startOf}), in memory.
 * 3. the block's runtimes row ({@link writeRuntimeRow}): at S, and wherever the block's spec version (from
 *    `block-header`) or ledger version (the `ledger-version` item: the version the block was applied with, never one
 *    derived from the spec version) differs from the versions in force at h − 1.
 *
 * **The block before, from memory.** The part keeps, per process context, the height, a copy of the hash and the
 * runtime versions of the last block it wrote, the hash taken before that block's first write, from which its rows are
 * written. A block whose context says the block before continues into it (`b.refetch` false: its `COMMIT` answered in this
 * run of processing, with no failure since, and the writer still has the database session that committed it) and
 * whose kept block is the one at h − 1 is checked against the kept hash and compared with the kept versions, and
 * sends no statement for either; a block that does not extend the kept one fails with the same `parent-mismatch`, naming the
 * kept hash as the stored one. Any other block reads the hash at h − 1 and the runtimes row at or below it: a run's
 * first height (a start, any retry, a replaced writer's session), a height made again (the block kept is its own). So
 * the part reads the database once per run of processing, not once per block. Another writer can change the rows at
 * h − 1 only while it holds the writer lock, so only after the process's session was lost, which makes the next block
 * read them; a writer that ignores the lock is not seen. With the option `checkKept` ({@link coreBlockCommit}: the
 * tests and the replays of recorded chains) the hash and the versions are also read and compared, and a difference
 * fails the block naming both values.
 *
 * The duplicate check comes first, so an earlier block delivered again (its hash repeated, its parent not the cursor)
 * is named for what it is. Both failures are halts: the part's `on-db-write` rejects with the `UmbraError`, the block
 * rolls back and the loop stops at h.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle } from "../../db/api.js";
import { UmbraError } from "../../db/errors.js";
import { type BlockContext, defineModule, type ProcessContext } from "../../modules/declaration.js";
import { IDENTITY_TABLE } from "../core-chain/sql.js";
import {
  BLOCKS_HASH_KEY,
  BLOCKS_TABLE,
  CORE_BLOCK_COMMIT_MIGRATIONS,
  hashAt,
  insertBlockRow,
  insertRuntimeRow,
  parentHashAt,
  runtimeAt,
  type RuntimeVersions,
} from "./sql.js";

/**
 * The latest block time stored, in milliseconds since 1970: 9999-12-31T23:59:59.999Z. The database API reads a
 * `timestamptz` in years 0001 to 9999 only, so a later one could not be read back.
 */
export const MAX_BLOCK_TIME_MS = 253_402_300_799_999n;

/** The largest spec version the `integer` column holds: 2^31 − 1. */
const MAX_SPEC_VERSION = 2_147_483_647;

/**
 * What `core-block-commit` reads of the `block` item `block-header`, which `core-block-fetch` puts at `on-fetch`
 * and may give more fields:
 * - the spec version of the runtime that built the block (its `MNSV` digest);
 * - the block's own time in milliseconds since 1970 (the node's `Timestamp::set`, a `u64`).
 */
export interface BlockHeaderItem {
  readonly specVersion: number;
  readonly timestampMs: bigint;
}

/** A hash as `0x`-prefixed lowercase hex, as the chain-data envelope writes hashes. */
function hex(bytes: Uint8Array): string {
  return `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Whether two byte strings are equal. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Whether two blocks' runtime versions are the same. */
function sameRuntime(a: RuntimeVersions, b: RuntimeVersions): boolean {
  return a.specVersion === b.specVersion && a.ledgerVersion === b.ledgerVersion;
}

/** Runtime versions as text, for a message. */
const runtimeText = (runtime: RuntimeVersions): string => `spec version ${runtime.specVersion}, ledger ${runtime.ledgerVersion}`;

/**
 * The `block-header` item of `b`, as {@link BlockHeaderItem}: throws a `TypeError`, naming the height, for a missing
 * item, a spec version that is no integer from 0 to 2^31 − 1, or a time that is no `bigint` from 0 to
 * {@link MAX_BLOCK_TIME_MS}.
 */
export function blockHeaderOf(b: BlockContext): BlockHeaderItem {
  const header = b.items.get("block-header");
  if (typeof header !== "object" || header === null) {
    throw new TypeError(
      `the block at height ${b.height} has no block-header item core-block-commit can read: core-block-fetch puts one ` +
        "at on-fetch, with the block's specVersion and timestampMs",
    );
  }
  const { specVersion, timestampMs } = header as Partial<Record<keyof BlockHeaderItem, unknown>>;
  if (typeof specVersion !== "number" || !Number.isInteger(specVersion) || specVersion < 0 || specVersion > MAX_SPEC_VERSION) {
    throw new TypeError(
      `the block-header item of the block at height ${b.height} has the spec version ${String(specVersion)}: a spec ` +
        `version is an integer from 0 to ${MAX_SPEC_VERSION} (the integer column spec_version)`,
    );
  }
  if (typeof timestampMs !== "bigint" || timestampMs < 0n || timestampMs > MAX_BLOCK_TIME_MS) {
    throw new TypeError(
      `the block-header item of the block at height ${b.height} has the time ${String(timestampMs)}: a block's own ` +
        `time is a bigint of milliseconds since 1970-01-01T00:00:00Z, from 0 to ${MAX_BLOCK_TIME_MS} ` +
        "(9999-12-31T23:59:59.999Z, the latest time the database API reads back)",
    );
  }
  return { specVersion, timestampMs };
}

/** The `ledger-version` item of `b`: throws a `TypeError`, naming the height, unless it is a non-empty text. */
export function ledgerVersionOf(b: BlockContext): string {
  const ledger = b.items.get("ledger-version");
  if (typeof ledger !== "string" || ledger === "") {
    throw new TypeError(
      `the block at height ${b.height} has no ledger-version item core-block-commit can read: core-block-fetch puts ` +
        "the block's ledger version, a non-empty text such as v9, at on-fetch",
    );
  }
  return ledger;
}

/**
 * The runtime versions of `b`: the spec version of its `block-header` item and its `ledger-version` item, the ledger
 * the block was applied with. Throws as {@link blockHeaderOf} and {@link ledgerVersionOf} do.
 */
export function runtimeOf(b: BlockContext): RuntimeVersions {
  const { specVersion } = blockHeaderOf(b);
  return { specVersion, ledgerVersion: ledgerVersionOf(b) };
}

/**
 * Writes the block's row of the blocks table: its height and hash from the block context, its time from the
 * `block-header` item, converted exactly (see the module comment). Both block items are read first (see
 * {@link runtimeOf}), so a block whose items are missing or unreadable is refused before anything is sent. A hash
 * another block already has fails the block with `duplicate-block-hash` (with the height and the hash), raised from the
 * unique index on `blocks.hash` ({@link BLOCKS_HASH_KEY}) as its cause; every other failure, a height already stored
 * among them, is passed on unchanged.
 */
export async function writeBlockRow(w: Pick<BlockWriteHandle, "execute">, b: BlockContext): Promise<void> {
  const { timestampMs } = blockHeaderOf(b);
  runtimeOf(b);
  try {
    await insertBlockRow(w, { height: b.height, hash: b.hash, timestampMs });
  } catch (error) {
    const details = error instanceof UmbraError ? error.details : undefined;
    if (details?.sqlstate !== "23505" || details.constraint !== BLOCKS_HASH_KEY) throw error;
    throw new UmbraError(
      "duplicate-block-hash",
      `the block at height ${b.height} has the hash ${hex(b.hash)}, which an earlier block already has: a chain never ` +
        `repeats a block's hash, so the block source gave a wrong block, and the unique index on ${BLOCKS_TABLE}.hash ` +
        `refused it; processing halts at ${b.height}`,
      { height: b.height, hash: hex(b.hash) },
      { cause: error },
    );
  }
}

/**
 * Writes block `b`'s row of the runtimes table where its versions take effect: at S (`start`), the first stored
 * height, and wherever they differ from `before`, the versions in force at h − 1 (null when none are known). Resolves
 * with the block's versions.
 */
export async function writeRuntimeRow(
  w: Pick<BlockWriteHandle, "execute">,
  b: BlockContext,
  start: bigint,
  before: RuntimeVersions | null,
): Promise<RuntimeVersions> {
  const runtime = runtimeOf(b);
  if (b.height === start || before === null || !sameRuntime(before, runtime)) {
    await insertRuntimeRow(w, { height: b.height, ...runtime });
  }
  return Object.freeze({ specVersion: runtime.specVersion, ledgerVersion: runtime.ledgerVersion });
}

/**
 * S, the database's start height, from `core-block-commit`'s process context `p`. The runner gives every backbone part
 * the `core` entry's revisions in start order (`processRevisions`, `src/runner/process.ts`), and S is the earliest
 * `core` entry's start, so it is the first revision's start: the height `core-chain` records in `core_chain.identity`
 * with block S's parent hash. A restored database keeps the backup's S, which restore requires the configuration to
 * have, so S is the same there. It is in memory, so the parent check sends no statement for it. Throws a plain `Error`
 * for a context without revisions, which the runner never gives a backbone part.
 */
export function startOf(p: Pick<ProcessContext, "revisions">): bigint {
  const first = p.revisions[0];
  if (first === undefined) {
    throw new Error(
      "core-block-commit ran with a process context that has no revision: the runner gives every backbone part the " +
        "core entry's revisions, the first starting at S, which the parent check needs",
    );
  }
  return first.start;
}

/**
 * The parent check, for a database whose start height is `start` (S). Block S's parent hash must be the one
 * `core_chain.identity` holds, which `core-chain` records from the same block earlier in its transaction; any other
 * block's must be the hash of the block stored at h − 1 (the cursor, for the block the loop processes). Otherwise the
 * block fails with `parent-mismatch`, with the height, its parent hash and the stored hash.
 *
 * With nothing stored (no block at h − 1, or no parent hash of block S) the block fails too, its stored hash null:
 * committed, it would leave a missing height that every later block extends. That happens when the loop's cursor is
 * not the database's (a bug), when another writer deleted the rows below the block, or for a first block that is not
 * S.
 *
 * Given the hash the part kept of the block at h − 1 (`kept`, see the module comment), it is the stored hash and no
 * statement is sent; with `check` it is also read and compared, and a difference fails the block naming both values.
 */
export async function checkParent(
  w: Pick<BlockWriteHandle, "query">,
  b: BlockContext,
  start: bigint,
  kept: Uint8Array | null = null,
  check = false,
): Promise<void> {
  if (b.height === start) {
    const recorded = await parentHashAt(w, b.height);
    if (recorded !== null && sameBytes(recorded, b.parentHash)) return;
    const found = recorded === null ? `${IDENTITY_TABLE} holds no parent hash of block S` : `${IDENTITY_TABLE} holds ${hex(recorded)}`;
    throw new UmbraError(
      "parent-mismatch",
      `block S, at height ${b.height}, names the parent ${hex(b.parentHash)}, but ${found}: core-chain records it from ` +
        `block S in the same transaction; processing halts at ${b.height}`,
      { height: b.height, parentHash: hex(b.parentHash), stored: recorded === null ? null : hex(recorded) },
    );
  }
  const stored = kept !== null && !check ? kept : await hashAt(w, b.height - 1n);
  if (kept !== null && (stored === undefined || !sameBytes(stored, kept))) {
    const database = stored === undefined ? "none" : hex(stored);
    throw new Error(
      `block ${b.height}: the block before as core-block-commit kept it in memory differs from the database: ` +
        `the hash of block ${b.height - 1n} is ${hex(kept)} in memory and ${database} in the database`,
    );
  }
  if (stored !== undefined && sameBytes(stored, b.parentHash)) return;
  const found =
    stored === undefined
      ? `the database holds no block at height ${b.height - 1n}`
      : `the block at height ${b.height - 1n} is ${hex(stored)}`;
  throw new UmbraError(
    "parent-mismatch",
    `the block at height ${b.height} names the parent ${hex(b.parentHash)}, but ${found}: the block does not extend ` +
      `the database's chain; processing halts at ${b.height}`,
    { height: b.height, parentHash: hex(b.parentHash), stored: stored === undefined ? null : hex(stored) },
  );
}

/**
 * The runtime versions in force at h − 1 for block `b` (above S): the kept ones, with no statement; or those of the
 * runtimes row at or below h − 1, read when nothing is kept, and with `check` also read and compared with the kept
 * ones, a difference failing the block naming both.
 */
async function runtimeBefore(
  w: Pick<BlockWriteHandle, "query">,
  b: BlockContext,
  kept: RuntimeVersions | null,
  check: boolean,
): Promise<RuntimeVersions | null> {
  if (kept !== null && !check) return kept;
  const stored = await runtimeAt(w, b.height - 1n);
  if (kept !== null && (stored === null || !sameRuntime(stored, kept))) {
    throw new Error(
      `block ${b.height}: the runtime versions before it as core-block-commit kept them in memory differ from the ` +
        `database: at height ${b.height - 1n} ${runtimeText(kept)} in memory and ` +
        `${stored === null ? "none" : runtimeText(stored)} in the database`,
    );
  }
  return stored;
}

/** What the part keeps of the block it wrote last (see the module comment). */
export interface KeptBlock {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly runtime: RuntimeVersions;
}

/**
 * `core-block-commit`'s work for block `b` of a database whose S is `start`, in its order (see the module comment),
 * given what the part kept of the block at h − 1, if anything, and whether to check it against the database
 * ({@link checkParent}). Resolves with the block's runtime versions.
 */
export async function commitBlock(
  w: Pick<BlockWriteHandle, "query" | "execute">,
  b: BlockContext,
  start: bigint,
  kept: KeptBlock | null = null,
  check = false,
): Promise<RuntimeVersions> {
  await writeBlockRow(w, b);
  await checkParent(w, b, start, kept?.hash ?? null, check);
  const before = b.height === start ? null : await runtimeBefore(w, b, kept?.runtime ?? null, check);
  return writeRuntimeRow(w, b, start, before);
}

/** The last block each process context's `core-block-commit` wrote (see the module comment). */
const WRITTEN = new WeakMap<ProcessContext, KeptBlock>();

/** What {@link coreBlockCommit} takes. */
export interface CoreBlockCommitOptions {
  /**
   * Whether the hash and the runtime versions the part takes from memory are also read from the database and compared,
   * a difference failing the block with both values; false by default. The tests and the replays of recorded chains
   * build with it.
   */
  readonly checkKept?: boolean;
}

/**
 * `core-block-commit` with `options` (see the module comment). It is a backbone part: it runs with the core from S,
 * which is a mid-chain start whenever S is above 0. It requires the `block` items `block-header` and `ledger-version`
 * (from `core-block-fetch`) and provides the `table` item `blocks`: its two tables, in its own schema.
 */
export function coreBlockCommit(options: CoreBlockCommitOptions = {}) {
  return defineModule({
    id: "core-block-commit",
    version: UMBRADB_VERSION,
    requires: ["block-header", "ledger-version"],
    provides: [
      {
        name: "blocks",
        lifetimes: ["table"],
        table: { schema: "core_block_commit", tables: ["blocks", "runtimes"], kind: "append-only" },
      },
    ],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: CORE_BLOCK_COMMIT_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-db-write"(p, b, w) {
        // The block before, written by this part in this process, when b continues it and it is the block at h − 1.
        const written = b.refetch ? undefined : WRITTEN.get(p);
        const kept = written !== undefined && written.height === b.height - 1n ? written : null;
        // A copy taken before the first write: the block context's hash is a buffer modules share, which one may change
        // while the writes go on. The block's row is written from it, and the same is kept.
        const hash = Uint8Array.from(b.hash);
        const runtime = await commitBlock(w, Object.freeze({ ...b, hash }), startOf(p), kept, options.checkKept === true);
        WRITTEN.set(p, Object.freeze({ height: b.height, hash, runtime }));
      },
    },
  });
}

/** `core-block-commit` (see the module comment). */
export const CORE_BLOCK_COMMIT = coreBlockCommit();
