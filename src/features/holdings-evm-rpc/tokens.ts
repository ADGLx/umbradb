/**
 * The ERC-20 tokens a session shows: one per asset its holdings name, at an address derived from the asset, its
 * amount the sum of the session's holdings of that asset.
 */

import { createHash } from "node:crypto";
import type { AssetMetadata } from "../confidential-holdings/source.js";
import type { SourcedHolding } from "../confidential-holdings/hub.js";

/** What a token's `name`, `symbol` and `decimals` answer. */
export interface TokenMetadata {
  readonly name: string;
  readonly symbol: string;
  readonly decimals: number;
}

/** A token: its address on the network, the hub's asset, and what `name`, `symbol` and `decimals` answer. */
export interface Token {
  /** 20 bytes as `0x`-prefixed lowercase hex. */
  readonly address: string;
  readonly asset: string;
  readonly metadata: TokenMetadata;
}

const ADDRESS_DOMAIN = "umbradb:holdings-evm-rpc:token:v1";

/** The token address of a hub asset: the last 20 bytes of `SHA-256(domain ‖ asset)`. */
export function tokenAddress(asset: string): string {
  const digest = createHash("sha256").update(ADDRESS_DOMAIN, "utf8").update(asset, "utf8").digest();
  return `0x${digest.subarray(12).toString("hex")}`;
}

const LEDGER_TOKEN = /^(shielded|unshielded):0x([0-9a-f]{64})$/;
const NIGHT = `unshielded:0x${"0".repeat(64)}`;

/**
 * The asset's metadata: each field its source's, else NIGHT's, else a placeholder from the asset that MetaMask accepts
 * (a symbol of 2 to 11 characters), naming a ledger token's form.
 */
export function metadataOf(asset: string, metadata: AssetMetadata | null): TokenMetadata {
  const fallback = placeholderOf(asset);
  return { name: metadata?.name ?? fallback.name, symbol: metadata?.symbol ?? fallback.symbol, decimals: metadata?.decimals ?? fallback.decimals };
}

function placeholderOf(asset: string): TokenMetadata {
  if (asset === NIGHT) return { name: "Night", symbol: "NIGHT", decimals: 6 };
  const [, form, color] = LEDGER_TOKEN.exec(asset) ?? [];
  const id = color ?? createHash("sha256").update(asset, "utf8").digest("hex");
  const short = `${id.slice(0, 8)}…${id.slice(-4)}`;
  if (form === undefined) return { name: `Token ${short}`, symbol: `M${id.slice(0, 6).toUpperCase()}`, decimals: 0 };
  const title = form === "shielded" ? "Shielded" : "Unshielded";
  return { name: `${title} ${short}`, symbol: `${form === "shielded" ? "S" : "U"}${id.slice(0, 6).toUpperCase()}`, decimals: 0 };
}

/** Each asset's amount, summed over the holdings that name it. */
export function amountsOf(holdings: readonly SourcedHolding[]): Map<string, bigint> {
  const amounts = new Map<string, bigint>();
  for (const holding of holdings) amounts.set(holding.asset, (amounts.get(holding.asset) ?? 0n) + holding.amount);
  return amounts;
}

/**
 * The tokens a session has shown, by address. A token stays once seen, so a wallet that watches it keeps reading it
 * (as 0) after the asset leaves the holdings.
 */
export class SeenTokens {
  readonly #byAddress = new Map<string, Token>();

  constructor(tokens: readonly Token[] = []) {
    for (const token of tokens) this.#byAddress.set(token.address, token);
  }

  /**
   * Adds the holdings' assets not seen yet, and says whether any was new; a later read keeps the metadata first seen,
   * which a wallet checks.
   */
  add(holdings: readonly SourcedHolding[]): boolean {
    const before = this.#byAddress.size;
    for (const holding of holdings) {
      const address = tokenAddress(holding.asset);
      if (!this.#byAddress.has(address)) this.#byAddress.set(address, { address, asset: holding.asset, metadata: metadataOf(holding.asset, holding.metadata) });
    }
    return this.#byAddress.size > before;
  }

  get(address: string): Token | undefined {
    return this.#byAddress.get(address);
  }

  all(): Token[] {
    return [...this.#byAddress.values()].sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0));
  }
}
