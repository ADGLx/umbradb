/**
 * What `holdings-evm-rpc` keeps with a session: the bound EVM address and the tokens shown, kept as JSON; and the last
 * holdings read, a cache the codec leaves out.
 */

import { z } from "zod";
import type { HoldingsAttachment, SourcedHolding } from "../confidential-holdings/hub.js";
import { SeenTokens } from "./tokens.js";

export interface Attached {
  /** The EVM address `balanceOf` answers for, 20 bytes; null until the session is bound. */
  holder: Uint8Array | null;
  readonly seen: SeenTokens;
  /** The last holdings read, reused by the next read at its height. Not kept. */
  last: { readonly height: bigint; readonly holdings: readonly SourcedHolding[] } | null;
}

const HEX20 = /^0x[0-9a-f]{40}$/;

const stored = z.strictObject({
  holder: z.string().regex(HEX20).nullable(),
  tokens: z.array(
    z.strictObject({
      address: z.string().regex(HEX20),
      asset: z.string(),
      metadata: z.strictObject({ name: z.string(), symbol: z.string(), decimals: z.int().min(0) }),
    }),
  ),
});

/** The attachment kind, named after the module. */
export function evmAttachment(name: string): HoldingsAttachment<Attached> {
  return {
    name,
    encode: ({ holder, seen }) =>
      new TextEncoder().encode(JSON.stringify({ holder: holder === null ? null : `0x${Buffer.from(holder).toString("hex")}`, tokens: seen.all() })),
    decode(bytes) {
      const { holder, tokens } = stored.parse(JSON.parse(new TextDecoder().decode(bytes)));
      return { holder: holder === null ? null : new Uint8Array(Buffer.from(holder.slice(2), "hex")), seen: new SeenTokens(tokens), last: null };
    },
  };
}
