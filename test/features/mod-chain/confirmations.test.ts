import { expect, it } from "vitest";
import { confirmationMessages } from "../../../src/features/mod-confirmations/mod-confirmations.js";

it("addresses a merged transaction by each identifier, preserving partial outcomes", () => {
  const tx = { index: 3, hash: new Uint8Array(32), outcome: "partial" as const,
    identifiers: [Uint8Array.of(7), Uint8Array.of(2), Uint8Array.of(7)] };
  const messages = [...confirmationMessages([tx, { ...tx, identifiers: [] }])];
  expect(messages).toEqual(["0x07", "0x02"].map(identifier => ({
    identifier, hash: "0x" + "00".repeat(32), txIndex: 3, outcome: "partial",
  })));
});
