/**
 * The SQL of `core-dust-generations` (`./core-dust-generations.ts`): its tables, its migration, and the statements it
 * writes each block's rows with.
 *
 * **The tables**, each keyed `(height, tx_index, event_index)` as the event's row of `core_ledger_state.events`, so
 * their key order is chain order, append-only, and each
 * indexed by `(generation_index, height)`, the order a reader of the generation tree takes them in:
 * - `core_dust_generations.first_coins`, one row per first coin (`dust-initial-utxo`) of ledger 9 or later: the coin's
 *   `initial_value` (specks, a `u128`), `owner` (a Dust public key), `nonce`, `initial_nonce` (the Night output's, the
 *   record's nonce), `creation_time`, `commitment_index` and `commitment` (computed); and its generation record's
 *   `generation_index`, `night_value` (stars, a `u128`), `dtime` (null while the Night is unspent, as every record is
 *   created) and `generation_leaf` (computed);
 * - `core_dust_generations.updates`, one row per generation update (`dust-generation-dtime-update`): the record's
 *   `generation_index`, its new `dtime`, its `night_value`, `owner` and `initial_nonce`, and its new
 *   `generation_leaf`.
 *
 * Field elements (`owner`, `nonce`, `commitment`) are 32 bytes, the element little-endian; `initial_nonce` and
 * `generation_leaf` the ledger's 32 bytes; times whole seconds since the Unix epoch.
 */

import { checkedPositions } from "../positions.js";
import type { BlockWriteHandle } from "../../db/api.js";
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
  initial_value numeric NOT NULL CHECK (initial_value >= 0 AND initial_value < ${U128_LIMIT}),
  owner bytea NOT NULL CHECK (octet_length(owner) = 32),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 32),
  initial_nonce bytea NOT NULL CHECK (octet_length(initial_nonce) = 32),
  creation_time bigint NOT NULL CHECK (creation_time >= 0),
  commitment_index bigint NOT NULL CHECK (commitment_index >= 0),
  commitment bytea NOT NULL CHECK (octet_length(commitment) = 32),
  generation_index bigint NOT NULL CHECK (generation_index >= 0),
  night_value numeric NOT NULL CHECK (night_value >= 0 AND night_value < ${U128_LIMIT}),
  dtime bigint CHECK (dtime >= 0),
  generation_leaf bytea NOT NULL CHECK (octet_length(generation_leaf) = 32),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX first_coins_by_generation ON ${FIRST_COINS_TABLE} (generation_index, height);
CREATE TABLE ${UPDATES_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  generation_index bigint NOT NULL CHECK (generation_index >= 0),
  dtime bigint NOT NULL CHECK (dtime >= 0),
  night_value numeric NOT NULL CHECK (night_value >= 0 AND night_value < ${U128_LIMIT}),
  owner bytea NOT NULL CHECK (octet_length(owner) = 32),
  initial_nonce bytea NOT NULL CHECK (octet_length(initial_nonce) = 32),
  generation_leaf bytea NOT NULL CHECK (octet_length(generation_leaf) = 32),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX updates_by_generation ON ${UPDATES_TABLE} (generation_index, height);`,
  },
]);

const FIRST_COINS_SQL = `INSERT INTO ${FIRST_COINS_TABLE} (height, tx_index, event_index, initial_value, owner, nonce,
    initial_nonce, creation_time, commitment_index, commitment, generation_index, night_value, dtime, generation_leaf)
  SELECT $1::bigint, r.tx_index, r.event_index, r.initial_value, r.owner, r.nonce, r.initial_nonce, r.creation_time,
    r.commitment_index, r.commitment, r.generation_index, r.night_value, r.dtime, r.generation_leaf
  FROM unnest($2::integer[], $3::integer[], $4::numeric[], $5::bytea[], $6::bytea[], $7::bytea[], $8::bigint[],
      $9::bigint[], $10::bytea[], $11::bigint[], $12::numeric[], $13::bigint[], $14::bytea[])
    AS r (tx_index, event_index, initial_value, owner, nonce, initial_nonce, creation_time, commitment_index, commitment,
      generation_index, night_value, dtime, generation_leaf)`;

const UPDATES_SQL = `INSERT INTO ${UPDATES_TABLE} (height, tx_index, event_index, generation_index, dtime, night_value,
    owner, initial_nonce, generation_leaf)
  SELECT $1::bigint, r.tx_index, r.event_index, r.generation_index, r.dtime, r.night_value, r.owner, r.initial_nonce,
    r.generation_leaf
  FROM unnest($2::integer[], $3::integer[], $4::bigint[], $5::bigint[], $6::numeric[], $7::bytea[], $8::bytea[],
      $9::bytea[])
    AS r (tx_index, event_index, generation_index, dtime, night_value, owner, initial_nonce, generation_leaf)`;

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
    rows.map((row) => row.initialValue),
    rows.map((row) => row.owner),
    rows.map((row) => row.nonce),
    rows.map((row) => row.initialNonce),
    rows.map((row) => row.creationTime),
    rows.map((row) => row.commitmentIndex),
    rows.map((row) => row.commitment),
    rows.map((row) => row.generationIndex),
    rows.map((row) => row.nightValue),
    rows.map((row) => row.dtime),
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
    rows.map((row) => row.generationIndex),
    rows.map((row) => row.dtime),
    rows.map((row) => row.nightValue),
    rows.map((row) => row.owner),
    rows.map((row) => row.initialNonce),
    rows.map((row) => row.generationLeaf),
  ]);
}
