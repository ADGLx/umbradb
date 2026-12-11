import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SourcedHolding } from "../../../src/features/confidential-holdings/hub.js";
import { amountsOf, metadataOf, SeenTokens, tokenAddress } from "../../../src/features/holdings-evm-rpc/tokens.js";

const COLOR = "12".repeat(32);

const holding = (asset: string, amount: bigint, kind: SourcedHolding["kind"] = "shielded", metadata: SourcedHolding["metadata"] = null): SourcedHolding => ({
  source: "fake",
  asset,
  contract: "0x00",
  kind,
  amount,
  confidence: "exact",
  parts: {},
  metadata,
});

describe("the tokens a session shows", () => {
  it("puts each asset at the last 20 bytes of its domain-separated hash", () => {
    const asset = `shielded:0x${COLOR}`;
    const digest = createHash("sha256").update(`umbradb:holdings-evm-rpc:token:v1${asset}`).digest("hex");
    expect(tokenAddress(asset)).toBe(`0x${digest.slice(24)}`);
    expect(tokenAddress(asset)).not.toBe(tokenAddress(`shielded:0x${"34".repeat(32)}`));
    expect(tokenAddress(asset)).not.toBe(tokenAddress(`unshielded:0x${COLOR}`));
  });

  it("takes the source's metadata, NIGHT's for the unshielded zero color, and otherwise a placeholder a wallet accepts", () => {
    const own = { name: "UniPlay", symbol: "UP", decimals: 6 };
    expect(metadataOf(`shielded:0x${COLOR}`, own)).toEqual(own);
    // Each field the source lacks comes from the placeholder.
    const placeholder = metadataOf(`shielded:0x${COLOR}`, null);
    expect(metadataOf(`shielded:0x${COLOR}`, { name: "Half", symbol: null, decimals: null })).toEqual({ ...placeholder, name: "Half" });
    expect(metadataOf(`unshielded:0x${"0".repeat(64)}`, null).symbol).toBe("NIGHT");
    expect(metadataOf(`shielded:0x${"0".repeat(64)}`, null).symbol).not.toBe("NIGHT");
    expect(metadataOf(`shielded:0x${COLOR}`, null)).toEqual({ name: "Shielded 12121212…1212", symbol: "S121212", decimals: 0 });
    expect(metadataOf(`unshielded:0x${COLOR}`, null)).toEqual({ name: "Unshielded 12121212…1212", symbol: "U121212", decimals: 0 });
    expect(metadataOf("oz-cft:0xab", null).name).toMatch(/^Token [0-9a-f]{8}…[0-9a-f]{4}$/);
    for (const asset of [`shielded:0x${COLOR}`, `unshielded:0x${COLOR}`, "oz-cft:0xab", "x"]) {
      const { symbol } = metadataOf(asset, null);
      expect(symbol.length).toBeGreaterThanOrEqual(2);
      expect(symbol.length).toBeLessThanOrEqual(11);
    }
  });

  it("sums the holdings that name one asset", () => {
    const amounts = amountsOf([holding("a", 5n), holding("a", 7n), holding("b", 1n)]);
    expect([...amounts]).toEqual([
      ["a", 12n],
      ["b", 1n],
    ]);
  });

  it("keeps a token once seen, with the metadata first seen, in asset order", () => {
    const seen = new SeenTokens();
    expect(seen.add([holding("b", 1n), holding("a", 1n)])).toBe(true);
    expect(seen.add([holding("b", 1n, "shielded", { name: "Later", symbol: "LT", decimals: 2 })])).toBe(false);
    expect(seen.all().map((t) => t.asset)).toEqual(["a", "b"]);
    expect(seen.get(tokenAddress("b"))?.metadata).toEqual(metadataOf("b", null));
    expect(seen.get(tokenAddress("c"))).toBeUndefined();
  });
});
