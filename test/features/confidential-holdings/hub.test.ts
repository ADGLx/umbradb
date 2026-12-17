import { describe, expect, it } from "vitest";
import type { ReadHandle, RequestWrites } from "../../../src/db/api.js";
import { HoldingsHub } from "../../../src/features/confidential-holdings/hub.js";
import type { SavedSession } from "../../../src/features/confidential-holdings/sessions-table.js";
import { defineHoldingsSource, type Holding, HoldingsRefusal, type JsonValue } from "../../../src/features/confidential-holdings/source.js";
import type { LedgerToken } from "../../../src/features/token-metadata-lookup/lookup.js";
import { fakeSource } from "./fake-source.js";

const READ = {} as ReadHandle;
const WRITES: RequestWrites = { queueWrite: () => {} };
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
    const { token } = await h.open([{ source: "fake", credential: "a" }, { source: "other", credential: "b" }], READ, 10n, WRITES);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await h.holdings(token, READ, 10n, WRITES)).map((x) => [x.source, x.asset, x.amount])).toEqual([
      ["fake", "fake:a", 11n],
      ["other", "other:b", 11n],
    ]);
    expect((await h.holdings(token, READ, 12n, WRITES, "other")).map((x) => [x.asset, x.amount])).toEqual([["other:b", 14n]]);
    expect(await h.close(token, READ, WRITES)).toBe(true);
    expect(await h.close(token, READ, WRITES)).toBe(false);
    expect((await refusal(h.holdings(token, READ, 10n, WRITES))).code).toBe("unknown-session");
  });

  it("refuses an unknown source, a credential its source does not read, or one it opens no account for, naming no secret", async () => {
    const h = hub();
    expect((await refusal(h.open([{ source: "nope", credential: "a" }], READ, 1n, WRITES))).code).toBe("unknown-source");
    const invalid = await refusal(h.open([{ source: "fake", credential: "a" }, { source: "fake", credential: "bad" }], READ, 1n, WRITES));
    expect([invalid.code, invalid.message]).toEqual(["invalid-credential", "credential 1 is not a fake credential"]);
    expect((await refusal(h.open([{ source: "fake", credential: "missing" }], READ, 1n, WRITES))).code).toBe("no-account");
    expect((await refusal(h.open([], READ, 1n, WRITES))).code).toBe("credential-count");
    const three = ["a", "b", "c"].map((credential) => ({ source: "fake", credential }));
    expect((await refusal(h.open(three, READ, 1n, WRITES))).code).toBe("credential-count");
    expect(h.size).toBe(0);
  });

  it("keeps a session open however long it is unused, dropping only its accounts' caches", async () => {
    let now = 0;
    const h = hub(() => now);
    const used = await h.open([{ source: "fake", credential: "a" }], READ, 1n, WRITES);
    const idle = await h.open([{ source: "fake", credential: "b" }], READ, 1n, WRITES);
    now = 50_000;
    await h.holdings(used.token, READ, 1n, WRITES);
    now = 100_000;
    await h.holdings(used.token, READ, 1n, WRITES);
    // b's cache went unused for over cacheIdleSeconds; a's was used 50 seconds ago.
    expect([h.cachedAccounts, h.fake.counts.built]).toEqual([1, 2]);
    now = 365 * 86_400_000;
    expect((await h.holdings(idle.token, READ, 1n, WRITES)).map((x) => [x.asset, x.amount])).toEqual([["fake:b", 2n]]);
    expect([h.size, h.cachedAccounts, h.fake.counts.built]).toEqual([2, 1, 3]);
  });

  it("drops the least recently used caches past maxCachedAccounts, carrying each account's own state on", async () => {
    let now = 0;
    const h = hub(() => now, { ...LIMITS, maxCachedAccounts: 1 });
    const a = await h.open([{ source: "fake", credential: "a" }], READ, 1n, WRITES);
    now = 1;
    const b = await h.open([{ source: "fake", credential: "b" }], READ, 1n, WRITES);
    expect([h.cachedAccounts, h.fake.counts.built]).toEqual([1, 2]);
    await h.holdings(b.token, READ, 1n, WRITES);
    expect(h.fake.counts.built).toBe(2);
    // a's cache was dropped: it is rebuilt, and the account's read count carries on.
    expect((await h.holdings(a.token, READ, 1n, WRITES)).map((x) => x.amount)).toEqual([2n]);
    expect((await h.holdings(a.token, READ, 1n, WRITES)).map((x) => x.amount)).toEqual([3n]);
    expect([h.cachedAccounts, h.fake.counts.built]).toEqual([1, 3]);
  });

  it("keeps what a registered frontend attaches with each session, until it closes", async () => {
    const h = hub();
    const kind = { name: "frontend", encode: (n: number) => ({ n }), decode: (stored: JsonValue) => (stored as { n: number }).n };
    h.registerAttachment(kind);
    const [first, second] = [await h.open([{ source: "fake", credential: "a" }], READ, 1n, WRITES), await h.open([{ source: "fake", credential: "b" }], READ, 1n, WRITES)];
    h.attach(first.token, kind, 1, WRITES);
    expect(h.attachment(first.token, kind)).toBe(1);
    expect(h.attachment(second.token, kind)).toBeUndefined();
    expect(() => h.attach(first.token, { ...kind }, 2, WRITES)).toThrow("not registered");
    await h.close(first.token, READ, WRITES);
    expect((await refusal(Promise.resolve().then(() => h.attachment(first.token, kind)))).code).toBe("unknown-session");
  });

  it("takes attachment kinds until the first request, each once", async () => {
    const h = hub();
    const kind = { name: "frontend", encode: () => null, decode: () => null };
    h.registerAttachment(kind);
    expect(() => h.registerAttachment({ ...kind })).toThrow("registered twice");
    h.sources();
    expect(() => h.registerAttachment({ ...kind, name: "late" })).toThrow("after the first request");
  });

  it("refuses a session past maxSessions until one closes", async () => {
    let now = 0;
    const h = hub(() => now);
    const first = await h.open([{ source: "fake", credential: "a" }], READ, 1n, WRITES);
    await h.open([{ source: "fake", credential: "b" }], READ, 1n, WRITES);
    now = 365 * 86_400_000;
    const full = await refusal(h.open([{ source: "fake", credential: "c" }], READ, 1n, WRITES));
    expect([full.kind, full.code]).toEqual(["resource-exhausted", "sessions-full"]);
    await h.close(first.token, READ, WRITES);
    await h.open([{ source: "fake", credential: "c" }], READ, 1n, WRITES);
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

describe("a hub that saves its sessions", () => {
  const KIND = { name: "frontend", encode: (n: number) => ({ n }), decode: (stored: JsonValue) => (stored as { n: number }).n };

  function saving(rows: readonly SavedSession[] = [], sources = ["fake"], kinds = [KIND], limits = LIMITS) {
    const h = new HoldingsHub(limits, () => 0, true);
    for (const name of sources) h.register(fakeSource(name));
    for (const kind of kinds) h.registerAttachment(kind);
    h.restore(rows);
    return h;
  }

  /** The sessions table as its functions keep it; `fail` drops the writes, as a transaction that failed. */
  function table() {
    const rows = new Map<string, SavedSession>();
    const log: string[] = [];
    const t = {
      fail: false,
      log,
      rows: () => [...rows.values()],
      read: { query: async (_sql: string, [key]: [Uint8Array]) => (rows.has(Buffer.from(key).toString("hex")) ? [{}] : []) } as unknown as ReadHandle,
      writes: {
        queueWrite(sql: string, params: readonly unknown[] = []) {
          if (t.fail) return;
          const name = /\.(\w+)\(/.exec(sql)?.[1] as string;
          const key = Buffer.from(params[0] as Uint8Array).toString("hex");
          log.push(name);
          if (name === "close_session") rows.delete(key);
          else rows.set(key, { key, version: params[1] as bigint, session: params[2] as string });
        },
      } satisfies RequestWrites,
    };
    return t;
  }

  it("takes sessions back with their accounts and attachments, and counts them before their first use", async () => {
    const t = table();
    const h = saving();
    const { token } = await h.open([{ source: "fake", credential: "a" }], READ, 1n, t.writes);
    await h.holdings(token, READ, 1n, t.writes);
    h.attach(token, KIND, 7, t.writes);

    const next = saving(t.rows(), ["fake"], [KIND], { ...LIMITS, maxSessions: 1 });
    expect(next.size).toBe(1);
    expect((await refusal(next.open([{ source: "fake", credential: "b" }], READ, 1n, t.writes))).code).toBe("sessions-full");
    expect(next.attachment(token, KIND)).toBe(7);
    // The account's read count carries on.
    expect((await next.holdings(token, READ, 1n, t.writes)).map((x) => x.amount)).toEqual([3n]);
    expect(next.size).toBe(1);
  });

  it("inserts a session once and gives each later change a higher version, over a restart too", async () => {
    const t = table();
    const h = saving();
    const { token } = await h.open([{ source: "fake", credential: "a" }], READ, 1n, t.writes);
    const version = () => t.rows()[0]?.version as bigint;
    const opened = version();
    h.attach(token, KIND, 1, t.writes);
    const attached = version();
    saving(t.rows()).attach(token, KIND, 2, t.writes);
    expect(t.log).toEqual(["open_session", "save_session", "save_session"]);
    expect([attached > opened, version() > attached]).toEqual([true, true]);
  });

  it("deletes a closed session's row, used since the start or not, and again when the delete failed", async () => {
    for (const use of [false, true]) {
      const t = table();
      const { token } = await saving().open([{ source: "fake", credential: "a" }], READ, 1n, t.writes);
      const h = saving(t.rows());
      if (use) h.attachment(token, KIND);
      t.fail = true;
      expect(await h.close(token, t.read, t.writes)).toBe(true);
      expect((await refusal(h.holdings(token, READ, 1n, t.writes))).code).toBe("unknown-session");
      t.fail = false;
      expect(await h.close(token, t.read, t.writes)).toBe(true);
      expect(t.rows()).toEqual([]);
      expect(await h.close(token, t.read, t.writes)).toBe(false);
    }
  });

  it("does not open a session whose source no longer runs, and keeps an attachment whose frontend does not", async () => {
    const t = table();
    const h = saving();
    const { token } = await h.open([{ source: "fake", credential: "a" }], READ, 1n, t.writes);
    h.attach(token, KIND, 7, t.writes);
    expect((await refusal(saving(t.rows(), ["other"]).holdings(token, READ, 1n, t.writes))).code).toBe("unknown-session");
    await saving(t.rows(), ["fake"], []).holdings(token, READ, 1n, t.writes);
    expect(saving(t.rows()).attachment(token, KIND)).toBe(7);
  });

  it("writes nothing when it does not save", async () => {
    const t = table();
    const h = hub();
    const { token } = await h.open([{ source: "fake", credential: "a" }], READ, 1n, t.writes);
    await h.holdings(token, READ, 1n, t.writes);
    await h.close(token, READ, t.writes);
    expect(t.log).toEqual([]);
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
    encodeAccount: () => null,
    decodeAccount: () => null,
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
    const { token } = await h.open([{ source: "ledger", credential: "a" }], READ, 1n, WRITES);
    const read = await h.holdings(token, READ, 1n, WRITES);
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
    const { token } = await h.open([{ source: "ledger", credential: "a" }], READ, 1n, WRITES);
    expect((await h.holdings(token, READ, 1n, WRITES)).map((x) => x.metadata)).toEqual(holdings.map((x) => x.metadata));
    expect(() => h.useMetadata(async () => [])).toThrow("after the first request");
  });
});
