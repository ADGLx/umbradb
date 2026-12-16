/**
 * The SQL of `core-dust-generations` (`./core-dust-generations.ts`): its tables, its migration, and the statements it
 * writes each block's rows with.
 *
 * **The tables**, each keyed `(height, tx_index, event_index)` by the event's place among its transaction's ledger
 * events as `core-ledger-state` numbers them (`../dust-events.ts`), so their key order is chain order, each with the
 * event's `logical_segment` and `physical_segment`, append-only, and each indexed by `(generation_index, height)`, the
 * order a reader of the generation tree takes them in:
 * - `core_dust_generations.first_coins`, one row per first coin (`dust-initial-utxo`) of ledger 9 or later: the coin's
 *   `initial_value` (specks, a `u128`), `owner` (a Dust public key), `nonce`, `initial_nonce` (the Night output's, the
 *   record's nonce), `creation_time`, `commitment_index` and `commitment` (computed); and its generation record's
 *   `generation_index`, `night_value` (stars, a `u128`) and `generation_leaf` (computed). No `dtime`: the ledger
 *   creates every record with its Night unspent, which the module checks, so a reader takes a first coin's `dtime` as
 *   null until an update sets it;
 * - `core_dust_generations.updates`, one row per generation update (`dust-generation-dtime-update`): the record's
 *   `generation_index`, its new `dtime` and its new `generation_leaf`. Not the record's owner, initial nonce and Night
 *   value: they are its first coin's, which the module checks before the block is stored (the first coin of the same
 *   generation index in the update's ledger era).
 *
 * A generation index is unique within a ledger era only: the fork that empties the Dust state numbers generations
 * from 0 again. Every read that joins an update to its first coin is bounded below by the era's first height.
 *
 * Field elements (`owner`, `nonce`, `commitment`) are 32 bytes, the element little-endian; `initial_nonce` and
 * `generation_leaf` the ledger's 32 bytes; times whole seconds since the Unix epoch.
 */

import { checkedPositions } from "../positions.js";
import type { BlockWriteHandle, ReadHandle } from "../../db/api.js";
import type { DustFirstCoinRow, DustGenerationUpdateRow } from "./core-dust-generations.js";

/** Its tables: one row per first coin, and one per generation update. */
export const FIRST_COINS_TABLE = "core_dust_generations.first_coins";
export const UPDATES_TABLE = "core_dust_generations.updates";

/** 2^128: a value is below it. */
const U128_LIMIT = "340282366920938463463374607431768211456";

/** `core-dust-generations`' migrations: applied once, recorded under `core-dust-generations`, never changed. */
export const DUST_GENERATIONS_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${FIRST_COINS_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  logical_segment integer NOT NULL CHECK (logical_segment >= 0),
  physical_segment integer NOT NULL CHECK (physical_segment >= 0),
  initial_value numeric NOT NULL CHECK (initial_value >= 0 AND initial_value < ${U128_LIMIT}),
  owner bytea NOT NULL CHECK (octet_length(owner) = 32),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 32),
  initial_nonce bytea NOT NULL CHECK (octet_length(initial_nonce) = 32),
  creation_time bigint NOT NULL CHECK (creation_time >= 0),
  commitment_index bigint NOT NULL CHECK (commitment_index >= 0),
  commitment bytea NOT NULL CHECK (octet_length(commitment) = 32),
  generation_index bigint NOT NULL CHECK (generation_index >= 0),
  night_value numeric NOT NULL CHECK (night_value >= 0 AND night_value < ${U128_LIMIT}),
  generation_leaf bytea NOT NULL CHECK (octet_length(generation_leaf) = 32),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX first_coins_by_generation ON ${FIRST_COINS_TABLE} (generation_index, height);
CREATE TABLE ${UPDATES_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  logical_segment integer NOT NULL CHECK (logical_segment >= 0),
  physical_segment integer NOT NULL CHECK (physical_segment >= 0),
  generation_index bigint NOT NULL CHECK (generation_index >= 0),
  dtime bigint NOT NULL CHECK (dtime >= 0),
  generation_leaf bytea NOT NULL CHECK (octet_length(generation_leaf) = 32),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX updates_by_generation ON ${UPDATES_TABLE} (generation_index, height);`,
  },
]);

const FIRST_COINS_SQL = `INSERT INTO ${FIRST_COINS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment,
    initial_value, owner, nonce, initial_nonce, creation_time, commitment_index, commitment, generation_index, night_value,
    generation_leaf)
  SELECT $1::bigint, r.tx_index, r.event_index, r.logical_segment, r.physical_segment, r.initial_value, r.owner, r.nonce,
    r.initial_nonce, r.creation_time, r.commitment_index, r.commitment, r.generation_index, r.night_value, r.generation_leaf
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::numeric[], $7::bytea[], $8::bytea[],
      $9::bytea[], $10::bigint[], $11::bigint[], $12::bytea[], $13::bigint[], $14::numeric[], $15::bytea[])
    AS r (tx_index, event_index, logical_segment, physical_segment, initial_value, owner, nonce, initial_nonce,
      creation_time, commitment_index, commitment, generation_index, night_value, generation_leaf)`;

const UPDATES_SQL = `INSERT INTO ${UPDATES_TABLE} (height, tx_index, event_index, logical_segment, physical_segment,
    generation_index, dtime, generation_leaf)
  SELECT $1::bigint, r.tx_index, r.event_index, r.logical_segment, r.physical_segment, r.generation_index, r.dtime,
    r.generation_leaf
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::bigint[], $7::bigint[], $8::bytea[])
    AS r (tx_index, event_index, logical_segment, physical_segment, generation_index, dtime, generation_leaf)`;

/**
 * The first coins of generation indexes `$1` stored from height `$2` (the ledger era's first) up to the read's height,
 * by the index on `(generation_index, height)`: what an update's record must agree with.
 */
const FIRST_COINS_OF_SQL = `SELECT generation_index, owner, initial_nonce, night_value FROM ${FIRST_COINS_TABLE}
  WHERE generation_index = ANY($1::bigint[]) AND height >= $2::bigint`;

/** Inserts `rows`, block `height`'s first coins, in one statement. */
export async function insertFirstCoinRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  rows: readonly DustFirstCoinRow[],
): Promise<void> {
  await w.execute(FIRST_COINS_SQL, [
    height,
    checkedPositions(`${FIRST_COINS_TABLE}.tx_index`, rows.map((row) => row.transaction)),
    checkedPositions(`${FIRST_COINS_TABLE}.event_index`, rows.map((row) => row.eventIndex)),
    rows.map((row) => row.logicalSegment),
    rows.map((row) => row.physicalSegment),
    rows.map((row) => row.initialValue),
    rows.map((row) => row.owner),
    rows.map((row) => row.nonce),
    rows.map((row) => row.initialNonce),
    rows.map((row) => row.creationTime),
    rows.map((row) => row.commitmentIndex),
    rows.map((row) => row.commitment),
    rows.map((row) => row.generationIndex),
    rows.map((row) => row.nightValue),
    rows.map((row) => row.generationLeaf),
  ]);
}

/** Inserts `rows`, block `height`'s generation updates, in one statement. */
export async function insertUpdateRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  rows: readonly DustGenerationUpdateRow[],
): Promise<void> {
  await w.execute(UPDATES_SQL, [
    height,
    checkedPositions(`${UPDATES_TABLE}.tx_index`, rows.map((row) => row.transaction)),
    checkedPositions(`${UPDATES_TABLE}.event_index`, rows.map((row) => row.eventIndex)),
    rows.map((row) => row.logicalSegment),
    rows.map((row) => row.physicalSegment),
    rows.map((row) => row.generationIndex),
    rows.map((row) => row.dtime),
    rows.map((row) => row.generationLeaf),
  ]);
}

/** A stored first coin's record values that an update of the same record must carry. */
export interface StoredRecordOwner {
  readonly owner: Uint8Array;
  readonly initialNonce: Uint8Array;
  readonly nightValue: bigint;
}

/**
 * The stored first coins of `indexes` from height `eraStart` up to the height `read` reads at, by generation index (a
 * ledger era gives an index one first coin).
 */
export async function firstCoinsOf(
  read: Pick<ReadHandle, "query">,
  indexes: readonly bigint[],
  eraStart: bigint,
): Promise<Map<bigint, StoredRecordOwner>> {
  const found = new Map<bigint, StoredRecordOwner>();
  if (indexes.length === 0) return found;
  for (const row of await read.query(FIRST_COINS_OF_SQL, [indexes, eraStart])) {
    found.set(BigInt(row.generation_index as string | number | bigint), {
      owner: Uint8Array.from(row.owner as Uint8Array),
      initialNonce: Uint8Array.from(row.initial_nonce as Uint8Array),
      nightValue: BigInt(row.night_value as string | number | bigint),
    });
  }
  return found;
}
