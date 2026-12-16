/**
 * What a data source gives `confidential-holdings`: how it reads a credential, what it keeps for a session, and the
 * holdings it reads for one. The hub knows nothing of any standard; a source module registers one of these.
 */

import type { ReadHandle } from "../../db/api.js";

/** How an asset is held. */
export type HoldingKind = "confidential" | "shielded" | "unshielded";

/**
 * - `exact`: the amount is what is held.
 * - `lower-bound`: at least the amount is held; part could not be read (a search's bound, a public mirror).
 */
export type HoldingConfidence = "exact" | "lower-bound";

/** An asset's name, symbol and decimals, each null when unknown. */
export interface AssetMetadata {
  readonly name: string | null;
  readonly symbol: string | null;
  readonly decimals: number | null;
}

/** One asset a session's credential holds. */
export interface Holding {
  /** The asset, namespaced by the source: `oz-cft:0x<contract>`, `shielded:0x<color>`, `unshielded:0x<color>`. */
  readonly asset: string;
  /** The contract the holding is read from, `0x` and lowercase hex. */
  readonly contract: string;
  readonly kind: HoldingKind;
  /** In the asset's smallest unit. */
  readonly amount: bigint;
  readonly confidence: HoldingConfidence;
  /** The amount's parts, by the source's own names (`spendable`, `pending`); a part past reading is absent. */
  readonly parts: Readonly<Record<string, bigint>>;
  readonly metadata: AssetMetadata | null;
}

/** What a stored session is written in: a `bigint` goes as digits, and bytes as hex. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** What a source answers for an account. */
export interface SourceRead<Account, Cache> {
  readonly holdings: readonly Holding[];
  /** The account to keep from now on, which may carry what was read (the amounts last found). */
  readonly account: Account;
  readonly cache: Cache;
}

/**
 * A data source. `Credential` is a parsed credential. `Account` is what a session keeps for it for as long as the
 * session is open: small and durable, so that it can be stored, and enough to read the holdings with on its own.
 * `Cache` is working state that makes the next read cheaper; the hub drops it when it is unused or too many are kept,
 * and the source rebuilds it from the account.
 */
export interface HoldingsSource<Credential = unknown, Account = unknown, Cache = unknown> {
  /** Lowercase letters, digits and hyphens, unique among the sources: what a session request names. */
  readonly name: string;
  /** The credential from a session request's JSON, or null when it is not one. A secret: never echo or log it. */
  parseCredential(credential: unknown): Credential | null;
  /** The account the credential opens at `height`; throws a {@link HoldingsRefusal} when it opens none. */
  open(credential: Credential, read: ReadHandle, height: bigint): Promise<{ readonly account: Account; readonly cache: Cache }>;
  /** The account as a stored session keeps it, secrets included. */
  encodeAccount(account: Account): JsonValue;
  /** The account {@link encodeAccount} wrote, or null when the source no longer serves it. */
  decodeAccount(stored: JsonValue): Account | null;
  /** The account's holdings at `height`; `cache` is undefined when the hub dropped it. */
  holdings(account: Account, cache: Cache | undefined, read: ReadHandle, height: bigint): Promise<SourceRead<Account, Cache>>;
}

/** A source with its types erased, as the hub holds sources of every type together. */
export type AnyHoldingsSource = HoldingsSource<unknown, unknown, unknown>;

export const defineHoldingsSource = <Credential, Account, Cache>(source: HoldingsSource<Credential, Account, Cache>): AnyHoldingsSource =>
  source as AnyHoldingsSource;

/** Why a request is refused, for a frontend to tell the client. Its message never carries a credential. */
export class HoldingsRefusal extends Error {
  override readonly name = "HoldingsRefusal";
  constructor(
    readonly kind: "invalid-argument" | "not-found" | "resource-exhausted",
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
