import { describe, expect, it } from "vitest";
import type { ReadHandle } from "../../../src/db/api.js";
import { HoldingsHub } from "../../../src/features/confidential-holdings/hub.js";
import { defineHoldingsSource, type Holding, HoldingsRefusal } from "../../../src/features/confidential-holdings/source.js";
import type { LedgerToken } from "../../../src/features/token-metadata-lookup/lookup.js";
import { fakeSource } from "./fake-source.js";

const READ = {} as ReadHandle;
const LIMITS = { maxSessions: 2, maxCredentials: 2, cacheIdleSeconds: 60, maxCachedAccounts: 3 };

function hub(now: () => number = () => 0, limits = LIMITS) {
  const h = new HoldingsHub(limits, now);
  const fake = fakeSource();
  h.register(fake);
  h.register(fakeSource("other"));
  return Object.assign(h, { fake });
}

const refusal = async (work: Promise<unknown>) => {
  const error = await work.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HoldingsRefusal);
  return error as HoldingsRefusal;
};

describe("the holdings hub", () => {
  it("opens a session, reads each source's holdings with the account it opened, and closes it", async () => {
    const h = hub();
    const { token } = await h.open([{ source: "fake", credential: "a" }, { source: "other", credential: "b" }], READ, 10n);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await h.holdings(token, READ, 10n)).map((x) => [x.source, x.asset, x.amount])).toEqual([
      ["fake", "fake:a", 11n],
      ["other", "other:b", 11n],
    ]);
    expect((await h.holdings(token, READ, 12n, "other")).map((x) => [x.asset, x.amount])).toEqual([["other:b", 14n]]);
    expect(h.close(token)).toBe(true);
    expect(h.close(token)).toBe(false);
    expect((await refusal(h.holdings(token, READ, 10n))).code).toBe("unknown-session");
  });

  it("refuses an unknown source, a credential its source does not read, or one it opens no account for, naming no secret", async () => {
    const h = hub();
    expect((await refusal(h.open([{ source: "nope", credential: "a" }], READ, 1n))).code).toBe("unknown-source");
    const invalid = await refusal(h.open([{ source: "fake", credential: "a" }, { source: "fake", credential: "bad" }], READ, 1n));
    expect([invalid.code, invalid.message]).toEqual(["invalid-credential", "credential 1 is not a fake credential"]);
    expect((await refusal(h.open([{ source: "fake", credential: "missing" }], READ, 1n))).code).toBe("no-account");
    expect((await refusal(h.open([], READ, 1n))).code).toBe("credential-count");
    const three = ["a", "b", "c"].map((credential) => ({ source: "fake", credential }));
    expect((await refusal(h.open(three, READ, 1n))).code).toBe("credential-count");
    expect(h.size).toBe(0);
  });

  it("keeps a session open however long it is unused, dropping only its accounts' caches", async () => {
    let now = 0;
    const h = hub(() => now);
    const used = await h.open([{ source: "fake", credential: "a" }], READ, 1n);
    const idle = await h.open([{ source: "fake", credential: "b" }], READ, 1n);
    now = 50_000;
    await h.holdings(used.token, READ, 1n);
    now = 100_000;
    await h.holdings(used.token, READ, 1n);
    // b's cache went unused for over cacheIdleSeconds; a's was used 50 seconds ago.
    expect([h.cachedAccounts, h.fake.counts.built]).toEqual([1, 2]);
    now = 365 * 86_400_000;
    expect((await h.holdings(idle.token, READ, 1n)).map((x) => [x.asset, x.amount])).toEqual([["fake:b", 2n]]);
    expect([h.size, h.cachedAccounts, h.fake.counts.built]).toEqual([2, 1, 3]);
  });

  it("drops the least recently used caches past maxCachedAccounts, carrying each account's own state on", async () => {
    let now = 0;
    const h = hub(() => now, { ...LIMITS, maxCachedAccounts: 1 });
    const a = await h.open([{ source: "fake", credential: "a" }], READ, 1n);
    now = 1;
    const b = await h.open([{ source: "fake", credential: "b" }], READ, 1n);
    expect([h.cachedAccounts, h.fake.counts.built]).toEqual([1, 2]);
    await h.holdings(b.token, READ, 1n);
    expect(h.fake.counts.built).toBe(2);
    // a's cache was dropped: it is rebuilt, and the account's read count carries on.
    expect((await h.holdings(a.token, READ, 1n)).map((x) => x.amount)).toEqual([2n]);
    expect((await h.holdings(a.token, READ, 1n)).map((x) => x.amount)).toEqual([3n]);
    expect([h.cachedAccounts, h.fake.counts.built]).toEqual([1, 3]);
  });

  it("keeps what a registered frontend attaches with each session, until it closes", async () => {
    const h = hub();
    const kind = { name: "frontend", encode: (n: number) => Uint8Array.of(n), decode: (b: Uint8Array) => b[0] as number };
    h.registerAttachment(kind);
    const [first, second] = [await h.open([{ source: "fake", credential: "a" }], READ, 1n), await h.open([{ source: "fake", credential: "b" }], READ, 1n)];
    h.attach(first.token, kind, 1);
    expect(h.attachment(first.token, kind)).toBe(1);
    expect(h.attachment(second.token, kind)).toBeUndefined();
    expect(() => h.attach(first.token, { ...kind }, 2)).toThrow("not registered");
    h.close(first.token);
    expect((await refusal(Promise.resolve().then(() => h.attachment(first.token, kind)))).code).toBe("unknown-session");
  });

  it("takes attachment kinds until the first request, each once", async () => {
    const h = hub();
    const kind = { name: "frontend", encode: () => new Uint8Array(), decode: () => null };
    h.registerAttachment(kind);
    expect(() => h.registerAttachment({ ...kind })).toThrow("registered twice");
    h.sources();
    expect(() => h.registerAttachment({ ...kind, name: "late" })).toThrow("after the first request");
  });

  it("refuses a session past maxSessions until one closes", async () => {
    let now = 0;
    const h = hub(() => now);
    const first = await h.open([{ source: "fake", credential: "a" }], READ, 1n);
    await h.open([{ source: "fake", credential: "b" }], READ, 1n);
    now = 365 * 86_400_000;
    const full = await refusal(h.open([{ source: "fake", credential: "c" }], READ, 1n));
    expect([full.kind, full.code]).toEqual(["resource-exhausted", "sessions-full"]);
    h.close(first.token);
    await h.open([{ source: "fake", credential: "c" }], READ, 1n);
    expect(h.size).toBe(2);
  });

  it("takes sources until the first request, each once, by a name of lowercase letters, digits and hyphens", () => {
    const h = new HoldingsHub(LIMITS);
    h.register(fakeSource("oz-cft"));
    expect(() => h.register(fakeSource("oz-cft"))).toThrow("registered twice");
    expect(() => h.register(fakeSource("Bad_Name"))).toThrow("lowercase letters");
    expect(h.sources()).toEqual(["oz-cft"]);
    expect(() => h.register(fakeSource("late"))).toThrow("after the first request");
  });
});

describe("the hub's metadata lookup", () => {
  const color = (byte: number) => `0x${byte.toString(16).padStart(2, "0").repeat(32)}`;
  const own = { name: "Own", symbol: "OWN", decimals: 2 };
  const holdings: Holding[] = [
    { asset: `shielded:${color(1)}`, contract: "0x00", kind: "shielded", amount: 1n, confidence: "exact", parts: {}, metadata: null },
    { asset: `unshielded:${color(1)}`, contract: "0x00", kind: "unshielded", amount: 2n, confidence: "lower-bound", parts: {}, metadata: null },
    { asset: `shielded:${color(2)}`, contract: "0x00", kind: "shielded", amount: 3n, confidence: "exact", parts: {}, metadata: own },
    { asset: `shielded:${color(3)}`, contract: "0x00", kind: "shielded", amount: 4n, confidence: "exact", parts: {}, metadata: null },
    { asset: `shielded:${color(4)}`, contract: "0x00", kind: "shielded", amount: 5n, confidence: "exact", parts: {}, metadata: null },
    { asset: `shielded:${color(5)}`, contract: "0x00", kind: "shielded", amount: 7n, confidence: "exact", parts: {}, metadata: { name: "Mine", symbol: null, decimals: null } },
    { asset: "other:x", contract: "0x00", kind: "confidential", amount: 6n, confidence: "exact", parts: {}, metadata: null },
  ];
  const ledger = defineHoldingsSource<string, null, null>({
    name: "ledger",
    parseCredential: (c) => (typeof c === "string" ? c : null),
    open: async () => ({ account: null, cache: null }),
    holdings: async () => ({ account: null, cache: null, holdings }),
  });

  it("fills each ledger token's metadata fields its source left null, asking once per asset", async () => {
    const asked: LedgerToken[][] = [];
    const h = new HoldingsHub(LIMITS);
    h.register(ledger);
    h.useMetadata(async (_read, tokens) => {
      asked.push([...tokens]);
      return tokens.map(({ color: c, kind }) => {
        if (c[0] === 1 && kind === 1) return { name: "Acme", symbol: "ACM", decimals: 6n };
        if (c[0] === 1) return { name: "Acme U", symbol: null, decimals: 6n };
        if (c[0] === 3) return { name: "Wide", symbol: "WD", decimals: 300n };
        if (c[0] === 5) return { name: "Theirs", symbol: "TH", decimals: 4n };
        return null;
      });
    });
    const { token } = await h.open([{ source: "ledger", credential: "a" }], READ, 1n);
    const read = await h.holdings(token, READ, 1n);
    expect(read.map((x) => [x.asset, x.metadata])).toEqual([
      [`shielded:${color(1)}`, { name: "Acme", symbol: "ACM", decimals: 6 }],
      [`unshielded:${color(1)}`, { name: "Acme U", symbol: null, decimals: 6 }],
      [`shielded:${color(2)}`, own],
      // Decimals past a uint8 are left out.
      [`shielded:${color(3)}`, { name: "Wide", symbol: "WD", decimals: null }],
      [`shielded:${color(4)}`, null],
      // The source's own field wins.
      [`shielded:${color(5)}`, { name: "Mine", symbol: "TH", decimals: 4 }],
      ["other:x", null],
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.map((t) => [t.color[0], t.kind])).toEqual([
      [1, 1],
      [1, 2],
      [3, 1],
      [4, 1],
      [5, 1],
    ]);
  });

  it("leaves holdings as their sources gave them without a lookup, and takes one only before the first request", async () => {
    const h = new HoldingsHub(LIMITS);
    h.register(ledger);
    const { token } = await h.open([{ source: "ledger", credential: "a" }], READ, 1n);
    expect((await h.holdings(token, READ, 1n)).map((x) => x.metadata)).toEqual(holdings.map((x) => x.metadata));
    expect(() => h.useMetadata(async () => [])).toThrow("after the first request");
  });
});
