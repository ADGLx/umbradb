/**
 * The SQL of `core-unshielded` (`./core-unshielded.ts`): its table, its migration, and the statements of a block's
 * write.
 *
 * **The table** `core_unshielded.outputs (intent_hash, output_no)` has one row per unshielded output the chain created,
 * spent or not. A row is inserted when its output is created and given `spent_height` and `spent_tx_index` when it is
 * spent; no row is deleted.
 * - `intent_hash`, `output_no`: the output's identity, as the ledger's unspent set names it;
 * - `owner`: the owner's address, 32 bytes; `token_type`: 32 bytes, NIGHT being 32 zero bytes; `value`: a `u128`;
 * - `height`, `tx_index`: the block and the transaction that created it; `seq`: its number among the outputs that
 *   transaction created, so `(height, tx_index, seq)` is creation order;
 * - `spent_height`, `spent_tx_index`: the block and the transaction that spent it, both null while unspent.
 *
 * `tx_index` and `spent_tx_index` are positions, `integer` like the other core tables' positions: the writer passes
 * each through `checkedPosition` (`../positions.ts`), so a transaction index outside 0 to 2^31 − 1 stops the block with
 * `position-out-of-range`, naming the column, before the statement that would store it is sent.
 *
 * It is not partitioned by height: its key is the output, which is unique across the chain, and a spend updates a row
 * of any earlier height. Its two indexes serve reads by owner: every output in creation order, and the spent ones by
 * where they were spent.
 */

import type { BlockWriteHandle, ReadHandle } from "../../db/api.js";
import { checkedPositions } from "../positions.js";

/** One row per unshielded output. */
export const OUTPUTS_TABLE = "core_unshielded.outputs";

/** 2^128: a value is below it. */
const U128_LIMIT = "340282366920938463463374607431768211456";

/** `core-unshielded`'s migrations: applied once, recorded under `core-unshielded`, never changed. */
export const UNSHIELDED_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${OUTPUTS_TABLE} (
  intent_hash bytea NOT NULL CHECK (octet_length(intent_hash) = 32),
  output_no integer NOT NULL CHECK (output_no >= 0),
  owner bytea NOT NULL CHECK (octet_length(owner) = 32),
  token_type bytea NOT NULL CHECK (octet_length(token_type) = 32),
  value numeric NOT NULL CHECK (value >= 0 AND value < ${U128_LIMIT}),
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  seq integer NOT NULL CHECK (seq >= 0),
  spent_height bigint CHECK (spent_height >= height),
  spent_tx_index integer CHECK (spent_tx_index >= 0),
  CHECK ((spent_height IS NULL) = (spent_tx_index IS NULL)),
  PRIMARY KEY (intent_hash, output_no)
);
CREATE INDEX ON ${OUTPUTS_TABLE} (owner, height, tx_index, seq);
CREATE INDEX ON ${OUTPUTS_TABLE} (owner, spent_height, spent_tx_index) WHERE spent_height IS NOT NULL;`,
  },
]);

/** An output a block created, as its row is written. */
export interface CreatedRow {
  readonly intentHash: Uint8Array;
  readonly outputNo: number;
  readonly owner: Uint8Array;
  readonly tokenType: Uint8Array;
  readonly value: bigint;
  readonly txIndex: number;
  readonly seq: number;
}

/** A spend a block made: the output it names, field by field, and the transaction that made it. */
export interface SpentRow {
  readonly intentHash: Uint8Array;
  readonly outputNo: number;
  readonly owner: Uint8Array;
  readonly tokenType: Uint8Array;
  readonly value: bigint;
  readonly txIndex: number;
}

// A key stored already is left as it is and not counted, so the caller sees it in the count.
const INSERT_SQL = `INSERT INTO ${OUTPUTS_TABLE} (intent_hash, output_no, owner, token_type, value, height, tx_index, seq)
  SELECT r.intent_hash, r.output_no, r.owner, r.token_type, r.value, $1::bigint, r.tx_index, r.seq
  FROM unnest($2::bytea[], $3::integer[], $4::bytea[], $5::bytea[], $6::numeric[], $7::integer[], $8::integer[])
    AS r (intent_hash, output_no, owner, token_type, value, tx_index, seq)
  ON CONFLICT (intent_hash, output_no) DO NOTHING`;

/** Inserts `rows`, block `height`'s created outputs, in one statement, and returns how many it inserted. */
export function insertOutputs(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly CreatedRow[]): Promise<number> {
  return w.execute(INSERT_SQL, [
    height,
    rows.map((row) => row.intentHash),
    rows.map((row) => row.outputNo),
    rows.map((row) => row.owner),
    rows.map((row) => row.tokenType),
    rows.map((row) => row.value),
    checkedPositions(`${OUTPUTS_TABLE}.tx_index`, rows.map((row) => row.txIndex)),
    rows.map((row) => row.seq),
  ]);
}

// A spend marks the one unspent row that is its output in every field.
const SPEND_SQL = `UPDATE ${OUTPUTS_TABLE} o
   SET spent_height = $1::bigint, spent_tx_index = s.tx_index
  FROM unnest($2::bytea[], $3::integer[], $4::bytea[], $5::bytea[], $6::numeric[], $7::integer[])
       AS s (intent_hash, output_no, owner, token_type, value, tx_index)
 WHERE o.intent_hash = s.intent_hash AND o.output_no = s.output_no
   AND o.owner = s.owner AND o.token_type = s.token_type AND o.value = s.value
   AND o.spent_height IS NULL`;

const spendParams = (height: bigint, rows: readonly SpentRow[]): unknown[] => [
  height,
  rows.map((row) => row.intentHash),
  rows.map((row) => row.outputNo),
  rows.map((row) => row.owner),
  rows.map((row) => row.tokenType),
  rows.map((row) => row.value),
  checkedPositions(`${OUTPUTS_TABLE}.spent_tx_index`, rows.map((row) => row.txIndex)),
];

/** Marks `rows`, block `height`'s spends, in one statement, and returns how many rows it marked. */
export function markSpent(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly SpentRow[]): Promise<number> {
  return w.execute(SPEND_SQL, spendParams(height, rows));
}

/** A key of the block's created outputs that an earlier block stored, and that block's height. */
export interface StoredBefore {
  readonly intentHash: Uint8Array;
  readonly outputNo: number;
  readonly height: bigint;
}

const STORED_BEFORE_SQL = `SELECT o.intent_hash, o.output_no, o.height::text AS height
  FROM ${OUTPUTS_TABLE} o
  JOIN unnest($2::bytea[], $3::integer[]) AS r (intent_hash, output_no)
    ON o.intent_hash = r.intent_hash AND o.output_no = r.output_no
 WHERE o.height < $1::bigint
 ORDER BY o.intent_hash, o.output_no LIMIT 1`;

/** The first of `rows`' keys, in key order, that a block below `height` stored; undefined when none is. */
export async function storedBefore(read: Pick<ReadHandle, "query">, height: bigint, rows: readonly CreatedRow[]): Promise<StoredBefore | undefined> {
  const [row] = await read.query(STORED_BEFORE_SQL, [height, rows.map((r) => r.intentHash), rows.map((r) => r.outputNo)]);
  if (row === undefined) return undefined;
  return { intentHash: row.intent_hash as Uint8Array, outputNo: Number(row.output_no), height: BigInt(row.height as string) };
}

/** A spend the block's marking left out, and what the table holds under its key. */
export interface UnmatchedSpend {
  /** The spend's place among the spends given. */
  readonly at: number;
  /** Null when the table has no row with the spend's key. */
  readonly stored: {
    readonly height: bigint;
    readonly spentHeight: bigint | null;
    /** Whether the row's owner, token type and value are the spend's. */
    readonly sameFields: boolean;
  } | null;
}

// After the marking: a spend is unmatched when its key has no row, a row of other fields, or a row another block spent.
const UNMATCHED_SQL = `SELECT s.at, o.height::text AS height, o.spent_height::text AS spent_height,
       (o.owner = s.owner AND o.token_type = s.token_type AND o.value = s.value) AS same_fields
  FROM unnest($2::bytea[], $3::integer[], $4::bytea[], $5::bytea[], $6::numeric[], $7::integer[])
       WITH ORDINALITY AS s (intent_hash, output_no, owner, token_type, value, tx_index, at)
  LEFT JOIN ${OUTPUTS_TABLE} o ON o.intent_hash = s.intent_hash AND o.output_no = s.output_no
 WHERE o.intent_hash IS NULL
    OR o.spent_height IS DISTINCT FROM $1::bigint
    OR NOT (o.owner = s.owner AND o.token_type = s.token_type AND o.value = s.value)
 ORDER BY s.at LIMIT 1`;

/** The first of `rows`, block `height`'s spends, that {@link markSpent} left out; undefined when it marked each. */
export async function unmatchedSpend(read: Pick<ReadHandle, "query">, height: bigint, rows: readonly SpentRow[]): Promise<UnmatchedSpend | undefined> {
  const [row] = await read.query(UNMATCHED_SQL, spendParams(height, rows));
  if (row === undefined) return undefined;
  return {
    at: Number(row.at) - 1,
    stored:
      row.height === null || row.height === undefined
        ? null
        : {
            height: BigInt(row.height as string),
            spentHeight: row.spent_height === null || row.spent_height === undefined ? null : BigInt(row.spent_height as string),
            sameFields: row.same_fields === true,
          },
  };
}
