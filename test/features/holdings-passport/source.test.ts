import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ReadHandle } from "../../../src/db/api.js";
import { HoldingsRefusal } from "../../../src/features/confidential-holdings/source.js";
import {
  PASSPORT_SOURCE,
  type PassportEventReader,
  type PassportStateReader,
  passportSource,
} from "../../../src/features/holdings-passport/holdings-passport.js";
import {
  coinCommitment,
  coinNullifier,
  encKeyOf,
  type PassportState,
  PassportStateError,
  type ShieldedCoin,
  sealInboxEntry,
} from "../../../src/standards/passport/index.js";

const READ = {} as ReadHandle;
const CONTRACT = `0x${"ab".repeat(32)}`;
const ADDRESS = Buffer.from(CONTRACT.slice(2), "hex");
const SECRET = new Uint8Array(randomBytes(32));
const KEY = `0x${Buffer.from(SECRET).toString("hex")}`;
const ENC_KEY = encKeyOf(SECRET);
const COLOR_A = new Uint8Array(32).fill(0xaa);
const COLOR_B = new Uint8Array(32).fill(0xbb);
const shielded = (color: Uint8Array) => `shielded:0x${Buffer.from(color).toString("hex")}`;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const coin = (color: Uint8Array, value: bigint): ShieldedCoin => ({ nonce: new Uint8Array(randomBytes(32)), color, value });

function stateOf(
  coins: readonly ShieldedCoin[],
  options: { encKey?: Uint8Array; sealedTo?: readonly Uint8Array[]; unshielded?: Record<string, bigint>; extra?: number } = {},
): PassportState {
  const inbox = new Map(coins.map((c, i) => [BigInt(i), sealInboxEntry(options.sealedTo?.[i] ?? options.encKey ?? ENC_KEY, c)]));
  for (let i = 0; i < (options.extra ?? 0); i++) inbox.set(BigInt(coins.length + i), new Uint8Array(192));
  return {
    specVersion: 3n,
    encKey: options.encKey ?? ENC_KEY,
    inbox,
    inboxCount: BigInt(inbox.size),
    unshieldedBalances: new Map(Object.entries(options.unshielded ?? {})),
  };
}

interface Chain {
  /** States by the height they were recorded at; a read at h sees the highest at or below it. */
  readonly states: Map<bigint, PassportState>;
  readonly outputs: ShieldedCoin[];
  readonly spent: ShieldedCoin[];
  readonly lasts: unknown[];
  readonly eventCalls: unknown[][];
}

function chain(states: [bigint, PassportState][]): Chain {
  return { states: new Map(states), outputs: [], spent: [], lasts: [], eventCalls: [] };
}

function source(c: Chain, maxInboxEntries = 64) {
  const states: PassportStateReader = async (_read, contract, height, last) => {
    expect(contract).toBe(CONTRACT);
    c.lasts.push(last);
    const recorded = [...c.states.keys()].filter((h) => h <= height).sort((a, b) => (a < b ? 1 : -1))[0];
    return recorded === undefined ? null : { height: recorded, state: c.states.get(recorded) as PassportState };
  };
  const events: PassportEventReader = async (_read, contract, height, commitments, nullifiers) => {
    c.eventCalls.push([contract, height, commitments.length, nullifiers.length]);
    const asked = new Set([...commitments, ...nullifiers].map(hex));
    return {
      outputs: new Set(c.outputs.map((x) => hex(coinCommitment(x, ADDRESS))).filter((h) => asked.has(h))),
      inputs: new Set(c.spent.map((x) => hex(coinNullifier(x, ADDRESS))).filter((h) => asked.has(h))),
    };
  };
  return passportSource({ maxInboxEntries }, states, events);
}

const refusal = async (work: Promise<unknown>) => {
  const error = await work.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HoldingsRefusal);
  return (error as HoldingsRefusal).code;
};

describe("the passport source", () => {
  it("reads a credential naming a contract and a 32-byte key", () => {
    const s = source(chain([]));
    expect(s.name).toBe(PASSPORT_SOURCE);
    const secrets = (credential: unknown) => {
      const parsed = s.parseCredential(credential) as { contract: string; secrets: Uint8Array[] } | null;
      expect(parsed?.contract).toBe(CONTRACT);
      return parsed?.secrets.map(hex);
    };
    const other = `0x${"12".repeat(32)}`;
    expect(secrets({ contract: CONTRACT, key: KEY })).toEqual([KEY.slice(2)]);
    expect(secrets({ contract: CONTRACT, key: [KEY, other, KEY] })).toEqual([KEY.slice(2), other.slice(2)]);
    for (const credential of [
      { contract: CONTRACT, key: KEY.toUpperCase() },
      { contract: CONTRACT, key: KEY.slice(0, 64) },
      { contract: CONTRACT, key: [] },
      { contract: CONTRACT, key: [KEY, KEY.slice(0, 64)] },
      { contract: CONTRACT, key: Array.from({ length: 9 }, () => KEY) },
      { contract: CONTRACT.slice(2), key: KEY },
      { contract: CONTRACT, key: KEY, extra: 1 },
      KEY,
      null,
    ]) {
      expect(s.parseCredential(credential)).toBeNull();
    }
  });

  it("stores an account with every secret", () => {
    const s = source(chain([]));
    const account = { contract: CONTRACT, secrets: [SECRET, new Uint8Array(randomBytes(32))] };
    expect(s.decodeAccount(s.encodeAccount(account))).toEqual(account);
  });

  it("refuses a key that is not the account's, an unknown contract, a state it does not read and an inbox past the limit", async () => {
    const credential = { contract: CONTRACT, secrets: [SECRET] };
    expect(await refusal(source(chain([[5n, stateOf([], { encKey: encKeyOf(new Uint8Array(randomBytes(32))) })]])).open(credential, READ, 5n))).toBe("wrong-key");
    expect(await refusal(source(chain([[5n, stateOf([])]])).open(credential, READ, 4n))).toBe("no-contract-state");
    const unreadable = passportSource({ maxInboxEntries: 64 }, async () => {
      throw new PassportStateError("not this layout");
    });
    expect(await refusal(unreadable.open(credential, READ, 5n))).toBe("not-a-passport-account");
    expect(await refusal(source(chain([[5n, stateOf([], { extra: 3 })]]), 2).open(credential, READ, 5n))).toBe("inbox-too-large");
  });

  it("holds the coins output to the account and not spent, by color, and its unshielded balances apart, as a lower bound", async () => {
    const [a1, a2, b1, spent, pending] = [coin(COLOR_A, 5n), coin(COLOR_A, 7n), coin(COLOR_B, 100n), coin(COLOR_B, 1000n), coin(COLOR_A, 9000n)];
    const c = chain([[10n, stateOf([a1, a2, b1, spent, pending], { unshielded: { [`0x${"aa".repeat(32)}`]: 3n, [`0x${"cc".repeat(32)}`]: 40n, [`0x${"dd".repeat(32)}`]: 0n } })]]);
    c.outputs.push(a1, a2, b1, spent);
    c.spent.push(spent);
    const s = source(c);
    const { account, cache } = await s.open({ contract: CONTRACT, secrets: [SECRET] }, READ, 10n);
    const base = { contract: CONTRACT, parts: {}, metadata: null };
    expect((await s.holdings(account, cache, READ, 12n)).holdings).toEqual([
      { ...base, asset: shielded(COLOR_A), kind: "shielded", amount: 12n, confidence: "exact" },
      { ...base, asset: shielded(COLOR_B), kind: "shielded", amount: 100n, confidence: "exact" },
      // The same color unshielded is another asset.
      { ...base, asset: `unshielded:0x${"aa".repeat(32)}`, kind: "unshielded", amount: 3n, confidence: "lower-bound" },
      { ...base, asset: `unshielded:0x${"cc".repeat(32)}`, kind: "unshielded", amount: 40n, confidence: "lower-bound" },
    ]);
    expect(c.eventCalls).toEqual([[CONTRACT, 12n, 5, 5]]);
  });

  it("asks for no events when the inbox opens nothing, and hands the state it read back to the reader", async () => {
    const c = chain([[3n, stateOf([])]]);
    const s = source(c);
    const { account, cache } = await s.open({ contract: CONTRACT, secrets: [SECRET] }, READ, 3n);
    expect((await s.holdings(account, cache, READ, 3n)).holdings).toEqual([]);
    expect(c.eventCalls).toEqual([]);
    expect(c.lasts[0]).toBeNull();
    expect(c.lasts[1]).toEqual({ height: 3n, state: c.states.get(3n) });
  });

  it("rebuilds a dropped cache from the account, reading the state afresh", async () => {
    const a = coin(COLOR_A, 5n);
    const c = chain([[3n, stateOf([a])]]);
    c.outputs.push(a);
    const s = source(c);
    const { account } = await s.open({ contract: CONTRACT, secrets: [SECRET] }, READ, 3n);
    const read = await s.holdings(account, undefined, READ, 3n);
    expect(read.holdings).toMatchObject([{ asset: shielded(COLOR_A), amount: 5n }]);
    expect(c.lasts[1]).toBeNull();
    expect(read.account).toEqual(account);
  });

  it("refuses a session's reads once the account rotated its key", async () => {
    const c = chain([[3n, stateOf([])]]);
    const s = source(c);
    const { account, cache } = await s.open({ contract: CONTRACT, secrets: [SECRET] }, READ, 3n);
    c.states.set(4n, stateOf([], { encKey: encKeyOf(new Uint8Array(randomBytes(32))) }));
    expect(await refusal(s.holdings(account, cache, READ, 4n))).toBe("key-rotated");
  });

  it("finds coins sealed to an earlier key when the session is given it with the current one", async () => {
    const NEW = new Uint8Array(randomBytes(32));
    const [old, deposited] = [coin(COLOR_A, 5n), coin(COLOR_A, 7n)];
    // Rotated at 4 without re-sealing `old`.
    const c = chain([[4n, stateOf([old, deposited], { encKey: encKeyOf(NEW), sealedTo: [ENC_KEY, encKeyOf(NEW)] })]]);
    c.outputs.push(old, deposited);
    const s = source(c);
    const shielded = async (secrets: Uint8Array[]) => {
      const { account, cache } = await s.open({ contract: CONTRACT, secrets }, READ, 4n);
      return (await s.holdings(account, cache, READ, 4n)).holdings[0]?.amount;
    };
    expect(await shielded([NEW])).toBe(7n);
    expect(await shielded([SECRET, NEW])).toBe(12n);
    expect(await refusal(s.open({ contract: CONTRACT, secrets: [SECRET] }, READ, 4n))).toBe("wrong-key");
  });

  it("keeps a session's reads going through a rotation to a key it was given", async () => {
    const NEW = new Uint8Array(randomBytes(32));
    const c = chain([[3n, stateOf([])]]);
    const s = source(c);
    const { account, cache } = await s.open({ contract: CONTRACT, secrets: [SECRET, NEW] }, READ, 3n);
    c.states.set(4n, stateOf([], { encKey: encKeyOf(NEW) }));
    expect((await s.holdings(account, cache, READ, 4n)).holdings).toEqual([]);
  });
});
