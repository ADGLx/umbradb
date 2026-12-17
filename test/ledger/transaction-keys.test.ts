import { describe, expect, it, vi } from "vitest";
import { transactionContractsOf } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import type { ApplyInput, ChainOutcome, LedgerPackage, StoredNode } from "../../src/ledger/types.js";
import { type AppliedState, type ApplyBlock, type BlockId, LedgerEngine, type LedgerLoader } from "../../src/ledger/worker/engine.js";
import { endApply, startWorkerTrace, stopWorkerTrace, type WorkerTraceEntry } from "../../src/trace/worker-trace.js";
import type * as v9 from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import {
  block,
  callTransaction,
  cellValue,
  emitCall,
  FAILING_PROGRAM,
  fromHex,
  hex,
  logProgram,
  NETWORK_ID,
  RAW,
  referenceReplay,
  systemTransaction,
  T0,
  VERIFIER_KEY,
  zswapOutputTransaction,
} from "./adapter-fixtures.js";
import { nodesOfTagged, rebuildTagged } from "./stored-values.js";

/**
 * A contract's state after each transaction that touched it: the parse's maintenance updates, the adapter's keys, the
 * engine's check and persistence, and `core-ledger-state`'s per-transaction lists. Over the real v9 package.
 *
 * The oracle is the reference replay (`./adapter-fixtures.ts`), which applies a block with the package's own API: the
 * state after transaction k is the contract's state in the reference replay of the block's first k + 1 transactions,
 * since the post-block update changes no contract. Its key is the package's `contractStateKey` of that state, and its
 * value the contract's own serialization there.
 */

const LONG = 240_000;
const raw = RAW.v9;
const TTL = T0 + 60_000;

/** A contract deployed with a maintenance authority that needs no signature, so a test can maintain it. */
interface Maintainable {
  readonly address: Uint8Array;
  readonly deploy: Uint8Array;
  /** Its deploy action, for an intent built elsewhere. */
  readonly action: v9.ContractDeploy;
}

/**
 * Bytes no other value of this file holds. The package's node memory is shared by every test of the file: a node a
 * test flushed is not in a later test's batch, so each test's contract states are its own.
 */
let made = 0;
function unique(): Uint8Array {
  made += 1;
  return Uint8Array.of(0xa5, made & 0xff, (made >> 8) & 0xff, 0x5a);
}

function maintainable(): Maintainable {
  const operation = new raw.ContractOperation();
  operation.verifierKey = VERIFIER_KEY;
  const state = new raw.ContractState();
  state.setOperation("emit", operation);
  state.data = new raw.ChargedState(raw.StateValue.decode({ tag: "array", content: [cellValue(unique())] }));
  state.maintenanceAuthority = new raw.ContractMaintenanceAuthority([], 0);
  const action = new raw.ContractDeploy(state);
  const deploy = transaction(raw.Intent.new(new Date(TTL)).addDeploy(action));
  return { address: fromHex(action.address), deploy, action };
}

/** A proof-erased transaction of one intent. */
function transaction(intent: v9.Intent<v9.SignatureEnabled, v9.PreProof, v9.PreBinding>): Uint8Array {
  return raw.Transaction.fromParts(NETWORK_ID, undefined, undefined, intent).eraseProofs().serialize();
}

/** An update of `contract`'s maintenance authority's counter only, valid against `counter`. */
const update = (contract: Maintainable, counter: bigint): v9.MaintenanceUpdate => new raw.MaintenanceUpdate(hex(contract.address), [], counter);

/** A transcript replacing the contract's state with a cell of `fill` followed by bytes of this file's own. */
const setState = (fill: number): v9.Op<v9.AlignedValue>[] => [
  { push: { storage: true, value: cellValue(Uint8Array.of(fill, ...unique())) } },
  { swap: { n: 0 } },
  "pop",
];

/** The reference replay of `transactions`' first `count`, from a blank state. */
function replayed(transactions: Uint8Array[], count: number, outcomes?: readonly ChainOutcome[]) {
  const input = block(transactions.slice(0, count), outcomes === undefined ? {} : { outcomes: outcomes.slice(0, count) });
  return referenceReplay(raw, raw.LedgerState.blank(NETWORK_ID), input);
}

/** The key of `address`'s state after transaction `index` of `transactions`, from the reference replay. */
function keyAfter(transactions: Uint8Array[], index: number, address: Uint8Array, outcomes?: readonly ChainOutcome[]): string | null {
  const key = raw.contractStateKey(replayed(transactions, index + 1, outcomes).state, address);
  return key === null ? null : hex(key);
}

/** `address`'s contract state after transaction `index`, its tagged serialization, from the reference replay. */
function stateAfter(transactions: Uint8Array[], index: number, address: Uint8Array): Uint8Array {
  const contract = replayed(transactions, index + 1).state.index(hex(address));
  if (contract === undefined) throw new Error(`the reference holds no contract ${hex(address)} after transaction ${index}`);
  return contract.serialize();
}

/** What the adapter gave as `[address, transaction, key]` rows, hex. */
const rowsOf = (keys: readonly { address: Uint8Array; txIndex: number; stateKey: Uint8Array }[]): [string, number, string][] =>
  keys.map((key) => [hex(key.address), key.txIndex, hex(key.stateKey)]);

/** Every listed address for each transaction: `transactionContractsOf` of the adapter's own parse. */
function listsOf(adapter: LedgerPackage, transactions: Uint8Array[]): Uint8Array[][] {
  return transactionContractsOf(transactions.map((bytes, index) => adapter.parseTransaction(bytes, index)));
}

async function v9Adapter(): Promise<LedgerPackage> {
  return loadLedgerPackage("v9", { networkId: NETWORK_ID });
}

/** Applies `input` to a blank state and returns the per-transaction keys and the results. */
function applyBlank(adapter: LedgerPackage, input: ApplyInput) {
  const start = adapter.emptyState();
  try {
    const applied = adapter.apply(start, input);
    adapter.dispose(applied.state);
    return applied;
  } finally {
    adapter.dispose(start);
  }
}

describe("a contract's state after each transaction, in the ledger adapter", () => {
  it("FR-003, FR-004, FR-007: the key of each touched contract after each transaction, as the reference replay gives it, ordered by address then transaction", { timeout: LONG }, async () => {
    const adapter = await v9Adapter();
    const g = maintainable();
    const t = maintainable();
    const transactions = [
      g.deploy, // 0: a deploy
      t.deploy, // 1
      systemTransaction("v9"), // 2: touches no contract
      callTransaction(raw, g, setState(1), undefined, TTL), // 3: a call that changes the state
      zswapOutputTransaction(raw), // 4: names no contract
      callTransaction(raw, t, setState(9), undefined, TTL), // 5
      transaction(raw.Intent.new(new Date(TTL)).addMaintenanceUpdate(update(g, 0n))), // 6: a maintenance update alone
      callTransaction(raw, g, setState(2), undefined, TTL), // 7
    ];
    const applied = applyBlank(adapter, block(transactions, { transactionContracts: listsOf(adapter, transactions) }));
    expect(applied.output.results.map((result) => result.outcome)).toEqual(transactions.map(() => "success"));
    const expected = [...[0, 3, 6, 7].map((i) => [hex(g.address), i] as const), ...[1, 5].map((i) => [hex(t.address), i] as const)]
      .map(([address, i]) => [address, i, keyAfter(transactions, i, fromHex(address))] as [string, number, string])
      .sort(([a, i], [b, j]) => (a < b ? -1 : a > b ? 1 : i - j));
    expect(rowsOf(applied.transactionKeys)).toEqual(expected);
    // Every step changed the state, so the keys differ; the last of each contract is its key after the block.
    expect(new Set(expected.map(([, , key]) => key)).size).toBe(expected.length);
    expect(expected.every(([, , key]) => key !== null)).toBe(true);
    const after = replayed(transactions, transactions.length).state;
    for (const address of [g.address, t.address]) {
      const last = applied.transactionKeys.filter((key) => hex(key.address) === hex(address)).at(-1);
      expect(hex(last!.stateKey)).toBe(hex(raw.contractStateKey(after, address)!));
    }
  });

  it("US 1.3: two actions on one contract in one transaction give one key, the state after the transaction", { timeout: LONG }, async () => {
    const adapter = await v9Adapter();
    const g = maintainable();
    const both = transaction(raw.Intent.new(new Date(TTL)).addCall(emitCall(raw, g, setState(3))).addMaintenanceUpdate(update(g, 0n)));
    const transactions = [g.deploy, both];
    const applied = applyBlank(adapter, block(transactions, { transactionContracts: listsOf(adapter, transactions) }));
    expect(rowsOf(applied.transactionKeys)).toEqual([
      [hex(g.address), 0, keyAfter(transactions, 0, g.address)],
      [hex(g.address), 1, keyAfter(transactions, 1, g.address)],
    ]);
  });

  it("US 1.4: a touching call that changed nothing has the key of the state before it", { timeout: LONG }, async () => {
    const adapter = await v9Adapter();
    const g = maintainable();
    const reads = callTransaction(raw, g, logProgram([cellValue(Uint8Array.of(1))]), undefined, TTL);
    const transactions = [g.deploy, callTransaction(raw, g, setState(4), undefined, TTL), reads];
    const applied = applyBlank(adapter, block(transactions, { transactionContracts: listsOf(adapter, transactions) }));
    const rows = rowsOf(applied.transactionKeys);
    expect(rows.map(([, i]) => i)).toEqual([0, 1, 2]);
    expect(rows[2]![2]).toBe(rows[1]![2]);
    expect(rows[2]![2]).toBe(keyAfter(transactions, 2, g.address));
  });

  it("US 3.1: a deploy followed by a call in its block keeps the deploy's initial state under the deploy's transaction", { timeout: LONG }, async () => {
    const adapter = await v9Adapter();
    const g = maintainable();
    const transactions = [zswapOutputTransaction(raw), g.deploy, zswapOutputTransaction(raw), callTransaction(raw, g, setState(5), undefined, TTL)];
    const applied = applyBlank(adapter, block(transactions, { transactionContracts: listsOf(adapter, transactions) }));
    expect(rowsOf(applied.transactionKeys).map(([, i]) => i)).toEqual([1, 3]);
    // The deploy's own state: the contract as the deploy made it.
    const initial = stateAfter(transactions, 1, g.address);
    expect(hex(applied.transactionKeys[0]!.stateKey)).toBe(hex(nodesOfTagged(initial).root));
  });

  it("US 4.1, US 4.4: a transaction the chain failed touches nothing; of two that name a contract, the one that applied has its key", { timeout: LONG }, async () => {
    const adapter = await v9Adapter();
    const g = maintainable();
    const transactions = [g.deploy, callTransaction(raw, g, setState(6), undefined, TTL), callTransaction(raw, g, setState(7), undefined, TTL)];
    const outcomes: ChainOutcome[] = ["success", "failure", "success"];
    const applied = applyBlank(adapter, block(transactions, { outcomes, transactionContracts: listsOf(adapter, transactions) }));
    expect(applied.output.results.map((result) => result.outcome)).toEqual(["success", "failure", "success"]);
    expect(rowsOf(applied.transactionKeys)).toEqual([
      [hex(g.address), 0, keyAfter(transactions, 0, g.address, outcomes)],
      [hex(g.address), 2, keyAfter(transactions, 2, g.address, outcomes)],
    ]);
  });

  it("US 4.2, US 4.3: in a partial success, a call whose guaranteed transcript ran touched its contract; a call without one, a deploy and a maintenance update in the failed segment did not", { timeout: LONG }, async () => {
    const adapter = await v9Adapter();
    const g = maintainable();
    const h = maintainable();
    const unborn = maintainable();
    const transactions = [
      g.deploy,
      h.deploy,
      // 2: segment 1 fails; the call's guaranteed transcript ran.
      callTransaction(raw, g, setState(8), FAILING_PROGRAM, TTL),
      // 3: segment 1 fails; the call has no guaranteed transcript.
      callTransaction(raw, g, undefined, FAILING_PROGRAM, TTL),
      // 4: segment 1 fails: h's call ran its guaranteed transcript; the deploy and g's maintenance update did not apply.
      transaction(
        raw.Intent.new(new Date(TTL))
          .addCall(emitCall(raw, h, setState(2), FAILING_PROGRAM))
          .addDeploy(unborn.action)
          .addMaintenanceUpdate(update(g, 0n)),
      ),
    ];
    const outcomes: ChainOutcome[] = ["success", "success", "partial", "partial", "partial"];
    const applied = applyBlank(adapter, block(transactions, { outcomes, transactionContracts: listsOf(adapter, transactions) }));
    expect(applied.output.results.map((result) => result.outcome)).toEqual(["success", "success", "partial", "partial", "partial"]);
    expect(listsOf(adapter, transactions)[4]!.map(hex).sort()).toEqual([g, h, unborn].map((c) => hex(c.address)).sort());
    expect(rowsOf(applied.transactionKeys)).toEqual(
      [
        [hex(g.address), 0, keyAfter(transactions, 0, g.address)],
        [hex(g.address), 2, keyAfter(transactions, 2, g.address)],
        [hex(h.address), 1, keyAfter(transactions, 1, h.address)],
        [hex(h.address), 4, keyAfter(transactions, 4, h.address)],
      ].sort(([a, i], [b, j]) => (a! < b! ? -1 : a! > b! ? 1 : (i as number) - (j as number))),
    );
    // The failed segment's actions changed nothing: g's state after 4 is its state after 2, and no contract was deployed.
    expect(keyAfter(transactions, 4, g.address)).toBe(keyAfter(transactions, 2, g.address));
    expect(keyAfter(transactions, 4, unborn.address)).toBeNull();
  });

  it("FR-002, FR-003: only listed contracts get keys, and with no list the adapter takes none and reads no action again", { timeout: LONG }, async () => {
    const adapter = await v9Adapter();
    const g = maintainable();
    const t = maintainable();
    const transactions = [g.deploy, t.deploy, callTransaction(raw, g, setState(1), undefined, TTL)];
    const onlyT = applyBlank(adapter, block(transactions, { transactionContracts: [[], [t.address], [g.address].filter(() => false)] }));
    expect(rowsOf(onlyT.transactionKeys).map(([address, i]) => [address, i])).toEqual([[hex(t.address), 1]]);

    const keys = vi.spyOn(raw, "contractStateKey");
    // The worker trace names each phase that ran: the walk over a transaction's actions for its touches is `touched`.
    const entries: WorkerTraceEntry[] = [];
    startWorkerTrace((entry) => entries.push(entry));
    try {
      const none = applyBlank(adapter, block(transactions.map((bytes) => Uint8Array.from(bytes))));
      endApply(1n, transactions.length);
      expect(none.transactionKeys).toEqual([]);
      expect(keys).not.toHaveBeenCalled();
      const listed = applyBlank(adapter, block(transactions, { transactionContracts: listsOf(adapter, transactions) }));
      endApply(1n, transactions.length);
      // The output is the same with and without the lists: only the keys are added.
      expect(listed.output).toEqual(none.output);
      expect(keys).toHaveBeenCalledTimes(3);
      // Both applies were traced (each has the state application's phase); only the one with lists walked for touches.
      expect(entries.map((entry) => "stateApply" in entry)).toEqual([true, true]);
      expect(entries.map((entry) => "touched" in entry)).toEqual([false, true]);
    } finally {
      stopWorkerTrace();
      keys.mockRestore();
    }
    expect(() => adapter.apply(adapter.emptyState(), block(transactions, { transactionContracts: [[]] }))).toThrow(RangeError);
  });
});

describe("a contract's state after each transaction, through the ledger worker's engine", () => {
  const at = (height: bigint): BlockId => ({ height, hash: new Uint8Array(32).fill(Number(height) + 1) });
  const applyBlock = (height: bigint, transactions: number, rest: Partial<ApplyBlock> = {}): ApplyBlock => ({
    ledger: "v9",
    ...at(height),
    parentHash: at(height - 1n).hash,
    timestampMs: BigInt(T0) + height * 6_000n,
    parentTimestampMs: BigInt(T0) + (height - 1n) * 6_000n,
    firstRegularAtParentTime: false,
    transactions,
    ...rest,
  });

  /**
   * Every node a batch of this file's engines flushed: what a database would hold. The engines share the package's node
   * memory, so a node one flushed is in no later batch.
   */
  const flushed = new Map<string, StoredNode>();
  const store = (applied: AppliedState): AppliedState => {
    for (const node of applied.batch.inserts) flushed.set(hex(node.key), node);
    return applied;
  };

  /** An engine over `load`, committed at block 0 (a blank genesis, no transaction). */
  async function atGenesis(load: LedgerLoader = loadLedgerPackage): Promise<{ engine: LedgerEngine; zero: AppliedState }> {
    const engine = new LedgerEngine({ load });
    const zero = await engine.genesis({
      ledger: "v9",
      ...at(0n),
      parentHash: new Uint8Array(32),
      timestampMs: BigInt(T0),
      transactions: 0,
      genesisState: raw.LedgerState.blank(NETWORK_ID).serialize(),
      includesBlockZero: true,
    });
    expect(zero.transactionKeys).toEqual([]);
    store(zero);
    engine.commit(at(0n));
    return { engine, zero };
  }

  /** Block 1 of the engine tests: g deployed, called twice (the second reads only), and maintained. */
  function blockOne(): { g: Maintainable; transactions: Uint8Array[] } {
    const g = maintainable();
    return {
      g,
      transactions: [
        g.deploy,
        callTransaction(raw, g, setState(1), undefined, T0 + 6_000 + 60_000),
        callTransaction(raw, g, logProgram([cellValue(Uint8Array.of(1))]), undefined, T0 + 6_000 + 60_000),
        transaction(raw.Intent.new(new Date(T0 + 6_000 + 60_000)).addMaintenanceUpdate(update(g, 0n))),
      ],
    };
  }

  /** The lists `core-ledger-state` gives for `transactions` (every contract each names). */
  const lists = (parsed: Awaited<ReturnType<LedgerEngine["parse"]>>) => transactionContractsOf(parsed);

  it("FR-005, FR-007: the keys are persisted in the block's batch, never released, and each loads from the batch's nodes alone", { timeout: LONG }, async () => {
    const { engine, zero } = await atGenesis();
    const { g, transactions } = blockOne();
    const parsed = await engine.parse("v9", at(1n), transactions);
    const applied = store(await engine.apply(applyBlock(1n, transactions.length, { contracts: [g.address], transactionContracts: lists(parsed) })));
    const reference = referenceReplay(raw, raw.LedgerState.blank(NETWORK_ID), {
      ...block(transactions),
      height: 1n,
      hash: at(1n).hash,
      parentHash: at(0n).hash,
      timestampMs: BigInt(T0) + 6_000n,
      parentTimestampMs: BigInt(T0),
    });
    expect(hex(applied.stateRoot)).toBe(hex(raw.stateRoot(reference.state)));
    expect(applied.transactionKeys.map((key) => key.txIndex)).toEqual([0, 1, 2, 3]);
    expect(structuredClone(applied.transactionKeys)).toEqual(applied.transactionKeys);
    // Transaction 2 only read: its key is transaction 1's. The last is the end-of-block key.
    const [k0, k1, k2, k3] = applied.transactionKeys.map((key) => hex(key.stateKey));
    expect(k2).toBe(k1);
    expect(k3).toBe(hex(applied.contracts[0]!.stateKey!));
    // Each persist adds one root count: the end-of-block key is persisted by core-contract-states' list and by the
    // last row; the repeated key twice.
    const counted = new Map(applied.batch.rootCounts.map((count) => [hex(count.key), count.delta]));
    expect([k0, k1, k3].map((key) => counted.get(key!))).toEqual([1, 2, 2]);
    expect(counted.get(hex(zero.stateKey))).toBe(-1);
    // Each key loads, from the flushed nodes alone, as the reference's state after its transaction.
    for (const key of applied.transactionKeys) {
      const expected = stateAfter(transactions, key.txIndex, g.address);
      expect(hex(rebuildTagged(nodesOfTagged(expected).tag, key.stateKey, (k) => flushed.get(k)))).toBe(hex(expected));
    }
    // The same block applied again while pending: the same result, keys and batch included.
    expect(await engine.apply(applyBlock(1n, transactions.length, { contracts: [g.address], transactionContracts: lists(parsed) }))).toBe(applied);
  });

  it("FR-006: a last key that differs from the end-of-block key fails the block, naming the height, the contract and the transaction, persists nothing and disposes the refused state", { timeout: LONG }, async () => {
    let tamper = true;
    const refused: unknown[] = [];
    const disposed = new Set<unknown>();
    // The real adapter, whose keys are made to disagree: the last one is replaced by the one before it.
    const load: LedgerLoader = async (ledger, options) => {
      const real = await loadLedgerPackage(ledger, options);
      return {
        ...real,
        dispose(state) {
          disposed.add(state);
          real.dispose(state);
        },
        apply(state, input) {
          const applied = real.apply(state, input);
          if (!tamper || applied.transactionKeys.length < 2) return applied;
          refused.push(applied.state);
          const keys = [...applied.transactionKeys];
          keys[keys.length - 1] = { ...keys[keys.length - 1]!, stateKey: keys[keys.length - 2]!.stateKey };
          return { ...applied, transactionKeys: keys };
        },
      };
    };
    const { engine, zero } = await atGenesis(load);
    const { g, transactions } = blockOne();
    const parsed = await engine.parse("v9", at(1n), transactions);
    const input = applyBlock(1n, transactions.length, { transactionContracts: lists(parsed) });
    await expect(engine.apply(input)).rejects.toThrow(
      new RegExp(`^block 1: the state of contract ${hex(g.address)} after transaction 3, its last touching transaction of the block`),
    );
    expect(engine.holds().pending).toBeNull();
    expect(refused).toHaveLength(1);
    expect(disposed.has(refused[0])).toBe(true);

    // Applied again untampered: one root count per persist of this apply alone (the refusal left none for this
    // flush), and every node of every key in the batch.
    tamper = false;
    const again = store(await engine.apply(input));
    const expected = new Map<string, number>([[hex(again.stateKey), 1], [hex(zero.stateKey), -1]]);
    for (const key of again.transactionKeys) expected.set(hex(key.stateKey), (expected.get(hex(key.stateKey)) ?? 0) + 1);
    const counts = new Map(again.batch.rootCounts.map((count) => [hex(count.key), count.delta]));
    expect(counts).toEqual(expected);
    for (const key of again.transactionKeys) {
      const value = stateAfter(transactions, key.txIndex, g.address);
      expect(hex(rebuildTagged(nodesOfTagged(value).tag, key.stateKey, (k) => flushed.get(k)))).toBe(hex(value));
    }
  });

  it("FR-002: with no per-transaction lists the engine persists no key beyond the end-of-block ones", { timeout: LONG }, async () => {
    const { engine } = await atGenesis();
    const { g, transactions } = blockOne();
    await engine.parse("v9", at(1n), transactions);
    const applied = await engine.apply(applyBlock(1n, transactions.length, { contracts: [g.address] }));
    expect(applied.transactionKeys).toEqual([]);
    const persisted = applied.batch.rootCounts.filter((count) => count.delta > 0).map((count) => hex(count.key)).sort();
    expect(persisted).toEqual([hex(applied.stateKey), hex(applied.contracts[0]!.stateKey!), hex(applied.contracts[0]!.zswapStateKey!)].sort());
  });
});
