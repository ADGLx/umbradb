import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { CONTRACT_ADDRESS_TAG } from "../../src/backbone/core-chain-events/shapes.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import type { ApplyInput, ApplyOutput, ChainOutcome, StateHandle, StateSummary } from "../../src/ledger/types.js";
import type * as V9Package from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import type { TapeRecord } from "../../tools/tape/index.js";
import { RAW, referenceReplay } from "../ledger/adapter-fixtures.js";
import { runInFreshInstance } from "../ledger/fresh-instance.js";
import { nodesOfTagged } from "../ledger/stored-values.js";
import { E, type EventSpec, type TransactionSpec, transactionSpec } from "./chain-data-tapes.js";
import { type EventsRuntime, eventsRuntime, eventsValue, finalizedWithEvents, record, remarkExtrinsic, RUNTIME_2_0, systemExtrinsic, V2_0 } from "./events-fixtures.js";
import { type ChainBlock, chainOf, compact, hex, ledgerTransaction, opening } from "./fetch-fixtures.js";

/**
 * The synthetic tapes for the ledger process tests (`ledger-state.test.ts` and its negative controls). Each tape
 * starts at genesis and uses the node's answer shapes (`./fetch-fixtures.ts`, `./events-fixtures.ts`). It holds:
 * - each block's real ledger transactions (`test/ledger/adapter-fixtures.ts`), with the chain events that place them
 *   and give their outcomes;
 * - `system_properties` with the genesis state;
 * - `midnight_ledgerStateRoot` at every block. This is the root the reference replay reaches (through the packages'
 *   own API, never the adapters), or, for the real recorded genesis states, the node's own recorded root.
 *
 * Each height also carries two accounts of the block:
 * - what the test's own adapter (in this thread) gives for it. The rows `core-ledger-state` stores are the adapter's
 *   output, so `core_ledger_state` is held to it;
 * - the reference replay's result types and event names, an independent account of the same block.
 *
 * **An upgrade.** With `upgrade`, the blocks from its F on are built by its v9 runtime. They carry its `MNSV` digest
 * and the runtime version at their parent's state (the state at U has the new runtime), and their metadata is read at
 * U's hash. The reference replay converts its v8 state at U as the node does before F:
 * - the v8 state's nodes are taken from its own serialization, without the packages (`test/ledger/stored-values.ts`);
 * - they are converted by `convertFromV8` in a fresh instance of the v9 package (`test/ledger/fresh-instance.ts`);
 * - F is then applied to the result.
 */

/** The packages' classes, through v9's declarations (`test/ledger/adapter-fixtures.ts`'s `RawPackage`). */
type RawPackageClass = typeof V9Package;

/** A transaction of a block, with the outcome the chain's events give it (`success` unless given). */
export interface LedgerTx {
  readonly bytes: Uint8Array;
  readonly kind: "regular" | "system";
  readonly outcome?: ChainOutcome;
  /**
   * The `Midnight::ContractCall` and `ContractDeploy` events the chain gives the transaction, before its applied event,
   * each with the hash its applied event carries: `core_chain_events.contract_actions`' rows. None unless given.
   */
  readonly actions?: readonly { readonly kind: "call" | "deploy"; readonly address: Uint8Array }[];
}

/** What a scenario is made of. */
export interface LedgerScenarioOptions {
  readonly ledger: "v8" | "v9";
  /** The runtime that builds every block (its `spec_version` selects the ledger through preprod's table). */
  readonly runtime?: EventsRuntime;
  /** `system_properties.genesis_state`. */
  readonly genesis: Uint8Array;
  /** The genesis state already holds block 0's transactions (the node's root at 0 is the genesis state's). */
  readonly includesBlockZero: boolean;
  /** Each block's transactions, from block 0, in their application order. */
  readonly blocks: readonly (readonly LedgerTx[])[];
  /** The v8 → v9 upgrade: F, the first block its v9 runtime builds; `ledger` must be v8. */
  readonly upgrade?: { readonly at: number; readonly runtime: EventsRuntime };
  /** Leave out the test's adapter's outputs (for long ranges that compare roots only): an empty output. */
  readonly rootsOnly?: boolean;
  /** Contracts whose state and zswap state the reference replay serializes after every block. */
  readonly contracts?: readonly Uint8Array[];
  /**
   * Also serialize each of {@link contracts}' state after every transaction of a block after 0
   * ({@link LedgerHeight.afterTransactions}): the reference replay of the block's first k + 1 transactions, from the
   * state before the block, for each k. The post-block update changes no contract, so that is its state after
   * transaction k.
   */
  readonly perTransaction?: boolean;
}

/** One height of a scenario, as the node and the oracles see it. */
export interface LedgerHeight {
  readonly height: bigint;
  /** The ledger of the state after the block. */
  readonly ledger: "v8" | "v9";
  /** The node's `midnight_ledgerStateRoot` after the block (the tape's answer). */
  readonly root: Uint8Array;
  readonly stateKey: Uint8Array;
  /** The zswap tree's first free index, from the package's published getter. */
  readonly zswapFirstFree: bigint;
  /** The six tree values `core-ledger-state` stores, of the reference state, by the patched export `stateTrees`. */
  readonly trees: StateSummary;
  /** The test's adapter's output for the block (block 0: applied to the state the block-0 rule selects). */
  readonly output: ApplyOutput;
  /** The reference replay's result type of each transaction (`success`, `partialSuccess`, `system`, `malformed`, …). */
  readonly types: readonly string[];
  /** The reference replay's event names of each transaction. */
  readonly events: readonly (readonly string[])[];
  /**
   * Each of {@link LedgerScenarioOptions.contracts} the state after the block holds, by its `0x` hex address: the
   * tagged serializations of its state and of its zswap state (the commitment tree filtered to it).
   */
  readonly contracts: ReadonlyMap<string, { readonly state: Uint8Array; readonly zswap: Uint8Array }>;
  /**
   * With {@link LedgerScenarioOptions.perTransaction}, for each transaction of the block, each of the contracts the
   * state after it holds, by its `0x` hex address: the tagged serialization of its state. Empty otherwise.
   */
  readonly afterTransactions: readonly ReadonlyMap<string, Uint8Array>[];
}

/** A tape from genesis and what the database must hold after it. */
export interface LedgerScenario {
  readonly records: TapeRecord[];
  readonly start: 0n;
  readonly head: bigint;
  readonly chain: readonly ChainBlock[];
  readonly heights: readonly LedgerHeight[];
  readonly transactions: readonly TransactionSpec[];
  readonly ledger: "v8" | "v9";
  readonly networkId: string;
}

/** The runtime of the v8 scenarios: 1_000_000 (v8 through preprod's table), runtime 2.0's event layout. */
export const RUNTIME_1_0 = eventsRuntime(1_000_000, V2_0);

/**
 * The v9 runtime an upgrade's F is built by: 2_001_100 (v9; runtime 2.1.100, so no parent-time allowance for the first
 * regular transaction), 2.0's event layout.
 */
export const RUNTIME_2_1 = eventsRuntime(2_001_100, V2_0);

/** The vendored v9 package's Node.js entry, for a fresh instance's conversion. */
const V9_PACKAGE = new URL("../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js", import.meta.url).href;

/** An empty apply output (a {@link LedgerScenarioOptions.rootsOnly} scenario's). */
const NO_OUTPUT: ApplyOutput = Object.freeze({
  results: [],
  events: [],
  logs: [],
  parameters: new Uint8Array(0),
  parameterValues: { unread: "a test output" },
});

/**
 * `DistributeReserve(amount)` of `ledger`: the variant 5, then the amount as a SCALE compact integer. It is the
 * adapter tests' system-transaction fixture with another amount, so that two blocks of one scenario do not hold the
 * same bytes.
 */
export function distributeReserve(ledger: "v8" | "v9", amount: bigint): Uint8Array {
  const tag = ledger === "v8" ? "system-transaction[v6]" : "system-transaction[v9]";
  return Uint8Array.from([...Buffer.from(`midnight:${tag}:`, "latin1"), 5, ...compact(amount)]);
}

/**
 * The runtimes whose first regular transaction may be checked at the parent block's time, written out (the official
 * indexer's ranges), for the reference replay's input.
 */
const skews = (specVersion: number): boolean =>
  (specVersion >= 22_000 && specVersion < 23_000) ||
  (specVersion >= 1_000_000 && specVersion < 1_000_300) ||
  (specVersion >= 2_000_000 && specVersion < 2_001_000);

/** A genesis state's network id, as its own `Debug` rendering names it (`LedgerState { network_id: "…", …`). */
export function genesisNetworkId(ledger: "v8" | "v9", genesis: Uint8Array): string {
  const state = RAW[ledger].LedgerState.deserialize(genesis);
  const id = /^LedgerState \{ network_id: "([^"]*)"/.exec(state.toString(true))?.[1];
  (state as unknown as { free(): void }).free();
  if (id === undefined) throw new Error("a genesis state without its network id");
  return id;
}

/** `Midnight::ContractCall` (`call`) or `ContractDeploy` (`deploy`) at phase `i`, for the transaction `bytes`. */
function actionEvent(i: number, bytes: Uint8Array, action: NonNullable<LedgerTx["actions"]>[number]): EventSpec {
  const hash = new Uint8Array(createHash("sha256").update(bytes).digest());
  const name = action.kind === "call" ? "ContractCall" : "ContractDeploy";
  // The chain writes a contract address with its tag before the 32 bytes.
  const address = [...new TextEncoder().encode(CONTRACT_ADDRESS_TAG), ...action.address];
  return {
    record: record(i, 5, action.kind === "call" ? 0 : 1, [...hash, ...compact(address.length), ...address]),
    phase: "apply-extrinsic",
    phaseIndex: i,
    pallet: "Midnight",
    name,
    fields: { tx_hash: hex(hash), contract_address: hex(Uint8Array.from(address)) },
    stored: null,
  };
}

/** The chain events of a block after 0 for `transactions` (each regular one its own extrinsic, from 1). */
function eventsOf(transactions: readonly LedgerTx[]): EventSpec[] {
  const events: EventSpec[] = [E.success(0)];
  transactions.forEach((transaction, index) => {
    const i = index + 1;
    for (const action of transaction.actions ?? []) events.push(actionEvent(i, transaction.bytes, action));
    if (transaction.kind === "system") events.push(E.systemApplied(i, transaction.bytes), E.success(i));
    else if (transaction.outcome === "failure") events.push(E.moduleFailed(i, 5, 3));
    else if (transaction.outcome === "partial") events.push(E.txPartial(i, transaction.bytes), E.success(i));
    else events.push(E.txApplied(i, transaction.bytes), E.success(i));
  });
  return events;
}

/** A scenario from `options` (see the module comment). */
export async function ledgerScenario(options: LedgerScenarioOptions): Promise<LedgerScenario> {
  const { ledger, genesis, blocks, upgrade } = options;
  if (upgrade !== undefined && ledger !== "v8") throw new Error("an upgrade's scenario starts on ledger v8");
  const first = options.runtime ?? (ledger === "v9" ? RUNTIME_2_0 : RUNTIME_1_0);
  const runtimeOf = (h: bigint): EventsRuntime => (upgrade !== undefined && h >= BigInt(upgrade.at) ? upgrade.runtime : first);
  const ledgerOf = (h: bigint): "v8" | "v9" => (upgrade !== undefined && h >= BigInt(upgrade.at) ? "v9" : ledger);
  const networkId = genesisNetworkId(ledger, genesis);
  const adapters = {
    v8: await loadLedgerPackage("v8", { networkId }),
    v9: await loadLedgerPackage("v9", { networkId }),
  };
  const chain = chainOf(BigInt(blocks.length - 1), (h) => ({
    specVersion: runtimeOf(h).specVersion,
    timestampPallet: runtimeOf(h).shape.timestampIndex,
    extrinsics: (blocks[Number(h)] as readonly LedgerTx[]).map((t) =>
      h === 0n ? (t.kind === "system" ? systemExtrinsic(t.bytes) : ledgerTransaction([...t.bytes])) : t.kind === "system" ? remarkExtrinsic() : ledgerTransaction([...t.bytes]),
    ),
  }));
  const head = chain.at(-1) as ChainBlock;
  const records: TapeRecord[] = [
    ...opening(chain[0] as ChainBlock, head),
    { method: "system_properties", params: [], result: { genesis_extrinsics: [], genesis_state: Buffer.from(genesis).toString("hex") } },
  ];
  const heights: LedgerHeight[] = [];
  const transactions: TransactionSpec[] = [];
  let reference: InstanceType<RawPackageClass["LedgerState"]> | undefined;
  let state: StateHandle | undefined;
  const afterTransactions: ReadonlyMap<string, Uint8Array>[] = [];
  for (const block of chain) {
    const txs = blocks[Number(block.height)] as readonly LedgerTx[];
    const runtime = runtimeOf(block.height);
    const now = ledgerOf(block.height);
    const raw = RAW[now];
    const adapter = adapters[now];
    const previous = chain[Number(block.height) - 1];
    const parentMs = previous === undefined || previous.timestampMs === 0n ? block.timestampMs : previous.timestampMs;
    const input: ApplyInput = {
      transactions: txs.map((t) => t.bytes),
      outcomes: txs.map((t) => t.outcome ?? "success"),
      height: block.height,
      hash: block.hash,
      parentHash: block.parentHash,
      timestampMs: block.timestampMs,
      parentTimestampMs: parentMs,
      firstRegularAtParentTime: block.height > 0n && skews(runtime.specVersion),
    };
    if (upgrade !== undefined && block.height === BigInt(upgrade.at)) {
      // The node's order at F: the v8 state at U converted, then F applied to the v9 state (see the module comment).
      const { root, nodes } = nodesOfTagged((reference as InstanceType<RawPackageClass["LedgerState"]>).serialize());
      const converted = await runInFreshInstance({ packagePath: V9_PACKAGE, op: "convert", key: root, nodes });
      if (converted.serialized === undefined) throw new Error(`the reference conversion failed: ${converted.error}`);
      reference = RAW.v9.LedgerState.deserialize(converted.serialized);
      const stored = new Map(nodes.map((node) => [hex(node.key), node]));
      state = adapters.v9.convertFromV8?.(root, { get: (key) => stored.get(hex(key)) ?? null });
    }
    let replay: ReturnType<typeof referenceReplay>;
    let output: ApplyOutput;
    if (block.height === 0n) {
      const g = raw.LedgerState.deserialize(genesis);
      if (options.includesBlockZero) {
        replay = referenceReplay(raw, raw.LedgerState.blank(networkId), input);
        reference = g;
        output = options.rootsOnly === true ? NO_OUTPUT : adapter.apply(adapter.emptyState(), input).output;
        state = adapter.genesisState(genesis);
      } else {
        replay = referenceReplay(raw, g, input);
        reference = replay.state;
        if (options.rootsOnly === true) output = NO_OUTPUT;
        else {
          const applied = adapter.apply(adapter.genesisState(genesis), input);
          output = applied.output;
          state = applied.state;
        }
      }
    } else {
      const before = reference as InstanceType<RawPackageClass["LedgerState"]>;
      if (options.perTransaction === true) {
        for (let k = 0; k < txs.length; k++) {
          const prefix = { ...input, transactions: input.transactions.slice(0, k + 1), outcomes: input.outcomes?.slice(0, k + 1) };
          const after = referenceReplay(raw, before, prefix).state;
          const held = new Map<string, Uint8Array>();
          for (const address of options.contracts ?? []) {
            const contract = after.index(hex(address).slice(2));
            if (contract === undefined) continue;
            held.set(hex(address), contract.serialize());
            (contract as unknown as { free(): void }).free();
          }
          afterTransactions.push(held);
        }
      }
      replay = referenceReplay(raw, before, input);
      reference = replay.state;
      if (options.rootsOnly === true) output = NO_OUTPUT;
      else {
        const applied = adapter.apply(state as StateHandle, input);
        output = applied.output;
        state = applied.state;
      }
    }
    const root = raw.stateRoot(reference);
    if (options.rootsOnly !== true && hex(adapter.stateRoot(state as StateHandle)) !== hex(root)) {
      throw new Error(`the test's adapter and the reference replay disagree at ${block.height}: a fixture problem`);
    }
    const contracts = new Map<string, { state: Uint8Array; zswap: Uint8Array }>();
    for (const address of options.contracts ?? []) {
      const held = reference.index(hex(address).slice(2));
      if (held === undefined) continue;
      contracts.set(hex(address), { state: held.serialize(), zswap: reference.zswap.filter(hex(address).slice(2)).serialize() });
      (held as unknown as { free(): void }).free();
    }
    heights.push({
      height: block.height,
      ledger: now,
      contracts,
      afterTransactions: afterTransactions.splice(0),
      root,
      stateKey: raw.stateKey(reference),
      zswapFirstFree: reference.zswap.firstFree,
      trees: raw.stateTrees(reference),
      output,
      types: replay.types,
      events: replay.events,
    });
    const value = block.height === 0n ? null : eventsValue(eventsOf(txs).map((event) => event.record));
    const metadata = block.height === 0n || (upgrade !== undefined && block.height === BigInt(upgrade.at));
    records.push(
      ...finalizedWithEvents(block, runtime, value, metadata),
      { method: "midnight_ledgerStateRoot", params: [block.hex], result: [...root] },
    );
    txs.forEach((t, index) => transactions.push(transactionSpec(block.height, index, t.kind, t.bytes, block.height === 0n ? "success" : (t.outcome ?? "success"))));
  }
  return { records, start: 0n, head: head.height, chain, heights, transactions, ledger, networkId };
}

/** `scenario` with the node's root at `height` replaced by `root` (a node that disagrees with the replay). */
export function withNodeRoot(scenario: LedgerScenario, height: bigint, root: Uint8Array): LedgerScenario {
  const block = scenario.chain[Number(height)] as ChainBlock;
  const records = scenario.records.map((record) =>
    "method" in record && record.method === "midnight_ledgerStateRoot" && (record.params as unknown[])[0] === block.hex
      ? { ...record, result: [...root] }
      : record,
  );
  return { ...scenario, records };
}

// ── the recorded genesis states, as the nodes served them ─────────────────────────────────────────────────────────────

const GENESIS = new URL("../ledger/fixtures/genesis/", import.meta.url);

/** One network's genesis state and the root its node reported for block 0 (`node-roots.json`). */
export interface RecordedGenesis {
  readonly network: string;
  readonly ledger: "v8" | "v9";
  readonly state: Uint8Array;
  readonly root: Uint8Array;
}

/** The genesis state of `file`'s network, checked against its recorded SHA-256 (`node-roots.json`). */
export function recordedGenesis(file: string): RecordedGenesis {
  const index = JSON.parse(readFileSync(new URL("node-roots.json", GENESIS), "utf8")) as {
    states: { file: string; ledger: "v8" | "v9"; network: string; stateRoot: string; sha256: string }[];
  };
  const entry = index.states.find((candidate) => candidate.file === file);
  if (entry === undefined) throw new Error(`node-roots.json lists no ${file}`);
  const state = Uint8Array.from(readFileSync(new URL(file, GENESIS)));
  if (createHash("sha256").update(state).digest("hex") !== entry.sha256) throw new Error(`${file} is not the recorded file`);
  return { network: entry.network, ledger: entry.ledger, state, root: Uint8Array.from(Buffer.from(entry.stateRoot, "hex")) };
}
