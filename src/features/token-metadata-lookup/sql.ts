/**
 * The SQL of the `token-metadata-lookup` item: its read of `token-metadata`'s `fields` table.
 */

import type { ReadHandle } from "../../db/api.js";
import { TOKEN_METADATA_SCHEMA } from "../token-metadata/schema.js";

/**
 * The usable fields among the keys `$3` of the tokens `$1` (ids) and `$2` (kinds), each row with `n`, the token's place
 * in the list from 1.
 */
const LOOKUP_SQL = `SELECT i.n::int AS n, f.key, f.val_type::int AS val_type, f.value, f.uint_value::text AS uint_value
  FROM unnest($1::bytea[], $2::int[]) WITH ORDINALITY AS i(id, k, n)
  JOIN ${TOKEN_METADATA_SCHEMA}.fields f ON f.token_id = i.id AND f.kind = i.k
  WHERE f.usable AND f.key = ANY($3::bytea[])`;

/**
 * The usable fields with a key among `keys` of the tokens `ids` and `kinds` (the same length, in step): `n` (the
 * token's place, from 1), `key`, `val_type`, `value` and `uint_value` (as text). Takes any handle that reads.
 */
export function usableFieldRows(
  read: Pick<ReadHandle, "query">,
  ids: readonly Uint8Array[],
  kinds: readonly number[],
  keys: readonly Uint8Array[],
): Promise<Record<string, unknown>[]> {
  return read.query(LOOKUP_SQL, [ids, kinds, keys]);
}
