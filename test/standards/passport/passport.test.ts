import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { StateValueLike } from "../../../src/standards/oz-cft/state.js";
import {
  COMMITMENT_DOMAIN,
  coinCommitment,
  coinNullifier,
  ENTRY_SIZE,
  encKeyOf,
  inboxCoins,
  NULLIFIER_DOMAIN,
  type OpenedEntries,
  openInboxEntry,
  PassportStateError,
  readPassportState,
  type ShieldedCoin,
  sealInboxEntry,
} from "../../../src/standards/passport/index.js";
import * as ledger from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";

const bytes = (length: number) => ({ tag: "atom", value: { tag: "bytes", length } }) as const;

const trimmed = (b: Uint8Array): Uint8Array => {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return Uint8Array.from(b.subarray(0, end));
};

const le = (value: bigint, size: number): Uint8Array => {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
};

const coinOf = (value: bigint): ShieldedCoin => ({ nonce: new Uint8Array(randomBytes(32)), color: new Uint8Array(randomBytes(32)), value });

const coinValue = (coin: ShieldedCoin) => [trimmed(coin.nonce), trimmed(coin.color), trimmed(le(coin.value, 16))];
const COIN_ALIGNMENT = [bytes(32), bytes(32), bytes(16)];

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

describe("the coin hashes against the ledger", () => {
  it("hashes a contract's coin to the ledger's commitment and to the circuit's nullifier", () => {
    const contract = new Uint8Array(randomBytes(32));
    for (const value of [0n, 5n, (1n << 64n) + 1n, (1n << 128n) - 1n]) {
      const coin = coinOf(value);
      const recipient = { value: [new Uint8Array(0), new Uint8Array(0), trimmed(contract)], alignment: [bytes(1), bytes(32), bytes(32)] };
      const theirs = ledger.runtimeCoinCommitment({ value: coinValue(coin), alignment: COIN_ALIGNMENT }, recipient);
      const commitment = coinCommitment(coin, contract);
      expect(same(theirs.value[0] as Uint8Array, trimmed(commitment))).toBe(true);
      // The circuits' coinCommitment and coinNullifier: persistentHash of { domain, coin, is_left, address }. The
      // ledger gives a hash without its trailing zero bytes, so ours is compared trimmed (1 in 256 ends in one).
      const hashOf = (domain: string) =>
        ledger.persistentHash(
          [bytes(21), ...COIN_ALIGNMENT, bytes(1), bytes(32)],
          [trimmed(new TextEncoder().encode(domain)), ...coinValue(coin), new Uint8Array(0), trimmed(contract)],
        )[0] as Uint8Array;
      expect(same(hashOf(COMMITMENT_DOMAIN), trimmed(commitment))).toBe(true);
      expect(same(hashOf(NULLIFIER_DOMAIN), trimmed(coinNullifier(coin, contract)))).toBe(true);
    }
  });

  it("refuses a value past Uint<128> and a short address", () => {
    expect(() => coinCommitment(coinOf(1n << 128n), new Uint8Array(32))).toThrow(RangeError);
    expect(() => coinNullifier(coinOf(1n), new Uint8Array(31))).toThrow(RangeError);
  });
});

describe("inbox entries", () => {
  it("opens an entry the dapp's own implementation sealed", () => {
    const vector = JSON.parse(readFileSync(new URL("./fixtures/noble-entry.json", import.meta.url), "utf8"));
    // The vector's made-up key, a byte pattern rather than a literal so no scanner reads it as a secret.
    const secret = Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + 5) & 255);
    expect(Buffer.from(encKeyOf(secret)).toString("hex")).toBe(vector.x25519Public);
    const coin = openInboxEntry(secret, Buffer.from(vector.entry, "hex"));
    expect(coin).not.toBeNull();
    expect(Buffer.from(coin?.nonce ?? []).toString("hex")).toBe(vector.nonce);
    expect(Buffer.from(coin?.color ?? []).toString("hex")).toBe(vector.color);
    expect(coin?.value).toBe(BigInt(vector.value));
  });

  it("opens what it seals with the account's secret only", () => {
    const secret = new Uint8Array(randomBytes(32));
    const coin = coinOf((1n << 127n) + 9n);
    const entry = sealInboxEntry(encKeyOf(secret), coin);
    expect(entry.length).toBe(ENTRY_SIZE);
    expect(entry.subarray(142).every((b) => b === 0)).toBe(true);
    expect(openInboxEntry(secret, entry)).toEqual(coin);
    expect(openInboxEntry(new Uint8Array(randomBytes(32)), entry)).toBeNull();
  });

  it("skips an entry of another version, suite or length, a changed byte, and a low-order ephemeral key", () => {
    const secret = new Uint8Array(randomBytes(32));
    const entry = sealInboxEntry(encKeyOf(secret), coinOf(3n));
    const changed = (at: number) => {
      const copy = Uint8Array.from(entry);
      copy[at] = (copy[at] as number) ^ 1;
      return copy;
    };
    for (const at of [0, 1, 2, 40, 50, 100]) expect(openInboxEntry(secret, changed(at))).toBeNull();
    expect(openInboxEntry(secret, entry.subarray(0, 191))).toBeNull();
    const lowOrder = Uint8Array.from(entry);
    lowOrder.fill(0, 2, 34);
    expect(openInboxEntry(secret, lowOrder)).toBeNull();
  });
});

interface Fields {
  readonly encKey: Uint8Array;
  readonly inbox: ReadonlyMap<bigint, Uint8Array>;
  readonly inboxCount?: bigint;
  readonly unshielded?: ReadonlyMap<Uint8Array, bigint>;
  readonly specVersion?: bigint;
  /** In place of enc_key's cell. */
  readonly encKeyCell?: ReturnType<typeof ledger.StateValue.newCell>;
}

const cell = (value: Uint8Array, size: number) => ledger.StateValue.newCell({ value: [trimmed(value)], alignment: [bytes(size)] });

/** A state laid out as the compiled account contract's: the fields in a first group, other groups after it. */
function stateOf(fields: Fields): StateValueLike {
  let inbox = new ledger.StateMap();
  for (const [index, entry] of fields.inbox) inbox = inbox.insert({ value: [trimmed(le(index, 8))], alignment: [bytes(8)] }, cell(entry, ENTRY_SIZE));
  let balances = new ledger.StateMap();
  for (const [color, amount] of fields.unshielded ?? []) balances = balances.insert({ value: [trimmed(color)], alignment: [bytes(32)] }, cell(le(amount, 16), 16));
  let group = ledger.StateValue.newArray();
  for (const field of [
    cell(le(7n, 8), 8),
    fields.encKeyCell ?? cell(fields.encKey, 32),
    ledger.StateValue.newMap(inbox),
    cell(le(fields.inboxCount ?? BigInt(fields.inbox.size), 8), 8),
    ledger.StateValue.newMap(balances),
    cell(le(fields.specVersion ?? 3n, 4), 4),
    ledger.StateValue.newMap(new ledger.StateMap()),
  ]) {
    group = group.arrayPush(field);
  }
  return ledger.StateValue.newArray().arrayPush(group).arrayPush(ledger.StateValue.newArray()) as unknown as StateValueLike;
}

describe("the account's state", () => {
  it("reads the key, the inbox with each entry's trailing zeros, and the unshielded balances", () => {
    const secret = new Uint8Array(randomBytes(32));
    const entries = new Map([0n, 1n, 300n].map((i) => [i, sealInboxEntry(encKeyOf(secret), coinOf(i + 1n))]));
    const color = new Uint8Array(32).fill(0xc0, 0, 31);
    const state = readPassportState(stateOf({ encKey: encKeyOf(secret), inbox: entries, inboxCount: 301n, unshielded: new Map([[color, 1n << 100n]]) }));
    expect(same(state.encKey, encKeyOf(secret))).toBe(true);
    expect(state.inboxCount).toBe(301n);
    expect([...state.inbox.keys()].sort()).toEqual([0n, 1n, 300n]);
    for (const [index, entry] of entries) expect(same(state.inbox.get(index) as Uint8Array, entry)).toBe(true);
    expect(state.unshieldedBalances).toEqual(new Map([[`0x${Buffer.from(color).toString("hex")}`, 1n << 100n]]));
  });

  it("refuses a spec_version it does not read and a state without the account's fields", () => {
    const encKey = encKeyOf(new Uint8Array(randomBytes(32)));
    expect(() => readPassportState(stateOf({ encKey, inbox: new Map(), specVersion: 4n }))).toThrow(PassportStateError);
    const flat = ledger.StateValue.newArray().arrayPush(cell(encKey, 32)) as unknown as StateValueLike;
    expect(() => readPassportState(flat)).toThrow(PassportStateError);
  });

  it("refuses a field cell of two values or of more bytes than its type", () => {
    const encKey = encKeyOf(new Uint8Array(randomBytes(32)));
    const twoValues = ledger.StateValue.newCell({ value: [trimmed(encKey), trimmed(encKey)], alignment: [bytes(32), bytes(32)] });
    expect(() => readPassportState(stateOf({ encKey, inbox: new Map(), encKeyCell: twoValues }))).toThrow(/2 values/);
    const long = ledger.StateValue.newCell({ value: [new Uint8Array(33).fill(1)], alignment: [bytes(33)] });
    expect(() => readPassportState(stateOf({ encKey, inbox: new Map(), encKeyCell: long }))).toThrow(/longer than 32 bytes/);
  });
});

describe("the inbox walk", () => {
  it("finds each coin the secret opens once, skipping others' entries, with its commitment and nullifier", () => {
    const secret = new Uint8Array(randomBytes(32));
    const encKey = encKeyOf(secret);
    const contract = new Uint8Array(randomBytes(32));
    const [a, b] = [coinOf(10n), coinOf(20n)];
    const inbox = new Map([
      [0n, sealInboxEntry(encKey, a)],
      [1n, sealInboxEntry(encKeyOf(new Uint8Array(randomBytes(32))), coinOf(99n))],
      [2n, sealInboxEntry(encKey, b)],
      // a re-sealed copy, as after a rotation
      [3n, sealInboxEntry(encKey, a)],
    ]);
    const coins = inboxCoins(readPassportState(stateOf({ encKey, inbox })), [secret], contract);
    expect(coins.map((c) => [c.index, c.value])).toEqual([
      [0n, 10n],
      [2n, 20n],
    ]);
    expect(same(coins[0]?.commitment as Uint8Array, coinCommitment(a, contract))).toBe(true);
    expect(same(coins[1]?.nullifier as Uint8Array, coinNullifier(b, contract))).toBe(true);
  });

  it("keeps what it opened, and opens an entry again only when it is new", () => {
    const secret = new Uint8Array(randomBytes(32));
    const encKey = encKeyOf(secret);
    const entry = sealInboxEntry(encKey, coinOf(1n));
    const opened: OpenedEntries = new Map();
    const state = readPassportState(stateOf({ encKey, inbox: new Map([[0n, entry]]) }));
    inboxCoins(state, [secret], new Uint8Array(32), opened);
    expect(opened.size).toBe(1);
    // A remembered entry is not opened again: what the map says is what the walk reports.
    const remembered = coinOf(42n);
    opened.set(Buffer.from(entry).toString("hex"), remembered);
    expect(inboxCoins(state, [secret], new Uint8Array(32), opened).map((c) => c.value)).toEqual([42n]);
  });

  it("opens entries sealed to any of the secrets, counting a coin re-sealed after a rotation once", () => {
    const [before, after] = [new Uint8Array(randomBytes(32)), new Uint8Array(randomBytes(32))];
    const [kept, resealed, deposited] = [coinOf(1n), coinOf(2n), coinOf(3n)];
    const inbox = new Map([
      [0n, sealInboxEntry(encKeyOf(before), kept)],
      [1n, sealInboxEntry(encKeyOf(before), resealed)],
      [2n, sealInboxEntry(encKeyOf(after), resealed)],
      [3n, sealInboxEntry(encKeyOf(after), deposited)],
    ]);
    const state = readPassportState(stateOf({ encKey: encKeyOf(after), inbox }));
    const values = (secrets: Uint8Array[]) => inboxCoins(state, secrets, new Uint8Array(32)).map((c) => c.value);
    expect(values([before])).toEqual([1n, 2n]);
    expect(values([after])).toEqual([2n, 3n]);
    expect(values([after, before])).toEqual([1n, 2n, 3n]);
  });
});
