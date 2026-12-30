import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { contractStatesOf } from "../../src/backbone/core-contract-states/core-contract-states.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import { FEE_PRICE_NAMES, fixedPointNumber } from "../../src/ledger/types.js";
import type { ApplyInput, ChainOutcome, LedgerName, LedgerPackage, LedgerPackageOptions, StateSummary, StoredNode } from "../../src/ledger/types.js";
import { type AppliedState, type ApplyBlock, type BlockId, LedgerEngine, type LedgerLoader, ZSWAP_KEYS_KEPT } from "../../src/ledger/worker/engine.js";
import type { BlockContext } from "../../src/modules/declaration.js";
import {
  block as fixtureBlock,
  callTransaction,
  cellValue,
  contractFixture,
  contractReceiveTransaction,
  FAILING_PROGRAM,
  failingSystemTransaction,
  hex,
  logProgram,
  NETWORK_ID,
  RAW,
  referenceReplay,
  systemTransaction,
  T0,
  zswapOutputTransaction,
} from "./adapter-fixtures.js";

// The ledger worker's logic, run here in the test's thread over the real v9 adapter (the worker thread runs the same
// engine, `worker-host.test.ts`). Oracles: the reference replay (`./adapter-fixtures.ts`, which uses the packages' own
// API, never the adapters) and the vendored package's own exports.

const LONG = 240_000;
const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const at = (height: bigint): BlockId => ({ height, hash: hash(Number(height) + 1) });

/** Counts the v9 package's native deserializations while a test runs (the adapter's parses). */
function countParses(): { count(): number; restore(): void } {
  let count = 0;
  const spies: MockInstance[] = [];
  for (const kind of ["Transaction", "SystemTransaction"] as const) {
    const target = RAW.v9[kind] as unknown as { deserialize(...args: unknown[]): unknown };
    const original = target.deserialize.bind(target);
    spies.push(
      vi.spyOn(target, "deserialize").mockImplementation((...args: unknown[]) => {
        count += 1;
        return original(...args);
      }),
    );
  }
  return { count: () => count, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

/** Each object and array of `value` is plain (`Object`, `Array`), each typed array a `Uint8Array`: what crosses threads. */
function plainProblems(value: unknown, path = "value"): string[] {
  if (value === null || typeof value !== "object") return typeof value === "function" ? [`${path} is a function`] : [];
  if (value instanceof Uint8Array) return Object.getPrototypeOf(value) === Uint8Array.prototype ? [] : [`${path} is no plain Uint8Array`];
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) return value.flatMap((item, index) => plainProblems(item, `${path}[${index}]`));
  if (proto !== Object.prototype) return [`${path} has the prototype ${proto?.constructor?.name}`];
  return Object.entries(value).flatMap(([key, item]) => plainProblems(item, `${path}.${key}`));
}

/** Block `height`'s apply input (v9, at T0 + 6 s × height, the parent 6 s older). */
function applyBlock(height: bigint, transactions: number, rest: Partial<ApplyBlock> = {}): ApplyBlock {
  return {
    ledger: "v9",
    ...at(height),
    parentHash: at(height - 1n).hash,
    timestampMs: BigInt(T0) + height * 6_000n,
    parentTimestampMs: BigInt(T0) + (height - 1n) * 6_000n,
    firstRegularAtParentTime: false,
    transactions,
    ...rest,
  };
}

const blankGenesis = (): Uint8Array => RAW.v9.LedgerState.blank(NETWORK_ID).serialize();

let counter: ReturnType<typeof countParses> | undefined;
afterEach(() => counter?.restore());

/** An engine over the real adapters, past block 0 (a blank genesis, no transaction): committed at 0. */
async function atGenesis(engine = new LedgerEngine({ load: loadLedgerPackage })): Promise<{ engine: LedgerEngine; zero: AppliedState }> {
  const genesis = blankGenesis();
  const zero = await engine.genesis({
    ledger: "v9",
    ...at(0n),
    parentHash: new Uint8Array(32),
    timestampMs: BigInt(T0),
    transactions: 0,
    genesisState: genesis,
    includesBlockZero: true,
  });
  expect(engine.commit(at(0n))).toBe(true);
  return { engine, zero };
}

/**
 * A loader of the real packages whose calls of `contractZswapStateKey` are counted (`built`), with the methods `change`
 * gives (each made with the real package) in place of the package's own.
 */
function countingZswapKeys(change: (real: LedgerPackage) => Partial<LedgerPackage> = () => ({})): { readonly load: LedgerLoader; built(): number } {
  let built = 0;
  return {
    built: () => built,
    async load(ledger, options) {
      const real = await loadLedgerPackage(ledger, options);
      const changed: LedgerPackage = { ...real, ...change(real) };
      return {
        ...changed,
        contractZswapStateKey: (state, address) => {
          built += 1;
          return changed.contractZswapStateKey(state, address);
        },
      };
    },
  };
}

/**
 * The oracle of a kept zswap state key: the key an engine gives that gets `blocks` (each block's transactions, from
 * height 1) and is told of `address` at block `height` only. It has no key of the contract by then, so the package
 * builds it from that block's state.
 */
async function zswapKeyBuiltAt(blocks: readonly (readonly Uint8Array[])[], height: number, address: Uint8Array): Promise<string> {
  const { engine } = await atGenesis();
  let applied: AppliedState | undefined;
  for (const [index, transactions] of blocks.slice(0, height).entries()) {
    const block = at(BigInt(index + 1));
    await engine.parse("v9", block, [...transactions]);
    applied = await engine.apply(applyBlock(block.height, transactions.length, index + 1 === height ? { contracts: [address] } : {}));
    engine.commit(block);
  }
  return hex(applied?.contracts[0]?.zswapStateKey as Uint8Array);
}

/** The rows `core-contract-states` makes of `applied`'s contract keys (it throws for a contract with one key of two). */
const contractRowsOf = (applied: AppliedState) =>
  contractStatesOf({ height: applied.height, items: new Map([["ledger-state", { contracts: applied.contracts }]]) } as unknown as BlockContext);

describe("the ledger worker's engine", () => {
  it("parses each transaction once and keeps the parse for the block's apply", { timeout: LONG }, async () => {
    const { engine } = await atGenesis();
    const contract = await contractFixture(RAW.v9);
    const transactions = [systemTransaction("v9"), contract.deploy, zswapOutputTransaction(RAW.v9)];
    counter = countParses();
    const parsed = await engine.parse("v9", at(1n), transactions);
    expect(counter.count()).toBe(3);
    expect(parsed.map((t) => [t.index, t.kind, t.size])).toEqual(transactions.map((t, i) => [i, i === 0 ? "system" : "regular", t.length]));
    expect(plainProblems(parsed)).toEqual([]);
    expect(structuredClone(parsed)).toEqual(parsed);
    // The same block again (a retried height): the kept parse, nothing parsed again.
    const again = await engine.parse("v9", at(1n), transactions.map((t) => t.slice()));
    expect(again).toEqual(parsed);
    expect(counter.count()).toBe(3);
    const applied = await engine.apply(applyBlock(1n, 3));
    expect(counter.count()).toBe(3);
    expect(applied.output.results.map((r) => r.outcome)).toEqual(["success", "success", "success"]);
    expect(engine.holds().parsed).toEqual([hex(at(1n).hash)]);
  });

  it("applies a block as the reference replay does, with plain data out and its batch of nodes", { timeout: LONG }, async () => {
    const { engine, zero } = await atGenesis();
    const contract = await contractFixture(RAW.v9);
    const transactions = [
      systemTransaction("v9"),
      contract.deploy,
      callTransaction(RAW.v9, contract, logProgram([cellValue(Uint8Array.of(7))])),
      callTransaction(RAW.v9, contract, logProgram([cellValue(Uint8Array.of(3))]), FAILING_PROGRAM),
      zswapOutputTransaction(RAW.v9),
    ];
    await engine.parse("v9", at(1n), transactions);
    const applied = await engine.apply(applyBlock(1n, transactions.length));

    const reference = referenceReplay(RAW.v9, RAW.v9.LedgerState.deserialize(blankGenesis()), {
      ...fixtureBlock(transactions),
      height: 1n,
      hash: at(1n).hash,
      parentHash: at(0n).hash,
      timestampMs: BigInt(T0) + 6_000n,
      parentTimestampMs: BigInt(T0),
    });
    expect(reference.types).toEqual(["system", "success", "success", "partialSuccess", "success"]);
    expect(hex(applied.stateRoot)).toBe(hex(RAW.v9.stateRoot(reference.state)));
    expect(hex(applied.stateKey)).toBe(hex(RAW.v9.stateKey(reference.state)));
    expect(applied.summary.zswapFirstFree).toBe(reference.state.zswap.firstFree);
    // The six tree values of the reference state, by the package's `stateTrees`.
    expect(applied.summary).toEqual(RAW.v9.stateTrees(reference.state));
    expect(applied.output.results.map((r) => r.outcome)).toEqual(["success", "success", "success", "partial", "success"]);
    // The call's log and the partial success's guaranteed segment's.
    expect(applied.output.logs.map((log) => [log.transaction, log.index])).toEqual([
      [2, 0],
      [3, 1],
    ]);
    expect([applied.ledger, applied.height, hex(applied.hash)]).toEqual(["v9", 1n, hex(at(1n).hash)]);
    expect(plainProblems(applied)).toEqual([]);
    expect(structuredClone(applied)).toEqual(applied);
    // The state after the block persisted, the one before released, in one batch with the new nodes.
    expect(applied.batch.rootCounts.map((c) => [hex(c.key), c.delta]).sort()).toEqual(
      [
        [hex(applied.stateKey), 1],
        [hex(zero.stateKey), -1],
      ].sort(),
    );
    expect(applied.batch.inserts.map((node) => hex(node.key))).toContain(hex(applied.stateKey));
  });

  it("skips a transaction the chain failed, as the outcomes say, and checks their number", { timeout: LONG }, async () => {
    const run = async (outcomes: readonly ChainOutcome[] | undefined) => {
      const { engine } = await atGenesis();
      const transactions = [zswapOutputTransaction(RAW.v9), zswapOutputTransaction(RAW.v9)];
      await engine.parse("v9", at(1n), transactions);
      const input = applyBlock(1n, 2, outcomes === undefined ? {} : { outcomes });
      const applied = await engine.apply(input);
      const reference = referenceReplay(RAW.v9, RAW.v9.LedgerState.deserialize(blankGenesis()), { ...input, transactions });
      expect(hex(applied.stateRoot)).toBe(hex(RAW.v9.stateRoot(reference.state)));
      return applied;
    };
    const skipped = await run(["success", "failure"]);
    expect(skipped.output.results.map((r) => r.outcome)).toEqual(["success", "failure"]);
    const replayed = await run(undefined);
    expect(replayed.output.results.map((r) => r.outcome)).toEqual(["success", "success"]);
    expect(hex(skipped.stateRoot)).not.toBe(hex(replayed.stateRoot));
    const { engine } = await atGenesis();
    await engine.parse("v9", at(1n), [zswapOutputTransaction(RAW.v9)]);
    await expect(engine.apply(applyBlock(1n, 1, { outcomes: ["success", "success"] }))).rejects.toThrow(RangeError);
  });

  it("gives block 0 both genesis cases: a genesis state that includes its transactions, and one that does not", { timeout: LONG }, async () => {
    const transactions = [systemTransaction("v9"), zswapOutputTransaction(RAW.v9)];
    const block0 = { ...fixtureBlock(transactions), height: 0n, hash: at(0n).hash, parentHash: new Uint8Array(32), parentTimestampMs: BigInt(T0) };
    const blank = RAW.v9.LedgerState.blank(NETWORK_ID);
    const included = referenceReplay(RAW.v9, blank, block0).state;

    // The genesis state already holds block 0's transactions: they run on an empty state for their results only.
    const first = new LedgerEngine({ load: loadLedgerPackage });
    await first.parse("v9", at(0n), transactions);
    const genesis = included.serialize();
    expect(hex(await first.genesisRoot("v9", genesis))).toBe(hex(RAW.v9.stateRoot(included)));
    const includes = await first.genesis({ ledger: "v9", ...at(0n), parentHash: new Uint8Array(32), timestampMs: BigInt(T0), transactions: 2, genesisState: genesis, includesBlockZero: true });
    expect(hex(includes.stateRoot)).toBe(hex(RAW.v9.stateRoot(included)));
    expect(includes.output.results.map((r) => r.outcome)).toEqual(["success", "success"]);
    expect(includes.output.events.map((e) => e.kind)).toContain("zswap-output");

    // It does not: they are applied to it.
    const second = new LedgerEngine({ load: loadLedgerPackage });
    await second.parse("v9", at(0n), transactions);
    const applies = await second.genesis({
      ledger: "v9",
      ...at(0n),
      parentHash: new Uint8Array(32),
      timestampMs: BigInt(T0),
      transactions: 2,
      genesisState: genesis,
      includesBlockZero: false,
    });
    const twice = referenceReplay(RAW.v9, RAW.v9.LedgerState.deserialize(genesis), block0).state;
    expect(hex(applies.stateRoot)).toBe(hex(RAW.v9.stateRoot(twice)));
    expect(hex(applies.stateRoot)).not.toBe(hex(includes.stateRoot));
    expect(applies.batch.rootCounts.map((c) => [hex(c.key), c.delta])).toEqual([[hex(applies.stateKey), 1]]);

    // A genesis state of another network: its own id makes the empty state, so its transactions — of that network —
    // apply there (with the adapter's own id, "undeployed", they would be malformed: a failure).
    const preview = new LedgerEngine({ load: loadLedgerPackage });
    const other = RAW.v9.LedgerState.blank("preview").serialize();
    const token = RAW.v9.shieldedToken().raw;
    const output = RAW.v9.ZswapOutput.new(RAW.v9.createShieldedCoinInfo(token, 10n), 0, RAW.v9.sampleCoinPublicKey(), RAW.v9.sampleEncryptionPublicKey());
    const previewOutput = RAW.v9.Transaction.fromParts("preview", RAW.v9.ZswapOffer.fromOutput(output, token, 10n), undefined, undefined)
      .eraseProofs()
      .serialize();
    await preview.parse("v9", at(0n), [previewOutput]);
    const previewZero = await preview.genesis({ ledger: "v9", ...at(0n), parentHash: new Uint8Array(32), timestampMs: BigInt(T0), transactions: 1, genesisState: other, includesBlockZero: true });
    expect(hex(previewZero.stateRoot)).toBe(hex(RAW.v9.stateRoot(RAW.v9.LedgerState.blank("preview"))));
    expect(previewZero.output.results.map((r) => r.outcome)).toEqual(["success"]);
  });

  it("gives block 0 the parameters of the genesis state that includes its transactions, not the empty state's", { timeout: LONG }, async () => {
    // A chain's genesis state may hold parameters that applying block 0 to an empty state does not give (Mainnet's,
    // whose block 0 has no transaction). Here it is the state after two blocks, whose fee prices moved twice.
    const transactions = [systemTransaction("v9"), zswapOutputTransaction(RAW.v9)];
    const block0 = { ...fixtureBlock(transactions), height: 0n, hash: at(0n).hash, parentHash: new Uint8Array(32), parentTimestampMs: BigInt(T0) };
    const once = referenceReplay(RAW.v9, RAW.v9.LedgerState.blank(NETWORK_ID), block0).state;
    const genesis = referenceReplay(RAW.v9, once, { ...fixtureBlock([zswapOutputTransaction(RAW.v9)]), height: 1n }).state;
    const parameters = hex(genesis.parameters.serialize());
    expect(parameters).not.toBe(hex(once.parameters.serialize()));

    const engine = new LedgerEngine({ load: loadLedgerPackage });
    await engine.parse("v9", at(0n), transactions);
    const zero = await engine.genesis({ ledger: "v9", ...at(0n), parentHash: new Uint8Array(32), timestampMs: BigInt(T0), transactions: 2, genesisState: genesis.serialize(), includesBlockZero: true });
    expect(hex(zero.stateRoot)).toBe(hex(RAW.v9.stateRoot(genesis)));
    expect(hex(zero.output.parameters)).toBe(parameters);
    const values = zero.output.parameterValues;
    if ("unread" in values) throw new Error(values.unread);
    for (const name of FEE_PRICE_NAMES) expect(fixedPointNumber(values.feePrices[name])).toBe(genesis.parameters.feePrices[name]);
    // The block's results are still its own.
    expect(zero.output.results.map((r) => r.outcome)).toEqual(["success", "success"]);
  });

  it("leaves no state when block 0 cannot be applied (a system transaction that fails cannot be replayed)", { timeout: LONG }, async () => {
    const engine = new LedgerEngine({ load: loadLedgerPackage });
    const failing = [failingSystemTransaction("v9")];
    await engine.parse("v9", at(0n), failing);
    const input = { ledger: "v9" as const, ...at(0n), parentHash: new Uint8Array(32), timestampMs: BigInt(T0), transactions: 1, genesisState: blankGenesis() };
    await expect(engine.genesis({ ...input, includesBlockZero: false })).rejects.toThrow(/system transaction 0 of block 0 failed/);
    await expect(engine.genesis({ ...input, includesBlockZero: true })).rejects.toThrow(/system transaction 0 of block 0 failed/);
    expect(engine.holds()).toMatchObject({ committed: null, pending: null });
    await expect(engine.genesis({ ...input, height: 1n, includesBlockZero: true })).rejects.toThrow(RangeError);
  });

  it("returns the same result for the same block again (a retried height), and discards a pending one for another", { timeout: LONG }, async () => {
    const { engine } = await atGenesis();
    const transactions = [zswapOutputTransaction(RAW.v9)];
    await engine.parse("v9", at(1n), transactions);
    const apply = vi.spyOn(RAW.v9.LedgerState.prototype, "apply");
    try {
      const first = await engine.apply(applyBlock(1n, 1));
      const calls = apply.mock.calls.length;
      const again = await engine.apply(applyBlock(1n, 1));
      expect(again).toEqual(first);
      expect(apply.mock.calls.length).toBe(calls);
      // Another block at that height (not a finalized one, but a test of the rule): applied anew from the state at 0.
      await engine.parse("v9", { height: 1n, hash: hash(0xee) }, transactions);
      const other = await engine.apply(applyBlock(1n, 1, { hash: hash(0xee) }));
      expect(apply.mock.calls.length).toBe(calls + 1);
      expect(hex(other.hash)).toBe(hex(hash(0xee)));
      expect(engine.holds().pending).toEqual({ height: 1n, hash: hash(0xee) });
    } finally {
      apply.mockRestore();
    }
  });

  it("applies only on the state committed at h − 1, of the block's ledger and parent, with its parse", { timeout: LONG }, async () => {
    const fresh = new LedgerEngine({ load: loadLedgerPackage });
    await expect(fresh.apply(applyBlock(1n, 0))).rejects.toThrow(/holds no state/);
    const { engine } = await atGenesis();
    await expect(engine.apply(applyBlock(2n, 0))).rejects.toThrow(/at 0, not 1/);
    await expect(engine.apply(applyBlock(1n, 0, { parentHash: hash(0x77) }))).rejects.toThrow(/parent/);
    await expect(engine.apply(applyBlock(1n, 0, { ledger: "v8" }))).rejects.toThrow(/v8.*v9|conversion/);
    await expect(engine.apply(applyBlock(1n, 2))).rejects.toThrow(/parsed 0 transactions/);
    await expect(
      engine.genesis({ ledger: "v9", ...at(0n), parentHash: new Uint8Array(32), timestampMs: 0n, transactions: 0, genesisState: blankGenesis(), includesBlockZero: true }),
    ).rejects.toThrow(/block 0/);
    // Committed blocks move on; a commit of a block not pending changes nothing, as when the callbacks are delivered
    // again after a restart.
    expect(engine.commit(at(5n))).toBe(false);
    const one = await engine.apply(applyBlock(1n, 0));
    expect(engine.holds()).toMatchObject({ committed: at(0n), pending: at(1n) });
    expect(engine.commit(at(1n))).toBe(true);
    expect(engine.holds()).toMatchObject({ committed: at(1n), pending: null });
    const two = await engine.apply(applyBlock(2n, 0));
    expect(two.batch.rootCounts.map((c) => [hex(c.key), c.delta]).sort()).toEqual(
      [
        [hex(two.stateKey), 1],
        [hex(one.stateKey), -1],
      ].sort(),
    );
  });

  it("builds a contract's zswap state key again only when the state's zswap tree changed, and persists it in every block that names the contract", { timeout: LONG }, async () => {
    // The real v9 adapter, its calls of `contractZswapStateKey` counted.
    let built = 0;
    const counting = async (ledger: LedgerName, options: LedgerPackageOptions): Promise<LedgerPackage> => {
      const real = await loadLedgerPackage(ledger, options);
      return {
        ...real,
        contractZswapStateKey: (state, address) => {
          built += 1;
          return real.contractZswapStateKey(state, address);
        },
      };
    };
    const { engine } = await atGenesis(new LedgerEngine({ load: counting }));
    const contract = await contractFixture(RAW.v9);
    const contracts = [contract.address];
    const rootChange = (applied: AppliedState, key: Uint8Array | null): number | undefined =>
      applied.batch.rootCounts.find((count) => key !== null && hex(count.key) === hex(key))?.delta;
    const blocks = [
      [contract.deploy, zswapOutputTransaction(RAW.v9)],
      [callTransaction(RAW.v9, contract, logProgram([cellValue(Uint8Array.of(7))]))],
      [zswapOutputTransaction(RAW.v9)],
    ];
    // The oracle: an engine given the same blocks and told of the contract at block `height` only. It has no key of
    // the contract by then, so the package builds the key from that block's state.
    const alwaysBuilt = async (height: number): Promise<string> => {
      const { engine: other } = await atGenesis();
      let applied: AppliedState | undefined;
      for (const [index, transactions] of blocks.slice(0, height).entries()) {
        const block = at(BigInt(index + 1));
        await other.parse("v9", block, transactions);
        applied = await other.apply(applyBlock(block.height, transactions.length, index + 1 === height ? { contracts } : {}));
        other.commit(block);
      }
      return hex(applied?.contracts[0]?.zswapStateKey as Uint8Array);
    };
    // Block 1 deploys the contract and adds a zswap output: the key is built.
    await engine.parse("v9", at(1n), blocks[0] as Uint8Array[]);
    const one = await engine.apply(applyBlock(1n, 2, { contracts }));
    engine.commit(at(1n));
    const first = one.contracts[0]?.zswapStateKey ?? null;
    expect(first).not.toBeNull();
    expect(built).toBe(1);
    expect(rootChange(one, first)).toBe(1);
    // Block 2 calls the contract and adds no commitment: the same zswap tree, so the same key, not built again, and
    // persisted again all the same.
    await engine.parse("v9", at(2n), blocks[1] as Uint8Array[]);
    const two = await engine.apply(applyBlock(2n, 1, { contracts }));
    engine.commit(at(2n));
    expect(two.summary.zswapFirstFree).toBe(one.summary.zswapFirstFree);
    expect(hex(two.summary.zswapRoot)).toBe(hex(one.summary.zswapRoot));
    expect(built).toBe(1);
    expect(hex(two.contracts[0]?.zswapStateKey as Uint8Array)).toBe(hex(first as Uint8Array));
    expect(hex(two.contracts[0]?.zswapStateKey as Uint8Array)).toBe(await alwaysBuilt(2));
    expect(rootChange(two, first)).toBe(1);
    // Block 3 adds a zswap output: the tree changed, and the key is built again and is another.
    await engine.parse("v9", at(3n), blocks[2] as Uint8Array[]);
    const three = await engine.apply(applyBlock(3n, 1, { contracts }));
    expect(three.summary.zswapFirstFree).not.toBe(two.summary.zswapFirstFree);
    expect(built).toBe(2);
    expect(hex(three.contracts[0]?.zswapStateKey as Uint8Array)).not.toBe(hex(first as Uint8Array));
    expect(hex(three.contracts[0]?.zswapStateKey as Uint8Array)).toBe(await alwaysBuilt(3));
    // A contract the state does not hold has no key, and nothing is kept for it: asked again at every block.
    const absent = [new Uint8Array(32).fill(0x5a)];
    engine.commit(at(3n));
    const four = await engine.apply(applyBlock(4n, 0, { contracts: absent }));
    engine.commit(at(4n));
    const five = await engine.apply(applyBlock(5n, 0, { contracts: absent }));
    expect([four.contracts[0]?.zswapStateKey, five.contracts[0]?.zswapStateKey]).toEqual([null, null]);
    expect(built).toBe(4);
  });

  it("gives no zswap state key for a contract that a block applied in place of a pending one does not hold, with the same zswap tree", { timeout: LONG }, async () => {
    const counting = countingZswapKeys();
    const { engine } = await atGenesis(new LedgerEngine({ load: counting.load }));
    const contract = await contractFixture(RAW.v9);
    const contracts = [contract.address];
    // Block 1 deploys the contract, which adds no commitment, and stays pending: the contract's keys are built.
    await engine.parse("v9", at(1n), [contract.deploy]);
    const deployed = await engine.apply(applyBlock(1n, 1, { contracts }));
    const kept = deployed.contracts[0]?.zswapStateKey ?? null;
    expect(kept).not.toBeNull();
    expect(counting.built()).toBe(1);
    // Another block 1 on the same parent, in which the deploy failed: the pending state is dropped, and the state
    // applied in its place does not hold the contract. Its zswap tree is the same (empty).
    const other = { height: 1n, hash: hash(0xee) };
    await engine.parse("v9", other, [contract.deploy]);
    const failed = await engine.apply(applyBlock(1n, 1, { ...other, outcomes: ["failure"], contracts }));
    expect(engine.holds()).toMatchObject({ committed: at(0n), pending: other });
    expect(failed.summary.zswapFirstFree).toBe(deployed.summary.zswapFirstFree);
    expect(hex(failed.summary.zswapRoot)).toBe(hex(deployed.summary.zswapRoot));
    expect(failed.contracts).toEqual([{ address: contract.address, stateKey: null, zswapStateKey: null }]);
    expect(failed.batch.rootCounts.some((count) => hex(count.key) === hex(kept as Uint8Array))).toBe(false);
    expect(contractRowsOf(failed)).toEqual([]);
  });

  it("gives no zswap state key for a contract that a state loaded in place of the one held does not hold, with the same zswap tree", { timeout: LONG }, async () => {
    const counting = countingZswapKeys();
    const stored = new Map<string, StoredNode>();
    const keep = (applied: AppliedState): AppliedState => {
      for (const node of applied.batch.inserts) stored.set(hex(node.key), node);
      return applied;
    };
    const { engine, zero } = await atGenesis(new LedgerEngine({ load: counting.load, store: { get: (key) => stored.get(hex(key)) ?? null } }));
    keep(zero);
    const contract = await contractFixture(RAW.v9);
    const contracts = [contract.address];
    // Block 1 deploys the contract, which adds no commitment, and commits: the contract's keys are built.
    await engine.parse("v9", at(1n), [contract.deploy]);
    const deployed = keep(await engine.apply(applyBlock(1n, 1, { contracts })));
    expect(engine.commit(at(1n))).toBe(true);
    const kept = deployed.contracts[0]?.zswapStateKey ?? null;
    expect(kept).not.toBeNull();
    expect(counting.built()).toBe(1);
    // The state at 0, from before the deploy, loaded by its key, then another block 1 on it in which the deploy failed.
    expect((await engine.load({ ledger: "v9", ...at(0n), stateKey: zero.stateKey })).loaded).toBe(true);
    const other = { height: 1n, hash: hash(0xee) };
    await engine.parse("v9", other, [contract.deploy]);
    const failed = await engine.apply(applyBlock(1n, 1, { ...other, outcomes: ["failure"], contracts }));
    expect(failed.summary.zswapFirstFree).toBe(deployed.summary.zswapFirstFree);
    expect(hex(failed.summary.zswapRoot)).toBe(hex(deployed.summary.zswapRoot));
    expect(failed.contracts).toEqual([{ address: contract.address, stateKey: null, zswapStateKey: null }]);
    expect(failed.batch.rootCounts.some((count) => hex(count.key) === hex(kept as Uint8Array))).toBe(false);
    expect(contractRowsOf(failed)).toEqual([]);
  });

  it("builds a contract's zswap state key again after the engine abandons the state it was built from: pending states dropped, a state loaded in place, a failed apply", { timeout: LONG }, async () => {
    let failFlush = false;
    const counting = countingZswapKeys((real) => ({
      flush: () => {
        const batch = real.flush();
        if (!failFlush) return batch;
        failFlush = false;
        throw new Error("the flush failed");
      },
    }));
    const stored = new Map<string, StoredNode>();
    const keep = (applied: AppliedState): AppliedState => {
      for (const node of applied.batch.inserts) stored.set(hex(node.key), node);
      return applied;
    };
    const { engine, zero } = await atGenesis(new LedgerEngine({ load: counting.load, store: { get: (key) => stored.get(hex(key)) ?? null } }));
    keep(zero);
    const contract = await contractFixture(RAW.v9);
    const contracts = [contract.address];
    const keyOf = (applied: AppliedState): string => hex(applied.contracts[0]?.zswapStateKey as Uint8Array);
    // Block 1 deploys the contract and stays pending: built.
    await engine.parse("v9", at(1n), [contract.deploy]);
    const first = keyOf(await engine.apply(applyBlock(1n, 1, { contracts })));
    expect(counting.built()).toBe(1);
    // Another block 1 with the same deploy: the pending state is dropped, so the key is built again (the same tree
    // and contract, so the same key).
    const other = { height: 1n, hash: hash(0xee) };
    await engine.parse("v9", other, [contract.deploy]);
    expect(keyOf(keep(await engine.apply(applyBlock(1n, 1, { ...other, contracts }))))).toBe(first);
    expect(counting.built()).toBe(2);
    expect(engine.commit(other)).toBe(true);
    // Block 2 names the contract and adds nothing: kept.
    const two = keep(await engine.apply(applyBlock(2n, 0, { parentHash: other.hash, contracts })));
    expect(keyOf(two)).toBe(first);
    expect(counting.built()).toBe(2);
    expect(engine.commit(at(2n))).toBe(true);
    // Block 3's apply fails after the kept key was used: the key is built again when block 3 is applied again.
    failFlush = true;
    await expect(engine.apply(applyBlock(3n, 0, { contracts }))).rejects.toThrow(/the flush failed/);
    expect(counting.built()).toBe(2);
    expect(keyOf(keep(await engine.apply(applyBlock(3n, 0, { contracts }))))).toBe(first);
    expect(counting.built()).toBe(3);
    expect(engine.commit(at(3n))).toBe(true);
    // The state at 2 loaded by its key in place of the one at 3: the key is built again for block 3.
    expect((await engine.load({ ledger: "v9", ...at(2n), stateKey: two.stateKey })).loaded).toBe(true);
    expect(keyOf(await engine.apply(applyBlock(3n, 0, { contracts })))).toBe(first);
    expect(counting.built()).toBe(4);
  });

  it("keeps the zswap state keys of as many contracts as its bound, drops the least recently used, and builds a dropped one again", { timeout: LONG }, async () => {
    expect(ZSWAP_KEYS_KEPT).toBe(16_384);
    expect(() => new LedgerEngine({ load: loadLedgerPackage, zswapKeysKept: -1 })).toThrow(RangeError);
    expect(() => new LedgerEngine({ load: loadLedgerPackage, zswapKeysKept: 1.5 })).toThrow(RangeError);
    const counting = countingZswapKeys();
    const { engine } = await atGenesis(new LedgerEngine({ load: counting.load, zswapKeysKept: 2 }));
    const [one, two, three] = await Promise.all([contractFixture(RAW.v9), contractFixture(RAW.v9), contractFixture(RAW.v9)]);
    const named = async (height: bigint, contracts: Uint8Array[], transactions: Uint8Array[] = []): Promise<AppliedState> => {
      if (transactions.length > 0) await engine.parse("v9", at(height), transactions);
      const applied = await engine.apply(applyBlock(height, transactions.length, { contracts }));
      expect(engine.commit(at(height))).toBe(true);
      return applied;
    };
    // Block 1 deploys the three, each named: three keys built, two kept (the first is dropped as the third is kept).
    const deployed = await named(1n, [one.address, two.address, three.address], [one.deploy, two.deploy, three.deploy]);
    expect(counting.built()).toBe(3);
    // The second is used: kept, and now the most recently used.
    expect(hex((await named(2n, [two.address])).contracts[0]?.zswapStateKey as Uint8Array)).toBe(hex(deployed.contracts[1]?.zswapStateKey as Uint8Array));
    expect(counting.built()).toBe(3);
    // The first was dropped: built again, and kept in place of the least recently used, the third.
    await named(3n, [one.address]);
    expect(counting.built()).toBe(4);
    // The second is still kept (the order is by use, not by when a key was first kept).
    await named(4n, [two.address]);
    expect(counting.built()).toBe(4);
    // The third was dropped: built again, the same key as at its deploy (nothing changed its tree).
    const again = await named(5n, [three.address]);
    expect(counting.built()).toBe(5);
    expect(hex(again.contracts[0]?.zswapStateKey as Uint8Array)).toBe(hex(deployed.contracts[2]?.zswapStateKey as Uint8Array));
    // A bound of 0 keeps none.
    const none = countingZswapKeys();
    const { engine: keepsNone } = await atGenesis(new LedgerEngine({ load: none.load, zswapKeysKept: 0 }));
    await keepsNone.parse("v9", at(1n), [one.deploy]);
    await keepsNone.apply(applyBlock(1n, 1, { contracts: [one.address] }));
    keepsNone.commit(at(1n));
    await keepsNone.apply(applyBlock(2n, 0, { contracts: [one.address] }));
    expect(none.built()).toBe(2);
  });

  it("builds a contract's zswap state key again for the same first free index with another root, and for the same root with another index", { timeout: LONG }, async () => {
    // On one chain a tree with a new leaf has both another index and another root, so each comparison of `#zswapKey`
    // is shown alone with a summary the package is made to give: the real tree stays as block 1 left it.
    let change: ((summary: StateSummary) => StateSummary) | undefined;
    const counting = countingZswapKeys((real) => ({
      stateSummary: (state) => (change ?? ((summary: StateSummary) => summary))(real.stateSummary(state)),
    }));
    const { engine } = await atGenesis(new LedgerEngine({ load: counting.load }));
    const contract = await contractFixture(RAW.v9);
    const contracts = [contract.address];
    await engine.parse("v9", at(1n), [contract.deploy, zswapOutputTransaction(RAW.v9)]);
    const one = await engine.apply(applyBlock(1n, 2, { contracts }));
    expect(engine.commit(at(1n))).toBe(true);
    expect(counting.built()).toBe(1);
    const key = hex(one.contracts[0]?.zswapStateKey as Uint8Array);
    // Block 2: the same first free index, another root.
    const otherRoot = (summary: StateSummary): StateSummary => ({ ...summary, zswapRoot: Uint8Array.from(summary.zswapRoot, (byte) => byte ^ 0xff) });
    change = otherRoot;
    const two = await engine.apply(applyBlock(2n, 0, { contracts }));
    expect(engine.commit(at(2n))).toBe(true);
    expect(two.summary.zswapFirstFree).toBe(one.summary.zswapFirstFree);
    expect(hex(two.summary.zswapRoot)).not.toBe(hex(one.summary.zswapRoot));
    expect(counting.built()).toBe(2);
    // Block 3: the root block 2 gave, another first free index.
    change = (summary) => ({ ...otherRoot(summary), zswapFirstFree: summary.zswapFirstFree + 1n });
    const three = await engine.apply(applyBlock(3n, 0, { contracts }));
    expect(hex(three.summary.zswapRoot)).toBe(hex(two.summary.zswapRoot));
    expect(three.summary.zswapFirstFree).not.toBe(two.summary.zswapFirstFree);
    expect(counting.built()).toBe(3);
    // The real tree did not change, so the package gives the same key each time.
    expect([two, three].map((applied) => hex(applied.contracts[0]?.zswapStateKey as Uint8Array))).toEqual([key, key]);
  });

  it("builds a contract's zswap state key again in another package, at the first block of an upgrade within v9", { timeout: LONG }, async () => {
    // The v9 package under two names, `v9-rc5` and `v9`: two adapters over one package, so a state of one loads in
    // the other from memory, as an upgrade within v9 loads the state at U by its key in F's package.
    const counting = countingZswapKeys();
    const named = async (ledger: LedgerName, options: LedgerPackageOptions): Promise<LedgerPackage> => ({ ...(await counting.load("v9", options)), ledger });
    const engine = new LedgerEngine({ load: named, store: { get: () => null } });
    await engine.genesis({
      ledger: "v9-rc5",
      ...at(0n),
      parentHash: new Uint8Array(32),
      timestampMs: BigInt(T0),
      transactions: 0,
      genesisState: blankGenesis(),
      includesBlockZero: true,
    });
    expect(engine.commit(at(0n))).toBe(true);
    const contract = await contractFixture(RAW.v9);
    const contracts = [contract.address];
    await engine.parse("v9-rc5", at(1n), [contract.deploy]);
    const one = await engine.apply(applyBlock(1n, 1, { ledger: "v9-rc5", contracts }));
    expect(engine.commit(at(1n))).toBe(true);
    expect(counting.built()).toBe(1);
    // Block 2, the upgrade's first block, adds nothing: the same tree, but another package, so built again.
    const two = await engine.apply(applyBlock(2n, 0, { contracts }));
    expect(two.ledger).toBe("v9");
    expect(hex(two.summary.zswapRoot)).toBe(hex(one.summary.zswapRoot));
    expect(counting.built()).toBe(2);
    expect(hex(two.contracts[0]?.zswapStateKey as Uint8Array)).toBe(hex(one.contracts[0]?.zswapStateKey as Uint8Array));
    // Block 3 in the same package: kept.
    expect(engine.commit(at(2n))).toBe(true);
    await engine.apply(applyBlock(3n, 0, { contracts }));
    expect(counting.built()).toBe(2);
  });

  it("gives no zswap state key, kept or not, for a contract that a later state of the same chain does not hold", { timeout: LONG }, async () => {
    // No ledger removes a contract, so on one chain a state after one that holds it holds it too: the package is made
    // to answer that block 2's state does not, with the zswap tree unchanged.
    let absent = false;
    const counting = countingZswapKeys((real) => ({
      contractStateKey: (state, address) => (absent ? null : real.contractStateKey(state, address)),
      contractZswapStateKey: (state, address) => (absent ? null : real.contractZswapStateKey(state, address)),
    }));
    const { engine } = await atGenesis(new LedgerEngine({ load: counting.load }));
    const contract = await contractFixture(RAW.v9);
    const contracts = [contract.address];
    await engine.parse("v9", at(1n), [contract.deploy]);
    const one = await engine.apply(applyBlock(1n, 1, { contracts }));
    expect(engine.commit(at(1n))).toBe(true);
    expect(one.contracts[0]?.zswapStateKey).not.toBeNull();
    expect(counting.built()).toBe(1);
    absent = true;
    const two = await engine.apply(applyBlock(2n, 0, { contracts }));
    expect(hex(two.summary.zswapRoot)).toBe(hex(one.summary.zswapRoot));
    expect(two.contracts).toEqual([{ address: contract.address, stateKey: null, zswapStateKey: null }]);
    expect(counting.built()).toBe(2);
    expect(contractRowsOf(two)).toEqual([]);
  });

  it("keeps each contract's own zswap state key: two contracts that own other commitments do not share one", { timeout: LONG }, async () => {
    const counting = countingZswapKeys();
    const { engine } = await atGenesis(new LedgerEngine({ load: counting.load }));
    const [first, second] = await Promise.all([contractFixture(RAW.v9), contractFixture(RAW.v9)]);
    const contracts = [first.address, second.address];
    const blocks = [
      [first.deploy, second.deploy],
      [contractReceiveTransaction(RAW.v9, first), contractReceiveTransaction(RAW.v9, second)],
      [callTransaction(RAW.v9, first, logProgram([cellValue(Uint8Array.of(7))]))],
    ];
    const applied: AppliedState[] = [];
    const built: number[] = [];
    for (const [index, transactions] of blocks.entries()) {
      const block = at(BigInt(index + 1));
      await engine.parse("v9", block, transactions);
      applied.push(await engine.apply(applyBlock(block.height, transactions.length, { contracts })));
      expect(engine.commit(block)).toBe(true);
      built.push(counting.built());
    }
    const keys = applied.map((block) => block.contracts.map((contract) => hex(contract.zswapStateKey as Uint8Array)));
    // Block 1: neither owns a commitment, so each filtered tree is the whole tree collapsed: the same key for both,
    // each built.
    expect(keys[0]?.[0]).toBe(keys[0]?.[1]);
    // Block 2: each receives a coin, a leaf with its address beside it: each key built again, and they differ.
    expect(applied[1]?.output.results.map((result) => result.outcome)).toEqual(["success", "success"]);
    expect(applied[1]?.summary.zswapFirstFree).toBe(2n);
    expect(keys[1]?.[0]).not.toBe(keys[1]?.[1]);
    // Block 3 adds no commitment: both kept, each its own, each the key built from block 3's state.
    expect(built).toEqual([2, 4, 4]);
    expect(keys[2]).toEqual(keys[1]);
    for (const [index, address] of contracts.entries()) expect(keys[2]?.[index]).toBe(await zswapKeyBuiltAt(blocks, 3, address));
  });

  it("gives block 0 again while pending, with its outcomes, and refuses a parse of another ledger", { timeout: LONG }, async () => {
    const engine = new LedgerEngine({ load: loadLedgerPackage });
    const transactions = [zswapOutputTransaction(RAW.v9)];
    await engine.parse("v9", at(0n), transactions);
    const input = {
      ledger: "v9" as const,
      ...at(0n),
      parentHash: new Uint8Array(32),
      timestampMs: BigInt(T0),
      transactions: 1,
      outcomes: ["success"] as const,
      genesisState: blankGenesis(),
      includesBlockZero: false,
    };
    const zero = await engine.genesis(input);
    expect(await engine.genesis(input)).toBe(zero);
    expect(zero.output.results.map((r) => r.outcome)).toEqual(["success"]);
    const other = new LedgerEngine({ load: loadLedgerPackage });
    await other.parse("v9", at(0n), transactions);
    await expect(other.genesis({ ...input, ledger: "v8" })).rejects.toThrow(/parsed 1 transactions of it with v9, not 1/);
  });

  it("drops kept parses of committed heights and of dropped best blocks", { timeout: LONG }, async () => {
    const { engine } = await atGenesis();
    await engine.parse("v9", at(1n), [zswapOutputTransaction(RAW.v9)]);
    await engine.parse("v9", at(2n), [zswapOutputTransaction(RAW.v9)]);
    await engine.parse("v9", { height: 2n, hash: hash(0xbb) }, [zswapOutputTransaction(RAW.v9)]);
    await engine.parse("v9", at(3n), []);
    await engine.parse("v9", { height: 2n, hash: hash(0x00) }, [zswapOutputTransaction(RAW.v9)]);
    await engine.parse("v9", { height: 0n, hash: hash(0xff) }, [zswapOutputTransaction(RAW.v9)]);
    // By height, then by hash.
    expect(engine.holds().parsed).toEqual([hex(hash(0xff)), hex(at(1n).hash), hex(hash(0x00)), hex(at(2n).hash), hex(hash(0xbb))]);
    expect(await engine.release({ hashes: [hash(0x00), hash(0xff)] })).toBe(2);
    expect(engine.holds().parsed).toHaveLength(3);
    expect(await engine.release({ hashes: [hash(0xbb)] })).toBe(1);
    expect(await engine.release({ upTo: 1n })).toBe(1);
    expect(engine.holds().parsed).toEqual([hex(at(2n).hash)]);
    expect(await engine.release({ upTo: 5n, hashes: [hash(0x01)] })).toBe(1);
    expect(engine.holds().parsed).toEqual([]);
  });

  it("hands the adapter each block's times, the rule and outcomes as given; block 0 its own time as its parent's", { timeout: LONG }, async () => {
    const inputs: ApplyInput[] = [];
    const engine = new LedgerEngine({
      load: async (ledger, options) => {
        const adapter = await loadLedgerPackage(ledger, options);
        return { ...adapter, apply: (state, input) => (inputs.push(input), adapter.apply(state, input)) };
      },
    });
    await engine.parse("v9", at(0n), [zswapOutputTransaction(RAW.v9)]);
    await engine.genesis({ ledger: "v9", ...at(0n), parentHash: new Uint8Array(32), timestampMs: BigInt(T0), transactions: 1, genesisState: blankGenesis(), includesBlockZero: false });
    engine.commit(at(0n));
    await engine.parse("v9", at(1n), [zswapOutputTransaction(RAW.v9)]);
    await engine.apply(applyBlock(1n, 1, { firstRegularAtParentTime: true, parentTimestampMs: 77n, outcomes: ["partial"] }));
    expect(inputs.map((i) => [i.height, i.timestampMs, i.parentTimestampMs, i.firstRegularAtParentTime, i.outcomes])).toEqual([
      [0n, BigInt(T0), BigInt(T0), false, undefined],
      [1n, BigInt(T0) + 6_000n, 77n, true, ["partial"]],
    ]);
  });

  it("installs its node store in the package at the first block, once, by loading the state it just made", { timeout: LONG }, async () => {
    const loads: string[] = [];
    const asked: Uint8Array[] = [];
    const store = { get: (key: Uint8Array) => (asked.push(key), null) };
    const engine = new LedgerEngine({
      store,
      load: async (ledger, options) => {
        const adapter = await loadLedgerPackage(ledger, options);
        return {
          ...adapter,
          load: (key, given) => {
            // The store given is the engine's, which asks the one above for a node it does not hold.
            const before = asked.length;
            given.get(hash(0xee));
            loads.push(`${hex(key)} ${asked.length === before + 1}`);
            return adapter.load(key, given);
          },
        };
      },
    });
    const zero = await engine.genesis({ ledger: "v9", ...at(0n), parentHash: new Uint8Array(32), timestampMs: BigInt(T0), transactions: 0, genesisState: blankGenesis(), includesBlockZero: true });
    engine.commit(at(0n));
    await engine.apply(applyBlock(1n, 0));
    expect(loads).toEqual([`${hex(zero.stateKey)} true`]);
    // Without a store (the main thread's engine), nothing is installed.
    const plain = new LedgerEngine({ load: loadLedgerPackage });
    await plain.genesis({ ledger: "v9", ...at(0n), parentHash: new Uint8Array(32), timestampMs: BigInt(T0), transactions: 0, genesisState: blankGenesis(), includesBlockZero: true });
  });

  it("loads each ledger's adapter once, and again after a failed load", async () => {
    const loads: string[] = [];
    let fail = true;
    const load = async (ledger: LedgerName, options: LedgerPackageOptions): Promise<LedgerPackage> => {
      loads.push(`${ledger} ${options.networkId}`);
      if (fail) {
        fail = false;
        throw new Error("no package here");
      }
      return loadLedgerPackage(ledger, options);
    };
    const engine = new LedgerEngine({ load });
    await expect(engine.parse("v9", at(1n), [zswapOutputTransaction(RAW.v9)])).rejects.toThrow(/no package here/);
    await engine.parse("v9", at(1n), [zswapOutputTransaction(RAW.v9)]);
    await engine.parse("v9", at(2n), [zswapOutputTransaction(RAW.v9)]);
    // A block without transactions loads nothing.
    await engine.parse("v8", at(3n), []);
    expect(loads).toEqual(["v9 undeployed", "v9 undeployed"]);
  });

  it("loads a state by its key from the store it is given (the node-store bridge's side)", { timeout: LONG }, async () => {
    const { engine, zero } = await atGenesis();
    const stored = new Map(zero.batch.inserts.map((node) => [hex(node.key), node]));
    const asked: string[] = [];
    const reading = new LedgerEngine({
      load: loadLedgerPackage,
      store: {
        get(key) {
          asked.push(hex(key));
          return stored.get(hex(key)) ?? null;
        },
      },
    });
    const loaded = await reading.load({ ledger: "v9", ...at(0n), stateKey: zero.stateKey });
    expect(hex(loaded.stateRoot)).toBe(hex(zero.stateRoot));
    await engine.parse("v9", at(1n), [zswapOutputTransaction(RAW.v9)]);
    const one = await engine.apply(applyBlock(1n, 1));
    expect(one.batch.inserts.length).toBeGreaterThan(0);
    engine.commit(at(1n));
    // Loading again replaces the state it held.
    expect(hex((await reading.load({ ledger: "v9", ...at(0n), stateKey: zero.stateKey })).stateRoot)).toBe(hex(zero.stateRoot));
    expect(reading.holds()).toMatchObject({ committed: at(0n), pending: null });
    // In this thread the package already holds the nodes in memory; a fresh worker reads them (worker-host.test.ts).
    expect(asked.length).toBeLessThanOrEqual(1);
    await expect(new LedgerEngine({ load: loadLedgerPackage }).load({ ledger: "v9", ...at(0n), stateKey: zero.stateKey })).rejects.toThrow(
      /no node store/,
    );
    void engine;
  });

  it("resets at each multiple of the interval: the state freed, every package emptied, the state loaded again from its key", { timeout: LONG }, async () => {
    expect(() => new LedgerEngine({ load: loadLedgerPackage, resetInterval: -1n })).toThrow(RangeError);
    const events: string[] = [];
    const load: LedgerLoader = async (ledger, options) => {
      const adapter = await loadLedgerPackage(ledger, options);
      return {
        ...adapter,
        load: (key, given) => {
          events.push(`load ${hex(key)}`);
          return adapter.load(key, given);
        },
        dispose: (state) => {
          events.push("dispose");
          adapter.dispose(state);
        },
        evict: (keys) => {
          if (events.at(-1) !== "forget") events.push("forget");
          adapter.evict(keys);
        },
      };
    };
    const stored = new Map<string, StoredNode>();
    const store = { get: (key: Uint8Array) => stored.get(hex(key)) ?? null };
    // Every 2 blocks; the oracle never resets.
    const { engine, zero } = await atGenesis(new LedgerEngine({ load, store, resetInterval: 2n }));
    const { engine: oracle } = await atGenesis(new LedgerEngine({ load: loadLedgerPackage, store, resetInterval: 0n }));
    for (const node of zero.batch.inserts) stored.set(hex(node.key), node);
    const step = async (height: bigint, transactions: Uint8Array[] = [], commit = true): Promise<AppliedState> => {
      if (transactions.length > 0) await Promise.all([engine.parse("v9", at(height), transactions), oracle.parse("v9", at(height), transactions)]);
      const applied = await engine.apply(applyBlock(height, transactions.length));
      for (const node of applied.batch.inserts) stored.set(hex(node.key), node);
      expect(hex(applied.stateRoot)).toBe(hex((await oracle.apply(applyBlock(height, transactions.length))).stateRoot));
      if (commit) expect([engine.commit(at(height)), oracle.commit(at(height))]).toEqual([true, true]);
      return applied;
    };
    const holds = (of: LedgerEngine, height: bigint, applied: AppliedState) => of.hold({ ledger: "v9", ...at(height), stateKey: applied.stateKey });
    const one = await step(1n);
    // 1 is no multiple of the interval, however many blocks were applied since the last reset.
    events.length = 0;
    expect((await holds(engine, 1n, one))?.loaded).toBe(false);
    expect(events).toEqual([]);
    const two = await step(2n, [zswapOutputTransaction(RAW.v9)]);
    events.length = 0;
    const reset = await holds(engine, 2n, two);
    expect(reset?.loaded).toBe(true);
    expect(hex(reset?.stateRoot as Uint8Array)).toBe(hex(two.stateRoot));
    // Freed first, so that the package can forget its nodes and the new state cannot reach the old one's loaded ones.
    expect(events).toEqual(["dispose", "forget", `load ${hex(two.stateKey)}`]);
    // Once at a height, whether hold or load asks again.
    events.length = 0;
    expect((await holds(engine, 2n, two))?.loaded).toBe(false);
    expect((await engine.load({ ledger: "v9", ...at(2n), stateKey: two.stateKey })).loaded).toBe(false);
    expect(events).toEqual([]);
    // Blocks on the state loaded again are the oracle's, a transaction's included.
    await step(3n, [zswapOutputTransaction(RAW.v9)]);
    const four = await step(4n);
    // Due, but block 5 is pending: kept as it is.
    await step(5n, [], false);
    events.length = 0;
    expect((await holds(engine, 4n, four))?.loaded).toBe(false);
    expect(events).toEqual([]);
    expect([engine.commit(at(5n)), oracle.commit(at(5n))]).toEqual([true, true]);
    const six = await step(6n);
    expect((await holds(engine, 6n, six))?.loaded).toBe(true);
    expect((await holds(oracle, 6n, six))?.loaded).toBe(false);
    // Another state than the one held, and an engine holding none: null, and nothing changes.
    expect(await holds(engine, 5n, six)).toBeNull();
    expect(await engine.hold({ ledger: "v9", ...at(6n), stateKey: two.stateKey })).toBeNull();
    expect((await holds(engine, 6n, six))?.loaded).toBe(false);
    expect(await holds(new LedgerEngine({ load: loadLedgerPackage, store }), 6n, six)).toBeNull();
    // Without a store (the main thread's engine), never.
    const { engine: plain } = await atGenesis(new LedgerEngine({ load: loadLedgerPackage, resetInterval: 1n }));
    expect((await holds(plain, 0n, zero))?.loaded).toBe(false);
  });

  describe("the node cache, over a package that only reads and flushes what the test says", () => {
    const node = (key: number, data: number, children: readonly number[] = []): StoredNode => ({
      key: hash(key),
      data: Uint8Array.of(data),
      children: Uint8Array.from(children),
    });

    /**
     * An engine whose package is a fake: a state's key is `0xf0 + height`, each apply first reads the keys of `reads`
     * and then flushes `flushes`. `ask(key)` is the package asking for a node now; `asked` the keys the database was
     * asked for; `database` its nodes; `forgets` the keys each eviction named, refusing those of `refuses`.
     */
    async function fake(nodeCacheBytes?: number, resetInterval = 0n) {
      const database = new Map<string, StoredNode>();
      const asked: number[] = [];
      const forgets: number[][] = [];
      const refuses = new Set<number>();
      let flushes: StoredNode[] = [];
      let given: { get(key: Uint8Array): Pick<StoredNode, "data" | "children"> | null } | undefined;
      const SUMMARY = {} as StateSummary;
      const pack = {
        ledger: "v9",
        genesisState: () => ({ height: 0 }),
        load: (key: Uint8Array, store: typeof given) => ((given = store), { height: (key[0] as number) - 0xf0 }),
        apply: (state: { height: number }) => ({ state: { height: state.height + 1 }, output: { results: [], events: [], logs: [] }, transactionKeys: [] }),
        networkIdOf: () => NETWORK_ID,
        stateKey: (state: { height: number }) => hash(0xf0 + state.height),
        stateRoot: (state: { height: number }) => hash(0xf0 + state.height),
        stateSummary: () => SUMMARY,
        persist() {},
        release() {},
        dispose() {},
        forgetTransactions() {},
        flush: () => ({ inserts: flushes, rootCounts: [] }),
        evict(keys: Uint8Array[]) {
          forgets.push(keys.map((key) => key[0] as number));
          const held = keys.find((key) => refuses.has(key[0] as number));
          if (held !== undefined) throw new Error(`evictKeys: node ${hex(held)} is still held by a live object`);
        },
      } as unknown as LedgerPackage;
      const engine = new LedgerEngine({
        load: async () => pack,
        checkPlainData: false,
        resetInterval,
        ...(nodeCacheBytes === undefined ? {} : { nodeCacheBytes }),
        store: {
          get(key) {
            asked.push(key[0] as number);
            return database.get(hex(key)) ?? null;
          },
        },
      });
      await engine.load({ ledger: "v9", ...at(0n), stateKey: hash(0xf0) });
      forgets.length = 0;
      return {
        engine,
        database,
        asked,
        forgets,
        refuses,
        put: (...nodes: StoredNode[]) => nodes.forEach((stored) => database.set(hex(stored.key), stored)),
        ask: (key: number) => given?.get(hash(key)) ?? null,
        /** Block `height` applied, flushing `nodes`; pending until {@link LedgerEngine.commit}. */
        apply: (height: number, ...nodes: StoredNode[]) => ((flushes = nodes), engine.apply(applyBlock(BigInt(height), 0))),
        reset: (height: number) => engine.hold({ ledger: "v9", ...at(BigInt(height)), stateKey: hash(0xf0 + height) }),
      };
    }

    it("gives a node read before without asking the database again, up to its limit, the least recently used dropped first", async () => {
      const t = await fake(3);
      t.put(node(1, 1), node(2, 2), node(3, 3), node(4, 4));
      for (const key of [1, 2, 3, 1]) expect(t.ask(key)?.data).toEqual(Uint8Array.of(key));
      expect(t.asked).toEqual([1, 2, 3]);
      t.ask(4);
      // 2 was the least recently used.
      expect([t.ask(1), t.ask(3), t.ask(4)].map((held) => held?.data[0])).toEqual([1, 3, 4]);
      expect(t.asked).toEqual([1, 2, 3, 4]);
      t.ask(2);
      expect(t.asked).toEqual([1, 2, 3, 4, 2]);
      // A missing node is asked for each time; a limit of 0 keeps nothing.
      expect([t.ask(9), t.ask(9)]).toEqual([null, null]);
      expect(t.asked.slice(-2)).toEqual([9, 9]);
      const none = await fake(0);
      none.put(node(1, 1));
      none.ask(1);
      none.ask(1);
      expect(none.asked).toEqual([1, 1]);
    });

    it("keeps a block's nodes only once it is committed", async () => {
      const t = await fake();
      await t.apply(1, node(1, 1));
      // While it is pending, its own nodes are served, since the database does not hold them yet.
      expect(t.ask(1)?.data).toEqual(Uint8Array.of(1));
      expect(t.asked).toEqual([]);
      // Another block 1 takes its place: the first one was rolled back, and left nothing.
      await t.engine.apply({ ...applyBlock(1n, 0), hash: hash(0x77) }).catch(() => undefined);
      await t.engine.load({ ledger: "v9", ...at(2n), stateKey: hash(0xf2) });
      expect(t.ask(1)).toBeNull();
      expect(t.asked).toEqual([1]);
      // Committed, it is served without the database.
      const kept = await fake();
      await kept.apply(1, node(1, 1));
      expect(kept.engine.commit(at(1n))).toBe(true);
      expect(kept.ask(1)?.data).toEqual(Uint8Array.of(1));
      expect(kept.asked).toEqual([]);
    });

    it("serves the pending block's own node before the one it holds, and holds that one from the commit on", async () => {
      const t = await fake();
      t.put(node(1, 1, [5]));
      expect(t.ask(1)?.children).toEqual(Uint8Array.of(5));
      await t.apply(1, node(1, 1, [6]));
      expect(t.ask(1)?.children).toEqual(Uint8Array.of(6));
      t.engine.commit(at(1n));
      expect(t.ask(1)?.children).toEqual(Uint8Array.of(6));
      expect(t.asked).toEqual([1]);
    });

    it("drops a node that is deleted, also one of the block pending", async () => {
      const t = await fake();
      t.put(node(1, 1));
      t.ask(1);
      await t.apply(1, node(2, 2), node(3, 3));
      // The settle's eviction comes before the block's COMMIT.
      await t.engine.evict([hash(1), hash(2)]);
      t.engine.commit(at(1n));
      t.database.clear();
      expect([t.ask(1), t.ask(2), t.ask(3)?.data[0]]).toEqual([null, null, 3]);
      expect(t.asked).toEqual([1, 1, 2]);
    });

    it("does not keep what it reads while a block is pending", async () => {
      const t = await fake();
      t.put(node(1, 1));
      await t.apply(1);
      t.ask(1);
      t.engine.commit(at(1n));
      t.ask(1);
      t.ask(1);
      expect(t.asked).toEqual([1, 1]);
    });

    it("survives a reset, which has the package forget each node it read or flushed, once, but for those still held", async () => {
      const t = await fake(undefined, 2n);
      t.put(node(1, 1), node(2, 2));
      t.ask(1);
      t.ask(1);
      await t.apply(1, node(3, 3));
      t.engine.commit(at(1n));
      await t.reset(1);
      expect(t.forgets).toEqual([]);
      t.ask(2);
      await t.apply(2, node(4, 4));
      t.engine.commit(at(2n));
      t.refuses.add(3);
      expect((await t.reset(2))?.loaded).toBe(true);
      // Refused for 3: the others are asked again without it.
      expect(t.forgets).toEqual([[1, 3, 2, 4], [1, 2, 4]]);
      expect([t.ask(1), t.ask(2), t.ask(4)].map((held) => held?.data[0])).toEqual([1, 2, 4]);
      expect(t.asked).toEqual([1, 2]);
      // At the next reset, only what was used since, and what was left.
      await t.apply(3);
      t.engine.commit(at(3n));
      await t.apply(4);
      t.engine.commit(at(4n));
      t.refuses.clear();
      t.forgets.length = 0;
      await t.reset(4);
      expect(t.forgets.map((keys) => [...keys].sort())).toEqual([[1, 2, 3, 4]]);
    });

    it("fails a reset on any other error of the package", async () => {
      const t = await fake(undefined, 1n);
      await t.apply(1, node(3, 3));
      t.engine.commit(at(1n));
      // The fake's own record of the call fails.
      t.forgets.push = () => {
        throw new Error("the package broke");
      };
      await expect(t.reset(1)).rejects.toThrow("the package broke");
    });
  });
});
