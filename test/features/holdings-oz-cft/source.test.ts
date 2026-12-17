import { describe, expect, it } from "vitest";
import type { ReadHandle } from "../../../src/db/api.js";
import { HoldingsRefusal } from "../../../src/features/confidential-holdings/source.js";
import { OZ_CFT_SOURCE, ozCftSource } from "../../../src/features/holdings-oz-cft/holdings-oz-cft.js";
import { fieldToBytes } from "../../../src/standards/oz-cft/jubjub.js";
import type { CftState } from "../../../src/standards/oz-cft/state.js";
import { type HolderAmounts, stateOf } from "../../standards/oz-cft/synthetic.js";

const READ = {} as ReadHandle;
const CONTRACT = `0x${"ab".repeat(32)}`;
const OTHER = `0x${"cd".repeat(32)}`;
const SCALAR = 0xabcdefn;
const KEY = `0x${Buffer.from(fieldToBytes(SCALAR)).toString("hex")}`;
const ACCOUNT = "aa".repeat(32);

const holder = (amounts: Partial<HolderAmounts>): HolderAmounts => ({ scalar: SCALAR, account: ACCOUNT, spendable: 0n, pending: 0n, ...amounts });

/** The source over CONTRACT (fields at offset 2) and OTHER, reading the states given by height. */
function source(states: ReadonlyMap<bigint, CftState>, calls: unknown[][] = []) {
  return ozCftSource(
    { contracts: [{ contract: CONTRACT, fieldOffset: 2 }, { contract: OTHER, fieldOffset: null }], searchBits: 16 },
    async (...args) => {
      calls.push(args.slice(1));
      return states.get(args[3]) ?? null;
    },
  );
}

const refusal = async (work: Promise<unknown>) => {
  const error = await work.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HoldingsRefusal);
  return (error as HoldingsRefusal).code;
};

describe("the oz-cft source", () => {
  it("reads a credential naming a served contract and a key a scalar can be", () => {
    const s = source(new Map());
    expect(s.name).toBe(OZ_CFT_SOURCE);
    expect(s.parseCredential({ contract: CONTRACT, key: KEY })).toEqual({ contract: CONTRACT, scalar: SCALAR });
    for (const credential of [
      { contract: `0x${"ee".repeat(32)}`, key: KEY },
      { contract: CONTRACT, key: `0x${"00".repeat(32)}` },
      { contract: CONTRACT, key: `0x${"ff".repeat(32)}` },
      { contract: CONTRACT, key: KEY.toUpperCase() },
      { contract: CONTRACT, key: KEY, extra: 1 },
      KEY,
      null,
    ]) {
      expect(s.parseCredential(credential)).toBeNull();
    }
  });

  it("stores an account, and takes it back only while its contract is served", () => {
    const s = source(new Map());
    const account = { contract: CONTRACT, scalar: SCALAR, spendable: 1n << 100n, pending: null };
    expect(s.decodeAccount(s.encodeAccount(account))).toEqual(account);
    expect(s.decodeAccount(s.encodeAccount({ ...account, contract: `0x${"ee".repeat(32)}` }))).toBeNull();
  });

  it("opens the account the key registered, and reads its amounts as one holding with the token's metadata", async () => {
    const calls: unknown[][] = [];
    const s = source(new Map([[5n, stateOf([holder({ spendable: 700n, pending: 30n, credits: [30n], escrow: { ["bb".repeat(32)]: 4n } })])]]), calls);
    const { account, cache } = await s.open({ contract: CONTRACT, scalar: SCALAR }, READ, 5n);
    expect((await s.holdings(account, cache, READ, 5n)).holdings).toEqual([
      {
        asset: `oz-cft:${CONTRACT}`,
        contract: CONTRACT,
        kind: "confidential",
        amount: 734n,
        confidence: "exact",
        parts: { spendable: 700n, pending: 30n, escrowed: 4n },
        metadata: { name: "Test Token", symbol: "TT", decimals: 6 },
      },
    ]);
    expect(calls).toEqual([
      [CONTRACT, 2, 5n],
      [CONTRACT, 2, 5n],
    ]);
  });

  it("gives a lower bound without the part past its search, keeping the amount it read last", async () => {
    const states = new Map([
      [6n, stateOf([holder({ spendable: 9n })])],
      [7n, stateOf([holder({ spendable: 1n << 20n, pending: 2n })])],
    ]);
    const s = source(states);
    const opened = await s.open({ contract: OTHER, scalar: SCALAR }, READ, 6n);
    const at7 = await s.holdings(opened.account, opened.cache, READ, 7n);
    const [past] = at7.holdings;
    expect(past).toMatchObject({ amount: 2n, confidence: "lower-bound", parts: { pending: 2n } });
    expect(past?.parts).not.toHaveProperty("spendable");
    expect((await s.holdings(at7.account, at7.cache, READ, 6n)).holdings).toMatchObject([{ amount: 9n, confidence: "exact" }]);
  });

  it("rebuilds a dropped cache from the account, which keeps a balance past the search readable", async () => {
    const big = 1n << 20n;
    // At 5 the memo sums find the balance; at 6 no memo is left to, so only the amount last found can.
    const states = new Map([
      [5n, stateOf([holder({ spendable: big, credits: [big] })])],
      [6n, stateOf([holder({ spendable: big, pending: 1n })])],
    ]);
    const s = source(states);
    const { account } = await s.open({ contract: CONTRACT, scalar: SCALAR }, READ, 5n);
    expect(account).toMatchObject({ spendable: big });
    expect((await s.holdings(account, undefined, READ, 6n)).holdings).toMatchObject([{ amount: big + 1n, confidence: "exact" }]);
  });

  it("refuses a key no account registered and a contract with no state, and reads nothing for an account gone", async () => {
    const s = source(new Map([[5n, stateOf([holder({})])], [6n, stateOf([])]]));
    expect(await refusal(s.open({ contract: CONTRACT, scalar: 0x77n }, READ, 5n))).toBe("unregistered-key");
    expect(await refusal(s.open({ contract: CONTRACT, scalar: SCALAR }, READ, 1n))).toBe("no-contract-state");
    const { account, cache } = await s.open({ contract: CONTRACT, scalar: SCALAR }, READ, 5n);
    expect((await s.holdings(account, cache, READ, 6n)).holdings).toEqual([]);
  });
});
