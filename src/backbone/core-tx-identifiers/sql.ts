/**
 * The SQL of `core-tx-identifiers` (`./core-tx-identifiers.ts`): its table, its migration, and the statement it writes
 * each block's rows with.
 *
 * **The table** `core_tx_identifiers.identifiers (height, tx_index, seq) → identifier` has one row per identifier of a
 * stored transaction, `seq` its place in the ledger's list, and an index on `identifier`, not unique: a transaction
 * merged with another keeps its identifiers, so one may be stored at two heights. It is append-only.
 */

import { checkedPositions } from "../positions.js";
import type { BlockWriteHandle } from "../../db/api.js";

/** Its table: one row per identifier. */
export const IDENTIFIERS_TABLE = "core_tx_identifiers.identifiers";

/** `core-tx-identifiers`' migrations: applied once, recorded under `core-tx-identifiers`, never changed. */
export const TX_IDENTIFIERS_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${IDENTIFIERS_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  seq integer NOT NULL CHECK (seq >= 0),
  identifier bytea NOT NULL CHECK (octet_length(identifier) > 0),
  PRIMARY KEY (height, tx_index, seq)
);
CREATE INDEX identifiers_identifier ON ${IDENTIFIERS_TABLE} (identifier);`,
  },
]);

/** One identifier of a block's transaction. */
export interface IdentifierRow {
  readonly txIndex: number;
  readonly seq: number;
  readonly identifier: Uint8Array;
}

const INSERT_SQL = `INSERT INTO ${IDENTIFIERS_TABLE} (height, tx_index, seq, identifier)
  SELECT $1::bigint, r.tx_index, r.seq, r.identifier
  FROM unnest($2::integer[], $3::integer[], $4::bytea[]) AS r (tx_index, seq, identifier)`;

/** Inserts `rows`, block `height`'s, in one statement. */
export async function insertIdentifierRows(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly IdentifierRow[]): Promise<void> {
  await w.execute(INSERT_SQL, [
    height,
    checkedPositions(`${IDENTIFIERS_TABLE}.tx_index`, rows.map((row) => row.txIndex)),
    checkedPositions(`${IDENTIFIERS_TABLE}.seq`, rows.map((row) => row.seq)),
    rows.map((row) => row.identifier),
  ]);
}
