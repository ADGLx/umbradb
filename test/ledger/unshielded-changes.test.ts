import { beforeAll, describe, expect, it } from "vitest";
import type * as v9 from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { claimChangeOf, offerChangesOf } from "../../src/ledger/adapter.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import type { ApplyOutput, LedgerPackage, ParsedTransaction, StateHandle, UnshieldedChange } from "../../src/ledger/types.js";
import { createV9Adapter } from "../../src/ledger/v9.js";
import { block, type ContractFixture, contractFixture, fromHex, hex, type Ledger, NETWORK_ID, RAW, systemTransaction, T0 } from "./adapter-fixtures.js";
import {
  changeText,
  claimTransaction,
  ledgerSet,
  NIGHT_HEX,
  offersTransaction,
  OTHER_TOKEN_HEX,
  setAfter,
  utxoText,
  type Wallet,
  wallet,
} from "./unshielded-fixtures.js";

// A transaction's unshielded changes as each adapter gives them (`ParsedTransaction.unshielded`), for the four vendored
// builds.
//
// The oracle is the ledger's own set: after each block the set the changes give, taken by the block's segment results
// and outcomes, must be the set the ledger's state holds (`LedgerState.utxo.utxos`). The transactions are built with
// the packages' published API (`unshielded-fixtures.ts`).

const LEDGERS: readonly Ledger[] = ["v8", "v9-rc3", "v9-rc5", "v9"];
const LONG = 240_000;

const asRaw = (state: StateHandle): v9.LedgerState => state as unknown as v9.LedgerState;
const asHandle = (state: v9.LedgerState): StateHandle => state as unknown as StateHandle;

/** A change as the tests compare it: bytes as hexadecimal. */
const shown = (change: UnshieldedChange) => ({
  kind: change.kind,
  source: change.source,
  segment: change.segment,
  output: changeText(change),
});

const changesOf = (transaction: ParsedTransaction): readonly UnshieldedChange[] => {
  expect(Array.isArray(transaction.unshielded), Array.isArray(transaction.unshielded) ? "" : JSON.stringify(transaction.unshielded)).toBe(true);
  return transaction.unshielded as readonly UnshieldedChange[];
};

for (const ledger of LEDGERS) {
  describe(`${ledger} adapter: unshielded changes`, () => {
    const raw = RAW[ledger];
    let adapter: LedgerPackage;
    let a: Wallet;
    let b: Wallet;
    let contract: ContractFixture;
    // The chain these tests build, block by block: the state, and the set the adapter's changes give.
    let state: StateHandle;
    let set: string[] = [];
    let height = 0n;
    // The outputs the two claims of block 1 created, and the transfer of block 2.
    let claimed: v9.Utxo[] = [];
    let changeOfTransfer: v9.Utxo;

    /** Applies the next block and checks the changes against the ledger's set. */
    const next = (transactions: Uint8Array[], outcomes?: ("success" | "partial" | "failure")[]): { parsed: ParsedTransaction[]; output: ApplyOutput } => {
      height += 1n;
      const parsed = transactions.map((bytes, index) => adapter.parseTransaction(bytes, index));
      const input = block(transactions, {
        height,
        timestampMs: BigInt(T0) + height * 6_000n,
        parentTimestampMs: BigInt(T0) + (height - 1n) * 6_000n,
        ...(outcomes === undefined ? {} : { outcomes }),
      });
      const applied = adapter.apply(state, input);
      state = applied.state;
      set = setAfter(set, parsed, applied.output.results);
      expect(set, `the set after block ${height}`).toEqual(ledgerSet(asRaw(state)));
      return { parsed, output: applied.output };
    };
    const utxosOf = (owner: Wallet): v9.Utxo[] => {
      const utxo = asRaw(state).utxo;
      return [...utxo.filter(owner.address)].sort((x, y) => (utxoText(x) < utxoText(y) ? -1 : 1));
    };

    beforeAll(async () => {
      adapter = await loadLedgerPackage(ledger, { networkId: NETWORK_ID });
      a = wallet(raw);
      b = wallet(raw);
      contract = await contractFixture(raw, T0 + 600_000);
      // A is owed 9,000,000 of block rewards, which the two claims of block 1 take.
      state = asHandle(asRaw(adapter.emptyState()).testingDistributeNight(a.address, 9_000_000n, new Date(T0)));
    }, LONG);

    it("a blank state holds no output, and a system transaction has no change", () => {
      expect(ledgerSet(asRaw(adapter.emptyState()))).toEqual([]);
      expect(ledgerSet(asRaw(state))).toEqual([]);
      const parsed = adapter.parseTransaction(systemTransaction(ledger), 0);
      expect(parsed.kind).toBe("system");
      expect(parsed.unshielded).toEqual([]);
    });

    it("a claim gives one NIGHT output with output number 0 and the intent hash the ledger put in its set; a claim the ledger fails gives no output", { timeout: LONG }, () => {
      const first = claimTransaction(raw, a, 5_000_000n, "a1".repeat(32));
      const second = claimTransaction(raw, a, 4_000_000n, "a2".repeat(32));
      // Nothing is left to claim once the first two applied.
      const third = claimTransaction(raw, a, 6_000_000n, "a3".repeat(32));
      const { parsed, output } = next([first, second, contract.deploy, third]);
      expect(output.results.map((result) => result.outcome)).toEqual(["success", "success", "success", "failure"]);
      expect(output.results[0]).toEqual({ outcome: "success", segments: [{ segment: 0, success: true }] });

      for (const [index, value] of [[0, 5_000_000n], [1, 4_000_000n], [3, 6_000_000n]] as const) {
        const transaction = parsed[index]!;
        expect(transaction.kind).toBe("regular");
        expect(transaction.segments).toEqual([]);
        const changes = changesOf(transaction);
        expect(changes).toHaveLength(1);
        const change = changes[0]!;
        expect({ ...shown(change), output: undefined }).toEqual({ kind: "created", source: "claim", segment: 0, output: undefined });
        expect(change.outputNo).toBe(0);
        expect(hex(change.owner)).toBe(a.address);
        expect(hex(change.tokenType)).toBe(NIGHT_HEX);
        expect(change.value).toBe(value);
        expect(change.intentHash).toHaveLength(32);
      }
      expect(changesOf(parsed[2]!)).toEqual([]);

      // The ledger's set holds the two applied claims' outputs, exactly as the changes name them, and not the third's.
      claimed = utxosOf(a).sort((x, y) => Number(y.value - x.value));
      expect(claimed.map(utxoText)).toEqual([changeText(changesOf(parsed[0]!)[0]!), changeText(changesOf(parsed[1]!)[0]!)]);
      expect(set).not.toContain(changeText(changesOf(parsed[3]!)[0]!));
    });

    it("outcome success: the guaranteed offer's spend and outputs and the fallible offer's output all take effect, in the ledger's order", { timeout: LONG }, () => {
      const transfer = offersTransaction(
        raw,
        ledger,
        new Map([
          [
            1,
            {
              guaranteed: {
                spends: [{ utxo: claimed[0]!, by: a }],
                outputs: [
                  { value: 2_000_000n, owner: b.address, type: NIGHT_HEX },
                  { value: 3_000_000n, owner: a.address, type: NIGHT_HEX },
                ],
              },
              fallible: { spends: [], outputs: [{ value: 7n, owner: b.address, type: OTHER_TOKEN_HEX }] },
            },
          ],
        ]),
      );
      const { parsed, output } = next([transfer]);
      expect(output.results).toEqual([{ outcome: "success", segments: [{ segment: 0, success: true }, { segment: 1, success: true }] }]);
      const changes = changesOf(parsed[0]!);
      expect(changes.map((change) => [change.kind, change.source, change.segment, change.outputNo, hex(change.owner), hex(change.tokenType), change.value])).toEqual([
        ["spent", "offer", 0, 0, a.address, NIGHT_HEX, 5_000_000n],
        ["created", "offer", 0, 0, b.address, NIGHT_HEX, 2_000_000n],
        ["created", "offer", 0, 1, a.address, NIGHT_HEX, 3_000_000n],
        ["created", "offer", 1, 0, b.address, OTHER_TOKEN_HEX, 7n],
      ]);
      // The spend names the claim's output; the guaranteed outputs share one intent hash, the fallible one has another.
      expect(changeText(changes[0]!)).toBe(utxoText(claimed[0]!));
      expect(hex(changes[1]!.intentHash)).toBe(hex(changes[2]!.intentHash));
      expect(hex(changes[3]!.intentHash)).not.toBe(hex(changes[1]!.intentHash));
      changeOfTransfer = utxosOf(a).find((utxo) => utxo.value === 3_000_000n)!;
      expect(changeOfTransfer).toBeDefined();
    });

    it("outcome partial: every guaranteed offer and the fallible offers of the segments that succeeded take effect, the failed segment's does not", { timeout: LONG }, () => {
      const transaction = offersTransaction(
        raw,
        ledger,
        new Map([
          [
            1,
            {
              guaranteed: { spends: [{ utxo: claimed[1]!, by: a }], outputs: [{ value: 4_000_000n, owner: b.address, type: NIGHT_HEX }] },
              fallible: { spends: [{ utxo: changeOfTransfer, by: a }], outputs: [{ value: 3_000_000n, owner: b.address, type: NIGHT_HEX }] },
            },
          ],
          [
            2,
            {
              guaranteed: { spends: [], outputs: [{ value: 5n, owner: a.address, type: OTHER_TOKEN_HEX }] },
              fallible: { spends: [], outputs: [{ value: 9n, owner: b.address, type: OTHER_TOKEN_HEX }] },
              failingCallOn: contract,
            },
          ],
        ]),
      );
      const before = [...set];
      const { parsed, output } = next([transaction]);
      expect(output.results).toEqual([
        {
          outcome: "partial",
          segments: [
            { segment: 0, success: true },
            { segment: 1, success: true },
            { segment: 2, success: false },
          ],
        },
      ]);
      const changes = changesOf(parsed[0]!);
      // Segment 0: intent 1's guaranteed offer, then intent 2's; then segment 1's fallible offer, then segment 2's.
      expect(changes.map((change) => [change.kind, change.segment, change.outputNo, hex(change.owner), change.value])).toEqual([
        ["spent", 0, 0, a.address, 4_000_000n],
        ["created", 0, 0, b.address, 4_000_000n],
        ["created", 0, 0, a.address, 5n],
        ["spent", 1, 1, a.address, 3_000_000n],
        ["created", 1, 0, b.address, 3_000_000n],
        ["created", 2, 0, b.address, 9n],
      ]);
      // Four intent hashes: each intent's for segment 0 and for its own segment.
      expect(new Set(changes.filter((change) => change.kind === "created").map((change) => hex(change.intentHash))).size).toBe(4);
      // The ledger's set lost the two spent outputs and gained the three outputs of the parts that applied.
      const failed = changeText(changes[5]!);
      expect(set).not.toContain(failed);
      const expected = new Set(before);
      for (const change of changes.slice(0, 5)) {
        if (change.kind === "spent") expected.delete(changeText(change));
        else expected.add(changeText(change));
      }
      expect(set).toEqual([...expected].sort());
    });

    it("outcome failure: nothing takes effect, whether the ledger fails the transaction or the chain reports it failed", { timeout: LONG }, () => {
      // The first claim's output was spent in block 2: the ledger refuses the spend.
      const again = (): Uint8Array =>
        offersTransaction(
          raw,
          ledger,
          new Map([[1, { guaranteed: { spends: [{ utxo: claimed[0]!, by: a }], outputs: [{ value: 5_000_000n, owner: b.address, type: NIGHT_HEX }] } }]]),
        );
      const before = [...set];
      const failedByLedger = next([again()]);
      expect(failedByLedger.output.results).toEqual([{ outcome: "failure", segments: [{ segment: 0, success: false }, { segment: 1, success: false }] }]);
      expect(changesOf(failedByLedger.parsed[0]!).map((change) => change.kind)).toEqual(["spent", "created"]);
      expect(set).toEqual(before);

      // A transaction the chain reports failed is not given to the ledger: an output only, which would apply.
      const mint = offersTransaction(raw, ledger, new Map([[1, { guaranteed: { spends: [], outputs: [{ value: 1n, owner: b.address, type: OTHER_TOKEN_HEX }] } }]]));
      const failedOnChain = next([mint], ["failure"]);
      expect(failedOnChain.output.results[0]!.outcome).toBe("failure");
      expect(changesOf(failedOnChain.parsed[0]!)).toHaveLength(1);
      expect(set).toEqual(before);
    });

    it("gives the changes as plain data: no package object among them", () => {
      const bytes = offersTransaction(raw, ledger, new Map([[1, { guaranteed: { spends: [], outputs: [{ value: 1n, owner: b.address, type: NIGHT_HEX }] } }]]));
      const parsed = adapter.parseTransaction(bytes, 0);
      expect(structuredClone(parsed.unshielded)).toEqual(parsed.unshielded);
      for (const change of changesOf(parsed)) {
        expect(Object.getPrototypeOf(change)).toBe(Object.prototype);
        expect(Object.getPrototypeOf(change.intentHash)).toBe(Uint8Array.prototype);
      }
    });
  });
}

describe("unshielded changes: a field in another form than the one read", () => {
  const address = "ab".repeat(32);
  const functions = { addressFromKey: (): string => address, claimIntentHash: (): Uint8Array => new Uint8Array(32).fill(7) };
  const intent = { intentHash: (): string => "cd".repeat(32) };
  const spend = { value: 5n, owner: "key", type: "00".repeat(32), intentHash: "ef".repeat(32), outputNo: 3 };
  const output = { value: 9n, owner: address, type: "00".repeat(32) };

  it("reads an offer's spends before its outputs, and the intent's hash only for an offer with an output", () => {
    const changes = offerChangesOf(functions, intent, { inputs: [spend], outputs: [output] }, 4);
    expect(changes.map(shown)).toEqual([
      { kind: "spent", source: "offer", segment: 4, output: `${"ef".repeat(32)}:3:${address}:${"00".repeat(32)}:5` },
      { kind: "created", source: "offer", segment: 4, output: `${"cd".repeat(32)}:0:${address}:${"00".repeat(32)}:9` },
    ]);
    const noHash = { intentHash: (): string => { throw new Error("read"); } };
    expect(offerChangesOf(functions, noHash, { inputs: [spend], outputs: [] }, 0)).toHaveLength(1);
  });

  it("names the field that is in another form", () => {
    const offer = (inputs: unknown, outputs: unknown) => () => offerChangesOf(functions, intent, { inputs, outputs } as never, 2);
    expect(offer("no", [])).toThrow("the inputs of segment 2's unshielded offer are not a list");
    expect(offer([], "no")).toThrow("the outputs of segment 2's unshielded offer are not a list");
    expect(offer([null], [])).toThrow("input 0 of segment 2's unshielded offer is missing");
    expect(offer([], [null])).toThrow("output 0 of segment 2's unshielded offer is missing");
    expect(offer([{ ...spend, intentHash: "EF".repeat(32) }], [])).toThrow("the intent hash of input 0 of segment 2's unshielded offer is not 32 bytes of hexadecimal");
    expect(offer([{ ...spend, outputNo: -1 }], [])).toThrow("the output number of input 0 of segment 2's unshielded offer is not an integer from 0 below 2^32");
    expect(offer([{ ...spend, value: 5 }], [])).toThrow("the value of input 0 of segment 2's unshielded offer is not an integer from 0 below 2^128");
    expect(offer([{ ...spend, type: "00" }], [])).toThrow("the token type of input 0 of segment 2's unshielded offer is not 32 bytes of hexadecimal");
    expect(offer([], [{ ...output, owner: 7 }])).toThrow("the owner of output 0 of segment 2's unshielded offer is not 32 bytes of hexadecimal");
    expect(offer([], [{ ...output, value: 2n ** 128n }])).toThrow("the value of output 0 of segment 2's unshielded offer is not an integer from 0 below 2^128");
    expect(() => offerChangesOf(functions, { intentHash: () => "00" }, { inputs: [], outputs: [output] }, 2)).toThrow("the intent's hash for segment 2 is not 32 bytes of hexadecimal");
    expect(() => offerChangesOf({ addressFromKey: () => "zz" }, intent, { inputs: [spend], outputs: [] }, 2)).toThrow("the address of the key of input 0 of segment 2's unshielded offer is not 32 bytes of hexadecimal");
  });

  it("reads a claim's output, and names what is in another form", () => {
    expect(shown(claimChangeOf(functions, { value: 12n, owner: "key" }))).toEqual({
      kind: "created",
      source: "claim",
      segment: 0,
      output: `${"07".repeat(32)}:0:${address}:${"00".repeat(32)}:12`,
    });
    expect(() => claimChangeOf(functions, { value: -1n, owner: "key" })).toThrow("a claim's value is not an integer from 0 below 2^128");
    expect(() => claimChangeOf({ ...functions, claimIntentHash: () => new Uint8Array(31) }, { value: 1n, owner: "key" })).toThrow("a claim's intent hash is not 32 bytes");
    expect(() => claimChangeOf({ ...functions, addressFromKey: () => "zz" }, { value: 1n, owner: "key" })).toThrow("the address of a claim's key is not 32 bytes of hexadecimal");
  });

  it("a parse carries the reason instead of failing: the transaction is parsed, its changes are not read", { timeout: LONG }, async () => {
    const raw = RAW.v9;
    // The v9 package with an `addressFromKey` that gives no address.
    const adapter = createV9Adapter({ ...raw, addressFromKey: () => "not an address" } as never, { networkId: NETWORK_ID });
    const owner = wallet(raw);
    const utxo: v9.Utxo = { value: 1n, owner: owner.address, type: NIGHT_HEX, intentHash: "11".repeat(32), outputNo: 0 };
    const spending = offersTransaction(raw, "v9", new Map([[1, { guaranteed: { spends: [{ utxo, by: owner }], outputs: [] } }]]));
    const parsed = adapter.parseTransaction(spending, 0);
    expect(parsed.segments).toEqual([{ segment: 1, calls: [], deploys: [], maintains: [] }]);
    expect(parsed.unshielded).toEqual({
      unread: "the address of the key of input 0 of segment 0's unshielded offer is not 32 bytes of hexadecimal: not an address",
    });
    const claim = adapter.parseTransaction(claimTransaction(raw, owner, 1n, "a1".repeat(32)), 1);
    expect(claim.unshielded).toEqual({ unread: "the address of a claim's key is not 32 bytes of hexadecimal: not an address" });
    // An output-only offer reads no key: its changes are read.
    const minting = offersTransaction(raw, "v9", new Map([[1, { guaranteed: { spends: [], outputs: [{ value: 1n, owner: owner.address, type: NIGHT_HEX }] } }]]));
    expect(Array.isArray(adapter.parseTransaction(minting, 2).unshielded)).toBe(true);
    expect(fromHex(owner.address)).toHaveLength(32);
  });
});
