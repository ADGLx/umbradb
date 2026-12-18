/**
 * The statements of `mod-unshielded`: reads of `core_unshielded.outputs` (`core-unshielded`'s table item
 * `unshielded-outputs`) by owner, each row with its block's time from `core_block_commit.blocks`; and of
 * `core_dust_generations.first_coins` by initial nonce, for the Dust registration flag (`./dust.ts`).
 *
 * Every read takes the height it answers at. A row created above it is left out, and a spend made above it is not
 * shown, so every page of a pass shows the table as it was at that height while blocks keep committing: a row is
 * inserted once, updated once when it is spent, and never deleted.
 *
 * Each statement reads one index of the table in its order, a page at a time: `(owner, height, tx_index, seq)` for
 * outputs in creation order, and `(owner, spent_height, spent_tx_index)` over the spent rows for outputs by where
 * they were spent. No statement scans all the rows of an address.
 */

import { FIRST_COINS_TABLE } from "../../backbone/core-dust-generations/sql.js";
import type { ReadHandle } from "../../db/api.js";

/** A row of `core_unshielded.outputs` as a route reads it, its spend as it was at the read's height. */
export interface OutputRow {
  readonly intentHash: Uint8Array;
  readonly outputNo: number;
  readonly tokenType: Uint8Array;
  readonly value: bigint;
  readonly height: bigint;
  readonly txIndex: number;
  readonly seq: number;
  readonly blockTimeMs: bigint;
  readonly spentHeight: bigint | null;
  readonly spentTxIndex: number | null;
}

/** A place in creation order. */
export type CreatedKey = readonly [height: bigint, txIndex: number, seq: number];
/** A place among the spent outputs. */
export type SpentKey = readonly [spentHeight: bigint, spentTxIndex: number, height: bigint, txIndex: number, seq: number];

// $1: the read's height. A spend above it is not shown.
const COLUMNS = `o.intent_hash, o.output_no, o.token_type, o.value::text AS value, o.height::text AS height, o.tx_index::text AS tx_index, o.seq,
       (extract(epoch FROM b.block_time) * 1000)::bigint::text AS block_time_ms,
       CASE WHEN o.spent_height <= $1::bigint THEN o.spent_height END::text AS spent_height,
       CASE WHEN o.spent_height <= $1::bigint THEN o.spent_tx_index END::text AS spent_tx_index`;
const FROM = "FROM core_unshielded.outputs o JOIN core_block_commit.blocks b ON b.height = o.height";

const rowOf = (row: Record<string, unknown>): OutputRow => ({
  intentHash: row.intent_hash as Uint8Array,
  outputNo: Number(row.output_no),
  tokenType: row.token_type as Uint8Array,
  value: BigInt(row.value as string),
  height: BigInt(row.height as string),
  txIndex: Number(row.tx_index),
  seq: Number(row.seq),
  blockTimeMs: BigInt(row.block_time_ms as string),
  spentHeight: row.spent_height === null || row.spent_height === undefined ? null : BigInt(row.spent_height as string),
  spentTxIndex: row.spent_tx_index === null || row.spent_tx_index === undefined ? null : Number(row.spent_tx_index),
});

/** Before every place in creation order. */
const BEFORE_CREATED: CreatedKey = [-1n, -1, -1];

// $2: the owner; $3..$5: the place to read after; $6: the lowest height, exclusive; $7: the page.
const CREATED_SQL = `SELECT ${COLUMNS}
  ${FROM}
 WHERE o.owner = $2 AND (o.height, o.tx_index, o.seq) > ($3::bigint, $4::bigint, $5::integer) AND o.height > $6::bigint AND o.height <= $1::bigint
 ORDER BY o.height, o.tx_index, o.seq LIMIT $7`;

/**
 * Up to `limit` outputs of `owner` created above `above` (−1 for every height) and at or below `at`, the read's
 * height, in creation order, after the place `after` (from the first without one).
 */
export async function outputsCreated(
  read: Pick<ReadHandle, "query">,
  at: bigint,
  owner: Uint8Array,
  above: bigint,
  after: CreatedKey | undefined,
  limit: number,
): Promise<OutputRow[]> {
  const [height, txIndex, seq] = after ?? BEFORE_CREATED;
  return (await read.query(CREATED_SQL, [at, owner, height, BigInt(txIndex), seq, above, limit])).map(rowOf);
}

// $2: the owner; $3: since; $4..$8: the place to read after; $9: the page.
const SPENT_SQL = `SELECT ${COLUMNS}
  ${FROM}
 WHERE o.owner = $2 AND o.spent_height > $3::bigint AND o.spent_height <= $1::bigint
   AND (o.spent_height, o.spent_tx_index, o.height, o.tx_index, o.seq) > ($4::bigint, $5::bigint, $6::bigint, $7::bigint, $8::integer)
 ORDER BY o.spent_height, o.spent_tx_index, o.height, o.tx_index, o.seq LIMIT $9`;

/**
 * Up to `limit` outputs of `owner` spent above `since` and at or below `at`, the read's height, by where they were
 * spent, after the place `after` (from the first without one). It takes them whenever they were created, so the
 * statement reads only the rows of its page from the index of spent rows and skips none: an output created above
 * `since` too is also among {@link outputsCreated}'s rows for the same `since`.
 */
export async function outputsSpentSince(
  read: Pick<ReadHandle, "query">,
  at: bigint,
  owner: Uint8Array,
  since: bigint,
  after: SpentKey | undefined,
  limit: number,
): Promise<OutputRow[]> {
  const [spentHeight, spentTxIndex, height, txIndex, seq] = after ?? [-1n, -1, -1n, -1, -1];
  return (await read.query(SPENT_SQL, [at, owner, since, spentHeight, BigInt(spentTxIndex), height, BigInt(txIndex), seq, limit])).map(rowOf);
}

const HASH_SQL = "SELECT hash FROM core_block_commit.blocks WHERE height = $1::bigint";

/** The hash of the committed block at `height`; undefined when the database holds none. */
export async function blockHashAt(read: Pick<ReadHandle, "query">, height: bigint): Promise<Uint8Array | undefined> {
  const [row] = await read.query(HASH_SQL, [height]);
  return row?.hash as Uint8Array | undefined;
}

// $1: the nonces; $2: the Dust era's first height. Read by the index mod-unshielded declares on initial_nonce.
const FIRST_COIN_NONCES_SQL = `SELECT initial_nonce FROM ${FIRST_COINS_TABLE} WHERE initial_nonce = ANY($1::bytea[]) AND height >= $2::bigint`;

/** Those of `nonces` that have a first coin stored at or above `eraStart`. */
export async function firstCoinNonces(read: Pick<ReadHandle, "query">, nonces: readonly Uint8Array[], eraStart: bigint): Promise<Uint8Array[]> {
  return (await read.query(FIRST_COIN_NONCES_SQL, [nonces, eraStart])).map((row) => row.initial_nonce as Uint8Array);
}
