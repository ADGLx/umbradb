import { defineHoldingsSource, HoldingsRefusal } from "../../../src/features/confidential-holdings/source.js";

/**
 * A source whose credential is a string naming its account. Each read counts up in the account; each cache counts its
 * reads, and `built` counts the caches made, so a test sees when the hub dropped one.
 */
export function fakeSource(name = "fake") {
  const counts = { built: 0 };
  const source = defineHoldingsSource<string, { id: string; reads: number }, { reads: number }>({
    name,
    parseCredential: (credential) => (typeof credential === "string" && credential !== "bad" ? credential : null),
    async open(id) {
      if (id === "missing") throw new HoldingsRefusal("not-found", "no-account", `no account ${id}`);
      counts.built++;
      return { account: { id, reads: 0 }, cache: { reads: 0 } };
    },
    encodeAccount: ({ id, reads }) => ({ id, reads }),
    decodeAccount: (stored) => stored as { id: string; reads: number },
    async holdings(account, cache, _read, height) {
      if (cache === undefined) counts.built++;
      const next = { id: account.id, reads: account.reads + 1 };
      return {
        account: next,
        cache: { reads: (cache?.reads ?? 0) + 1 },
        holdings: [
          {
            asset: `${name}:${account.id}`,
            contract: "0x00",
            kind: "confidential",
            amount: height + BigInt(next.reads),
            confidence: "exact",
            parts: {},
            metadata: null,
          },
        ],
      };
    },
  });
  return Object.assign(source, { counts });
}
