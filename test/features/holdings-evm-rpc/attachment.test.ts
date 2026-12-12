import { describe, expect, it } from "vitest";
import type { SourcedHolding } from "../../../src/features/confidential-holdings/hub.js";
import { evmAttachment } from "../../../src/features/holdings-evm-rpc/attachment.js";
import { SeenTokens } from "../../../src/features/holdings-evm-rpc/tokens.js";

const holding = (asset: string): SourcedHolding => ({
  source: "fake",
  asset,
  contract: "0x00",
  kind: "shielded",
  amount: 1n,
  confidence: "exact",
  parts: {},
  metadata: asset === "b" ? { name: "Bee", symbol: "BEE", decimals: 3 } : null,
});

describe("the EVM attachment's codec", () => {
  const kind = evmAttachment("holdings-evm-rpc");

  it("keeps the bound address and the tokens shown, and leaves the last read out", () => {
    const seen = new SeenTokens();
    seen.add([holding("a"), holding("b")]);
    const holder = new Uint8Array(20).fill(0xcd);
    const decoded = kind.decode(kind.encode({ holder, seen, last: { height: 5n, holdings: [holding("a")] } }));
    expect(decoded.holder).toEqual(holder);
    expect(decoded.seen.all()).toEqual(seen.all());
    expect(decoded.last).toBeNull();
    expect(kind.decode(kind.encode({ holder: null, seen: new SeenTokens(), last: null }))).toEqual({ holder: null, seen: new SeenTokens(), last: null });
  });

  it("refuses bytes that are not what it encodes", () => {
    for (const text of ["{", "{}", JSON.stringify({ holder: "0x12", tokens: [] }), JSON.stringify({ holder: null, tokens: [{ address: "0x00" }] })]) {
      expect(() => kind.decode(new TextEncoder().encode(text))).toThrow();
    }
  });
});
