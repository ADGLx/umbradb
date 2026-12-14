/**
 * The SQL of `core-ledger-parameters` (`./core-ledger-parameters.ts`): its two tables, its migration, and its
 * statements.
 *
 * **`core_ledger_parameters.changes (height)`**: one row for each height whose parameters differ from the block
 * before's anywhere but in the fee prices, and for the first height stored. It is the backup of the maps the module
 * answers from (`./history.ts`), which are rebuilt from it:
 * - `global_ttl`: the ledger parameter `global_ttl`, in seconds, as the parameters hold it;
 * - `shielded_root_ttl`: how long a shielded path's root stays accepted, in seconds (`global_ttl` from ledger 9 on;
 *   3,600 under ledger 8, fixed in its code);
 * - `night_dust_ratio`, `generation_decay_rate`, `dust_grace_period`: the Dust parameters (`u64`, `u32`, seconds);
 * - `parameters`: the parameters after that height's block, in the ledger's tagged serialization;
 * - `fee_prices_offset`: where its 80 bytes of fee prices start.
 *
 * **`core_ledger_parameters.fee_prices (height)`**: one row for the first height stored and for each height whose fee
 * prices differ from the height before's: the 80 bytes of the fee prices after its block as the parameters serialize
 * them (five `FixedPoint`s, each an `i128` little-endian). The fee prices at a height are its last row at or below it.
 *
 * Both are append-only. The parameters at a height are the last change at or below it with that height's fee prices
 * in place of its own.
 */

import type { BlockWriteHandle, ReadHandle } from "../../db/api.js";
import { FEE_PRICES_BYTES } from "../../ledger/types.js";

/** The schema's tables. */
export const CHANGES_TABLE = "core_ledger_parameters.changes";
export const FEE_PRICES_TABLE = "core_ledger_parameters.fee_prices";

/** 2^64 and 2^32: the Dust ratio and the decay rate are below them. */
const U64_LIMIT = "18446744073709551616";
const U32_LIMIT = "4294967296";

/** `core-ledger-parameters`' migrations: applied once, recorded under `core-ledger-parameters`, never changed. */
export const LEDGER_PARAMETERS_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${CHANGES_TABLE} (
  height bigint PRIMARY KEY CHECK (height >= 0),
  global_ttl bigint NOT NULL CHECK (global_ttl >= 0),
  shielded_root_ttl bigint NOT NULL CHECK (shielded_root_ttl >= 0),
  night_dust_ratio numeric NOT NULL CHECK (night_dust_ratio >= 0 AND night_dust_ratio < ${U64_LIMIT}),
  generation_decay_rate bigint NOT NULL CHECK (generation_decay_rate >= 0 AND generation_decay_rate < ${U32_LIMIT}),
  dust_grace_period bigint NOT NULL CHECK (dust_grace_period >= 0),
  parameters bytea NOT NULL,
  fee_prices_offset integer NOT NULL
    CHECK (fee_prices_offset >= 0 AND fee_prices_offset + ${FEE_PRICES_BYTES} <= octet_length(parameters))
);
CREATE TABLE ${FEE_PRICES_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  fee_prices bytea NOT NULL CHECK (octet_length(fee_prices) = ${FEE_PRICES_BYTES}),
  PRIMARY KEY (height)
);`,
  },
]);

/** A row of {@link CHANGES_TABLE}, as values. */
export interface ChangeRow {
  readonly height: bigint;
  readonly globalTtl: bigint;
  readonly shieldedRootTtl: bigint;
  readonly nightDustRatio: bigint;
  readonly generationDecayRate: bigint;
  readonly dustGracePeriodSeconds: bigint;
  readonly parameters: Uint8Array;
  readonly feePricesOffset: number;
}

const INSERT_CHANGE_SQL = `INSERT INTO ${CHANGES_TABLE} (height, global_ttl, shielded_root_ttl, night_dust_ratio,
    generation_decay_rate, dust_grace_period, parameters, fee_prices_offset)
  VALUES ($1::bigint, $2::bigint, $3::bigint, $4::numeric, $5::bigint, $6::bigint, $7::bytea, $8::integer)`;

const INSERT_FEE_PRICES_SQL = `INSERT INTO ${FEE_PRICES_TABLE} (height, fee_prices) VALUES ($1::bigint, $2::bytea)`;

/** Every change, in height order (by the column, not its text): a few rows. */
const SELECT_CHANGES_SQL = `SELECT height::text AS height, global_ttl::text AS global_ttl, shielded_root_ttl::text AS shielded_root_ttl,
    night_dust_ratio::text AS night_dust_ratio,
    generation_decay_rate::text AS generation_decay_rate, dust_grace_period::text AS dust_grace_period, parameters,
    fee_prices_offset FROM ${CHANGES_TABLE} c ORDER BY c.height`;

const SELECT_FEE_PRICES_SQL = `SELECT fee_prices FROM ${FEE_PRICES_TABLE} WHERE height <= $1::bigint
  ORDER BY height DESC LIMIT 1`;

/** Inserts `row`. */
export async function insertChange(w: Pick<BlockWriteHandle, "execute">, row: ChangeRow): Promise<void> {
  await w.execute(INSERT_CHANGE_SQL, [
    row.height,
    row.globalTtl,
    row.shieldedRootTtl,
    row.nightDustRatio,
    row.generationDecayRate,
    row.dustGracePeriodSeconds,
    row.parameters,
    row.feePricesOffset,
  ]);
}

/** Inserts the fee prices `bytes` of `height`. */
export async function insertFeePrices(w: Pick<BlockWriteHandle, "execute">, height: bigint, bytes: Uint8Array): Promise<void> {
  await w.execute(INSERT_FEE_PRICES_SQL, [height, bytes]);
}

/** Every row of {@link CHANGES_TABLE}, in height order. */
export async function selectChanges(read: Pick<ReadHandle, "query">): Promise<ChangeRow[]> {
  const rows = await read.query(SELECT_CHANGES_SQL);
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    globalTtl: BigInt(row.global_ttl as string),
    shieldedRootTtl: BigInt(row.shielded_root_ttl as string),
    nightDustRatio: BigInt(row.night_dust_ratio as string),
    generationDecayRate: BigInt(row.generation_decay_rate as string),
    dustGracePeriodSeconds: BigInt(row.dust_grace_period as string),
    parameters: Uint8Array.from(row.parameters as Uint8Array),
    feePricesOffset: Number(row.fee_prices_offset),
  }));
}

/** The fee prices in force at `height`: those of the last row at or below it, or null when no row is. */
export async function selectFeePrices(read: Pick<ReadHandle, "query">, height: bigint): Promise<Uint8Array | null> {
  const [row] = await read.query(SELECT_FEE_PRICES_SQL, [height]);
  return row === undefined ? null : Uint8Array.from(row.fee_prices as Uint8Array);
}
