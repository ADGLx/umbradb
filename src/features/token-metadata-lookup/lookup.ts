/**
 * The `token-metadata-lookup` process item `token-metadata` publishes: the current usable `name`, `symbol` and
 * `decimals` of ledger tokens, for modules that want the data without reading its tables. Serving code: it cuts names
 * and symbols with `Intl`, so it lives outside the module's write path (`test/features/token-metadata/intl.test.ts`).
 */

import type { ReadHandle } from "../../db/api.js";
import { decodeUtf8 } from "../token-metadata/codec/values.js";
import { COMMON_KEY_HEX, lengthLimited } from "../token-metadata/rules.js";
import { TOKEN_METADATA_SCHEMA } from "../token-metadata/schema.js";

/** The process item `token-metadata` publishes: a {@link TokenMetadataLookup}. */
export const TOKEN_METADATA_LOOKUP_ITEM = "token-metadata-lookup";

/** A ledger token: its color and its kind, 1 shielded or 2 unshielded. */
export interface LedgerToken {
  readonly color: Uint8Array;
  readonly kind: 1 | 2;
}

/** A token's usable common fields, each null when it has none. */
export interface CommonFields {
  readonly name: string | null;
  readonly symbol: string | null;
  readonly decimals: bigint | null;
}

/** Each token's fields, in the order given; null for a token with none usable. Reads the committed height. */
export type TokenMetadataLookup = (read: ReadHandle, tokens: readonly LedgerToken[]) => Promise<(CommonFields | null)[]>;

const KEYS = [COMMON_KEY_HEX.name, COMMON_KEY_HEX.symbol, COMMON_KEY_HEX.decimals];

const LOOKUP_SQL = `SELECT i.n::int AS n, f.key, f.val_type::int AS val_type, f.value, f.uint_value::text AS uint_value
  FROM unnest($1::bytea[], $2::int[]) WITH ORDINALITY AS i(id, k, n)
  JOIN ${TOKEN_METADATA_SCHEMA}.fields f ON f.token_id = i.id AND f.kind = i.k
  WHERE f.usable AND f.key = ANY($3::bytea[])`;

export const lookupTokenMetadata: TokenMetadataLookup = async (read, tokens) => {
  const out: ({ -readonly [K in keyof CommonFields]: CommonFields[K] } | null)[] = tokens.map(() => null);
  if (tokens.length === 0) return out;
  const rows = await read.query(LOOKUP_SQL, [
    tokens.map((t) => Buffer.from(t.color)),
    tokens.map((t) => t.kind),
    KEYS.map((k) => Buffer.from(k, "hex")),
  ]);
  for (const row of rows) {
    const index = (row.n as number) - 1;
    const key = Buffer.from(row.key as Uint8Array).toString("hex");
    const fields = (out[index] ??= { name: null, symbol: null, decimals: null });
    if (key === COMMON_KEY_HEX.decimals) fields.decimals = BigInt(row.uint_value as string);
    else fields[key === COMMON_KEY_HEX.name ? "name" : "symbol"] = decodeUtf8(lengthLimited(key, row.val_type as number, row.value as Uint8Array)) ?? null;
  }
  return out;
};
