/**
 * The `token-metadata-lookup` process item `token-metadata` publishes: the current usable `name`, `symbol` and
 * `decimals` of ledger tokens, for modules that want the data without reading its tables. Serving code: it cuts names
 * and symbols with `Intl`, so it lives outside the module's write path (`test/features/token-metadata/intl.test.ts`).
 */

import type { ReadHandle } from "../../db/api.js";
import { decodeUtf8 } from "../token-metadata/codec/values.js";
import { COMMON_KEY_HEX, lengthLimited } from "../token-metadata/rules.js";
import { usableFieldRows } from "./sql.js";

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

export const lookupTokenMetadata: TokenMetadataLookup = async (read, tokens) => {
  const out: ({ -readonly [K in keyof CommonFields]: CommonFields[K] } | null)[] = tokens.map(() => null);
  if (tokens.length === 0) return out;
  const rows = await usableFieldRows(
    read,
    tokens.map((t) => Buffer.from(t.color)),
    tokens.map((t) => t.kind),
    KEYS.map((k) => Buffer.from(k, "hex")),
  );
  for (const row of rows) {
    const index = (row.n as number) - 1;
    const key = Buffer.from(row.key as Uint8Array).toString("hex");
    const fields = (out[index] ??= { name: null, symbol: null, decimals: null });
    if (key === COMMON_KEY_HEX.decimals) fields.decimals = BigInt(row.uint_value as string);
    else fields[key === COMMON_KEY_HEX.name ? "name" : "symbol"] = decodeUtf8(lengthLimited(key, row.val_type as number, row.value as Uint8Array)) ?? null;
  }
  return out;
};
