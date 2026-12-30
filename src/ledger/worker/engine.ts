/**
 * The ledger worker's work: what the worker thread does for the main thread. It is kept apart from the thread's
 * messaging (`./entry.ts`), so it runs the same in a worker and in the main thread (`./host.ts`'s `inThreadLedger`, for
 * a negative control and the tests).
 *
 * **Adapters.** One per ledger version, loaded the first time a request names it (`load`, which is
 * `loadLedgerPackage` in the worker), and loaded again after a failed load. They are made with
 * {@link PARSE_NETWORK_ID}. The network id serves only block 0's empty state, which takes the genesis state's own id
 * instead ({@link LedgerEngine.genesis}).
 *
 * **Parse once.** {@link LedgerEngine.parse} parses a block's transactions with its ledger's adapter. It keeps the very
 * arrays it parsed, under the block's hash, until the block is applied and released ({@link LedgerEngine.release}). The
 * adapter keeps each native object under its array (`../adapter.ts`), so the block's apply and its ledger tasks find
 * them and parse nothing again. A block parsed again (a retried height) gets the kept parse back. Only plain data
 * leaves the worker, so the parse is checked for that (`../plain-data.ts`).
 *
 * **Ledger tasks.** {@link LedgerEngine.tasks} runs a module's tasks, given by the worker's entry (`./run.ts`), on a
 * block's kept parse. Each task gets the native objects, `rawPackages()` and, if it declares `needsState`, the
 * committed state, which must be the state before the block. Each result is checked as plain data. A task that throws or returns
 * anything else fails the request with {@link LedgerTaskFailed}, naming the module and the task; a trap ends the
 * worker, as an apply's trap does.
 *
 * **The states.** The engine holds the state committed at a height (its cursor's) and at most one pending state: the
 * one after the block applied last, not yet committed ({@link LedgerEngine.commit}, which the host sends once the
 * `COMMIT` of the block's transaction answered, `./host.ts`). {@link LedgerEngine.apply} applies a block only on the
 * committed state at h − 1, of the block's ledger and with the committed block as its parent, and refuses anything
 * else, naming what it holds.
 *
 * The same block applied again while pending (a height whose transaction was lost and is processed again) gets the same
 * result back, batch included. The database rolled back, so the batch still has to be written; and the package's
 * memory already counts the batch's nodes as stored, so a second apply would flush none of them. A pending state for
 * another block is dropped.
 *
 * **The state at h − 1 from the database.** {@link LedgerEngine.load} makes the state the database stores for a block
 * (by its key, `core_ledger_state.states.state_key`) the committed one. If the engine holds it already (committed, or
 * pending and committed in the database since, before the engine's commit reached it), this is immediate. Otherwise
 * the state is read through the node store from its key, as after a restart, and the pending block is dropped.
 * `core-ledger-state` asks whether the engine holds the state at h − 1 before every apply ({@link LedgerEngine.hold})
 * and has it loaded only when it does not, as in a restarted process, whose fresh worker holds nothing.
 *
 * **The reset.** A held state keeps every node a block loaded while it still reaches it, so its memory only grows, and
 * the package keeps the bytes of the last 10,000 nodes besides. So at each reset height, a multiple of
 * {@link RESET_INTERVAL} (`./reset-heights.ts`), when the block after it asks for the state, the engine starts again
 * from the state's key: it frees the committed state, has every loaded package forget every stored node it read or
 * flushed since the reset before, and loads the state from its key, lazy. What the packages hold afterwards depends on
 * the state alone, whatever ran before: only the root is loaded. A node that a kept parse of a later block still holds
 * stays, and is forgotten at the next reset. A load of a state the engine does not hold does the same first. The
 * contracts' zswap state keys stay kept over a reset: they are keys of the same chain of states, not its nodes. A
 * reset waits for no block pending, and an engine with no node store has none.
 *
 * **The node cache** (`./node-cache.ts`) stands between the packages and the node store, one for all the packages of
 * the thread, and a reset leaves it as it is, so that loading the state again reads little from the database. Four
 * rules keep it equal to the database:
 * - The nodes a block flushed enter it when the block commits, never before: a block rolled back leaves none.
 * - A node the pending block flushed is served from that block's batch first, before the cache.
 * - A node flushed again takes the place of the one held: its child list may be another, and the one before may name
 *   nodes the database deletes.
 * - A node reclamation deletes leaves it at the eviction, and does not enter it from the batch of the block pending.
 *
 * A node read from the database enters it only while no block is pending: until the pending block's `COMMIT`, a read
 * may see the tables from before it. A node the store does not find, or could not read, is not kept.
 *
 * **The v8 → v9 conversion.** A block of ledger v9 (`v9`, or `v9-rc5` for runtime 2.1.0) on a committed v8 state is
 * the first block F built by a v9 runtime after v8 blocks. The engine first converts the state with that v9 package's
 * `convertFromV8`, the ledger team's translation shipped with it. It reads the v8 state's nodes from the node store by
 * its key (the state at U is committed, so its nodes are in the database). It then applies F to the converted state,
 * as the node and the official indexer do, even when F has no transaction. F's batch is the v9 package's: the
 * converted state's new nodes with F's, the v9 key persisted, and the released keys (the v8 state's among them)
 * released.
 *
 * **An upgrade within v9.** A block of a later v9 build on a committed state of an earlier one is F of an upgrade
 * within v9: `v9-rc3` (runtime 2.0) to `v9-rc5` (runtime 2.1.0) or `v9` (runtime 2.1.100 on), and `v9-rc5` to `v9`.
 * The packages share one storage format, so the engine loads the state at U in F's package by its key from the node
 * store, as a restart loads a stored state (U is committed, so its nodes are in the database), and applies F to it.
 * F's batch is F's package's, as at a conversion. Any other change of ledger is refused: no conversion to rc.3 exists
 * (the node that builds rc.3, `midnight-node` 2.0.0-rc.4, has none), and none goes back.
 *
 * **What a block gives** ({@link AppliedState}):
 * - the state's key and root; the main thread compares the root with the node's;
 * - its summary, and the totals of its set of unspent unshielded outputs;
 * - the adapter's output: results, events, logs, parameters;
 * - the batch the block writes: the new state's key persisted; the keys {@link ApplyBlock.release} names released
 *   (the retention window, which the main thread computes; the state before the block when none is given); and the
 *   state and zswap-state keys of each contract {@link ApplyBlock.contracts} names, persisted and never released,
 *   flushed with the nodes they reach;
 * - each such contract's keys ({@link ContractKeys}); its zswap state key is built again only when the state's zswap
 *   tree changed since it was last built for that contract, on the chain of states the engine holds, or when it was
 *   dropped as the least recently used of the {@link ZSWAP_KEYS_KEPT} kept (`#zswapKey`);
 * - the state key of each contract {@link ApplyBlock.transactionContracts} lists after each transaction that touched
 *   it ({@link AppliedState.transactionKeys}), which the adapter takes while it applies the block. Before anything is
 *   persisted, each contract's last one is checked against the contract's key in the state after the block, and a
 *   difference fails the block, naming the height, the contract and the transaction. They are then persisted, never
 *   released, in the block's batch, so the nodes they reach flush with it: each key holds its node in the package until
 *   the flush. A key equal to the end-of-block key, or to an earlier transaction's, adds a root count and no node.
 *
 * **A retained state** ({@link LedgerEngine.retained}) is loaded by its key beside the held states, its root read, and
 * the state dropped. The states the engine holds are left as they are.
 *
 * **Eviction** ({@link LedgerEngine.evict}): every loaded package forgets the nodes reclamation deletes, so a node
 * needed again is flushed again. A package refuses to forget a node that a live object holds. Reclamation deletes no
 * node that the states the engine holds reach through the child lists the database stores (it keeps, for one block,
 * what the state before the block reaches), so the engine frees a kept parse's native objects when it drops the parse.
 * If a later block's kept transaction still holds one, it frees every kept parse's native objects and tries again
 * (those transactions are parsed again at their apply). A refusal after that rejects with {@link EvictionRefused}: an
 * object this thread cannot reach holds the node, or a live object holds it by reference where the stored child lists
 * embed it (the package keeps the child list it first cached for a key). The main thread then ends the thread and
 * starts a new one (`./host.ts`'s `restart`), and the block commits: the new thread holds no state, so the next block
 * is applied on the state after it loaded from the database.
 *
 * **The node store is installed from the first block on** (in the worker, the bridge's store). To the package, a
 * flushed node is a stored node, so its cache may drop the node's bytes while the state still uses it. When it later
 * serializes something of the state, it reads them again from the store: the database, which holds every flushed node
 * from the block's commit on. Without a store the package aborts there ("Arena should contain current serialization
 * target", seen at preview's block 3,772). The package installs a store only in `loadState`, so the engine loads the
 * state it just made by its key once per package (from memory, with no read) and drops that copy. A state's root and
 * summary are read before the flush, while its nodes are pending in memory: the database holds a block's nodes only
 * once the block has committed.
 *
 * **Block 0** ({@link LedgerEngine.genesis}). The genesis state is `system_properties.genesis_state`. The main thread
 * holds the node's root at block 0 and says whether the genesis state already includes block 0's transactions
 * (`includesBlockZero`: its root is the node's, {@link LedgerEngine.genesisRoot}). If it does, the genesis state is the
 * state after block 0, and the output's parameters are the ones it holds; the transactions are applied, for their
 * results, events and logs only, to an empty state with the genesis state's network id. Otherwise they are applied to
 * the genesis state. Block 0's parent time is its own, as in the official indexer, and its first regular transaction
 * gets no time bump.
 */

import type {
  ApplyInput,
  ApplyOutput,
  ChainOutcome,
  LedgerName,
  LedgerPackage,
  LedgerPackageOptions,
  NodeBatch,
  NodeStore,
  ParsedTransaction,
  StateHandle,
  StateSummary,
  StoredNode,
  LedgerTask,
  TransactionContractKey,
} from "../types.js";
import { plainDataProblem } from "../plain-data.js";
import { endApply, nodeAsked, nodeCached, timed, timedAsync } from "../../trace/worker-trace.js";
import { type CachedNode, NodeCache } from "./node-cache.js";
import { RESET_INTERVAL } from "./reset-heights.js";

/** What loads an adapter: `loadLedgerPackage`, or a test package's loader. */
export type LedgerLoader = (ledger: LedgerName, options: LedgerPackageOptions) => Promise<LedgerPackage>;

/** The network id the engine's adapters are made with: parsing and applying read none (see the module comment). */
export const PARSE_NETWORK_ID = "undeployed";

/** The name of {@link EvictionRefused}, which an error keeps when it crosses from the worker (`./host.ts`'s `errorOf`). */
export const EVICTION_REFUSED = "EvictionRefused";

/**
 * A package still refuses to forget a swept node after the worker freed what it can ({@link LedgerEngine.evict}). The
 * main thread then ends the worker thread and applies the block again in a new one.
 */
export class EvictionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = EVICTION_REFUSED;
  }
}

/** The name of {@link LedgerTaskFailed}, which an error keeps when it crosses from the worker. */
export const LEDGER_TASK_FAILED = "LedgerTaskFailed";

/** A module's ledger task that failed a block ({@link LedgerEngine.tasks}), naming the module and the task. */
export class LedgerTaskFailed extends Error {
  constructor(module: string, task: string, height: bigint, why: string) {
    super(`the ledger task ${task} of ${module} at block ${height} ${why}`);
    this.name = LEDGER_TASK_FAILED;
  }
}

/** Whether `error` is an {@link EvictionRefused}, here or as it crossed from the worker (its name kept). */
export const isEvictionRefused = (error: unknown): boolean => error instanceof Error && error.name === EVICTION_REFUSED;

/** A block: its height and hash. */
export interface BlockId {
  readonly height: bigint;
  readonly hash: Uint8Array;
}

/**
 * What the apply of a block after 0 takes: the block, its time and its parent's, whether its first regular transaction
 * runs at the parent's time, and its outcomes.
 */
export interface ApplyBlock extends BlockId {
  readonly ledger: LedgerName;
  readonly parentHash: Uint8Array;
  readonly timestampMs: bigint;
  readonly parentTimestampMs: bigint;
  readonly firstRegularAtParentTime: boolean;
  /** How many transactions the block holds: the parse kept must have as many. */
  readonly transactions: number;
  /** The chain's outcome of each transaction, from `tx-results`; when absent, every transaction is replayed. */
  readonly outcomes?: readonly ChainOutcome[];
  /**
   * The keys of the stored states the block releases (the states leaving the retention window), each released once in
   * the block's batch. When absent, the state before the block is released (`retainStates` 0).
   */
  readonly release?: readonly Uint8Array[];
  /** The contracts whose state and zswap-state keys the block persists, never to be released. */
  readonly contracts?: readonly Uint8Array[];
  /**
   * For each transaction, the contracts whose state after it the block persists, never to be released, when the
   * transaction touched them (`ApplyInput.transactionContracts`); none when absent.
   */
  readonly transactionContracts?: readonly (readonly Uint8Array[])[];
}

/** A contract's keys after a block: null for a contract the state does not hold. */
export interface ContractKeys {
  readonly address: Uint8Array;
  readonly stateKey: Uint8Array | null;
  readonly zswapStateKey: Uint8Array | null;
}

/** A module as the ledger worker needs it: its id and its ledger tasks (a module declaration is one). */
export interface LedgerWorkerModule {
  readonly id: string;
  readonly ledgerTasks?: readonly LedgerTask[];
}

/** The ledger tasks of `modules`, by module id (a module listed twice: its last listing's); throws for a non-module. */
export function ledgerTasksOf(modules: readonly LedgerWorkerModule[]): Map<string, readonly LedgerTask[]> {
  const tasks = new Map<string, readonly LedgerTask[]>();
  for (const module of modules) {
    if (module === null || typeof module !== "object" || typeof module.id !== "string") {
      throw new TypeError("the ledger worker takes the modules the host ships: each a declaration, with its id");
    }
    tasks.set(module.id, Object.freeze([...(module.ledgerTasks ?? [])]));
  }
  return tasks;
}

/** One module's ledger tasks for a block, as the main thread names them (`../tasks.ts`). */
export interface TaskRun extends BlockId {
  readonly ledger: LedgerName;
  readonly parentHash: Uint8Array;
  /** How many transactions `block-parsed` holds: the parse kept must have as many. */
  readonly transactions: number;
  readonly module: string;
  /** The tasks' names, in the module's order. */
  readonly tasks: readonly string[];
}

/** What block 0's apply takes. */
export interface GenesisBlock extends BlockId {
  readonly ledger: LedgerName;
  readonly parentHash: Uint8Array;
  readonly timestampMs: bigint;
  readonly transactions: number;
  readonly outcomes?: readonly ChainOutcome[];
  /** `system_properties.genesis_state`: the ledger's tagged serialization of the genesis state. */
  readonly genesisState: Uint8Array;
  /** True when the genesis state already holds block 0's transactions (its root is the node's at block 0). */
  readonly includesBlockZero: boolean;
}

/**
 * A stored state, by the block it is after and its key: the state a restart loads, or a retained state.
 */
export interface LoadState extends BlockId {
  readonly ledger: LedgerName;
  readonly stateKey: Uint8Array;
}

/** What applying a block gave: plain data (see the module comment). */
export interface AppliedState extends BlockId {
  readonly ledger: LedgerName;
  readonly stateKey: Uint8Array;
  readonly stateRoot: Uint8Array;
  readonly summary: StateSummary;
  readonly output: ApplyOutput;
  readonly batch: NodeBatch;
  /** The keys of each contract {@link ApplyBlock.contracts} named, in its order; none for block 0. */
  readonly contracts: readonly ContractKeys[];
  /**
   * The state key of each contract {@link ApplyBlock.transactionContracts} lists after each transaction that touched
   * it, ordered by address bytes, then transaction index; each contract's last is its key after the block. None for
   * block 0.
   */
  readonly transactionKeys: readonly TransactionContractKey[];
}

/** What {@link LedgerEngine.load} gave: the state's root, and whether it was read from the node store. */
export interface LoadedState {
  readonly stateRoot: Uint8Array;
  readonly loaded: boolean;
}

/** What the engine holds now (for the tests and the host's reports). */
export interface EngineHolding {
  readonly committed: BlockId | null;
  readonly pending: BlockId | null;
  /** The hashes, `0x`-less hex, of the blocks whose parse it keeps, by height then hash. */
  readonly parsed: readonly string[];
}

/** What {@link LedgerEngine} is made with. */
export interface EngineOptions {
  readonly load: LedgerLoader;
  /** The node store the package reads stored nodes from (the bridge's, in the worker); none on the main thread. */
  readonly store?: NodeStore;
  /** The modules' ledger tasks, by module id: the worker's entry's (`./run.ts`); none unless given. */
  readonly tasks?: ReadonlyMap<string, readonly LedgerTask[]>;
  /**
   * Whether parses and task results are checked as plain data before they leave (`../plain-data.ts`); true (false: a
   * negative control's).
   */
  readonly checkPlainData?: boolean;
  /** How many contracts' zswap state keys are kept at most: {@link ZSWAP_KEYS_KEPT} (a test's bound; 0 keeps none). */
  readonly zswapKeysKept?: number;
  /** How many blocks apart the reset heights are: {@link RESET_INTERVAL} (a test's); 0, no reset. */
  readonly resetInterval?: bigint;
  /** The node cache's limit in bytes: `NODE_CACHE_BYTES` (`./node-cache.ts`); 0, no cache. */
  readonly nodeCacheBytes?: number;
}

/** How many nodes a package is asked to forget at a time in a reset: a refusal has only these asked again. */
const FORGET_AT_ONCE = 512;

/**
 * How many contracts' zswap state keys the engine keeps at most (`#zswapKey`). Above it the least recently used is
 * dropped, and built again when a block names that contract. It is above the 10,136 contracts Preprod held at height
 * 3,436,566, so a sync of Preprod to that height drops none, not even at the block that converts a v8 state, which
 * names every contract that state holds. An entry takes about 520 bytes (measured on Node 24: the address and the root
 * as text, the first free index, the key), so the bound holds about 8 MiB.
 */
export const ZSWAP_KEYS_KEPT = 16_384;

/** A contract's zswap state key kept (`#zswapKey`), with the package and the zswap tree it was built with. */
interface ZswapKept {
  readonly adapter: LedgerPackage;
  readonly firstFree: bigint;
  /** The zswap tree's root, as text. */
  readonly root: string;
  readonly key: Uint8Array;
}

/** A state the engine holds, with the block it is after. */
interface Held extends BlockId {
  readonly ledger: LedgerName;
  readonly adapter: LedgerPackage;
  readonly state: StateHandle;
  readonly key: Uint8Array;
  readonly root: Uint8Array;
}

/** What a block's batch persists and releases besides the new state's key (see {@link ApplyBlock}). */
interface Keys {
  /** The keys released: the window's, or the state before the block. */
  readonly release: readonly Uint8Array[];
  readonly contracts: readonly Uint8Array[];
}

/** A state after a block, settled: persisted, flushed and described. */
interface Settled {
  readonly result: AppliedState;
  readonly state: StateHandle;
  readonly key: Uint8Array;
}

/** A parse kept for a block. */
interface Kept {
  readonly height: bigint;
  readonly ledger: LedgerName;
  readonly transactions: readonly Uint8Array[];
  readonly parsed: readonly ParsedTransaction[];
}

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);
const same = (a: BlockId, b: BlockId): boolean => a.height === b.height && sameBytes(a.hash, b.hash);

/**
 * Throws unless each contract's last key of `transactionKeys` (ordered by address, then transaction index) is the
 * contract's key in `state`, the state after block `height`, naming the height, the contract and the transaction.
 */
function checkLastKeys(adapter: LedgerPackage, height: bigint, state: StateHandle, transactionKeys: readonly TransactionContractKey[]): void {
  transactionKeys.forEach((taken, i) => {
    const next = transactionKeys[i + 1];
    if (next !== undefined && sameBytes(next.address, taken.address)) return;
    const after = adapter.contractStateKey(state, taken.address);
    if (after !== null && sameBytes(after, taken.stateKey)) return;
    throw new Error(
      `block ${height}: the state of contract ${hexOf(taken.address)} after transaction ${taken.txIndex}, its last ` +
        `touching transaction of the block, has the key ${hexOf(taken.stateKey)}, and the state after the block ` +
        (after === null ? "holds no such contract" : `has the key ${hexOf(after)}`),
    );
  });
}
const idOf = (block: BlockId): BlockId => Object.freeze({ height: block.height, hash: block.hash });

/** Block 0's keys: nothing released, no contract. */
const NO_KEYS: Keys = Object.freeze({ release: [], contracts: [] });

/**
 * Whether a block of ledger `to` on a state of ledger `from` converts it with `to`'s `convertFromV8` (see the module
 * comment): the v9 packages that carry the translation, `v9` and `v9-rc5`, on a v8 state.
 */
export const convertsFromV8 = (from: LedgerName, to: LedgerName): boolean => from === "v8" && (to === "v9" || to === "v9-rc5");

/** The upgrades within v9 whose F loads the state at U in F's package (see the module comment): `[from, to]`. */
const V9_CARRIES: readonly (readonly [LedgerName, LedgerName])[] = Object.freeze([
  ["v9-rc3", "v9-rc5"],
  ["v9-rc3", "v9"],
  ["v9-rc5", "v9"],
] as const);

/** The ledger worker's engine (see the module comment). */
export class LedgerEngine {
  readonly #load: LedgerLoader;
  readonly #store: NodeStore | undefined;
  readonly #tasks: ReadonlyMap<string, readonly LedgerTask[]>;
  readonly #checkPlainData: boolean;
  readonly #adapters = new Map<LedgerName, Promise<LedgerPackage>>();
  readonly #kept = new Map<string, Kept>();
  /** The adapters whose package has the node store installed. */
  readonly #installed = new WeakSet<LedgerPackage>();
  /**
   * The zswap state key kept for each contract, by address, the least recently used first, with the package and the
   * zswap tree it was built with ({@link #zswapKey}): at most `#zswapKeysKept`; forgotten when the engine abandons a
   * state ({@link #forgetZswapKeys}).
   */
  readonly #zswapKeys = new Map<string, ZswapKept>();
  readonly #zswapKeysKept: number;
  #committed: Held | null = null;
  #pending: (Held & { readonly result: AppliedState }) | null = null;
  readonly #resetInterval: bigint;
  /** Whether a block was applied on the committed state since it was loaded from its key, or it is an applied block's. */
  #used = false;
  /** The node cache (see the module comment); without a node store, one that holds nothing. */
  readonly #cache: NodeCache;
  /** The nodes of the pending block's batch, by key as hex. */
  #batch: ReadonlyMap<string, CachedNode> = new Map();
  /** The keys evicted while the block pending is, as hex: they do not enter the cache from its batch. */
  readonly #evicted = new Set<string>();
  /** The stored nodes the packages read or flushed since the last reset, by key as hex: what a reset has them forget. */
  #touched = new Map<string, Uint8Array>();

  constructor(options: EngineOptions) {
    this.#load = options.load;
    const { store } = options;
    this.#store = store === undefined ? undefined : { get: (key) => this.#node(store, key) };
    this.#cache = new NodeCache(store === undefined ? 0 : options.nodeCacheBytes);
    this.#tasks = options.tasks ?? new Map();
    this.#checkPlainData = options.checkPlainData !== false;
    const kept = options.zswapKeysKept ?? ZSWAP_KEYS_KEPT;
    if (!Number.isSafeInteger(kept) || kept < 0) throw new RangeError(`the ledger engine keeps a whole number of zswap state keys, not ${kept}`);
    this.#zswapKeysKept = kept;
    const interval = options.resetInterval ?? RESET_INTERVAL;
    if (interval < 0n) throw new RangeError(`the ledger engine resets every whole number of blocks, not ${interval}`);
    this.#resetInterval = interval;
  }

  /**
   * The stored node `key` for a package: from the pending block's batch, else the node cache, else `store`, whose
   * answer the cache keeps while no block is pending (see the module comment).
   */
  #node(store: NodeStore, key: Uint8Array): CachedNode | null {
    // The calls of the worker's trace (this one and nodeCached) do nothing in a process that is not traced.
    nodeAsked();
    const name = hexOf(key);
    // A copy: the package owns the bytes it asks with.
    if (!this.#touched.has(name)) this.#touched.set(name, Uint8Array.from(key));
    const own = this.#batch.get(name);
    if (own !== undefined) return { data: own.data, children: own.children };
    const cached = this.#cache.get(name);
    if (cached !== undefined) {
      nodeCached();
      return { data: cached.data, children: cached.children };
    }
    const read = store.get(key);
    if (read !== null && this.#pending === null) this.#cache.put(name, read);
    return read;
  }

  /** `value` as it leaves the worker, checked as plain data (see {@link EngineOptions.checkPlainData}); throws `fail`'s. */
  #plain<T>(value: T, fail: (problem: string) => Error): T {
    const problem = this.#checkPlainData ? plainDataProblem(value) : null;
    if (problem !== null) throw fail(problem);
    return value;
  }

  /** The adapter of `ledger`, loaded once (again after a failed load). */
  #adapter(ledger: LedgerName): Promise<LedgerPackage> {
    let adapter = this.#adapters.get(ledger);
    if (adapter === undefined) {
      adapter = this.#load(ledger, { networkId: PARSE_NETWORK_ID });
      this.#adapters.set(ledger, adapter);
      adapter.catch(() => this.#adapters.delete(ledger));
    }
    return adapter;
  }

  /** Parses block `block`'s transactions once with `ledger`'s adapter and keeps them for its apply. */
  async parse(ledger: LedgerName, block: BlockId, transactions: readonly Uint8Array[]): Promise<readonly ParsedTransaction[]> {
    const key = hexOf(block.hash);
    const kept = this.#kept.get(key);
    if (kept !== undefined && kept.ledger === ledger && kept.transactions.length === transactions.length) return kept.parsed;
    if (transactions.length === 0) return Object.freeze([]);
    const adapter = await this.#adapter(ledger);
    const arrays = [...transactions];
    const parsed = timed("parse", () => Object.freeze(arrays.map((bytes, index) => adapter.parseTransaction(bytes, index))));
    // `block-parsed` reaches the main thread as plain data, so the adapter's parse is checked for that.
    this.#plain(parsed, (problem) => new TypeError(`the ${ledger} adapter parsed block ${block.height} into ${problem}, not plain data`));
    this.#kept.set(key, { height: block.height, ledger, transactions: arrays, parsed });
    return parsed;
  }

  /** The root of the genesis state `bytes`; the main thread compares it with the node's root at block 0. */
  async genesisRoot(ledger: LedgerName, bytes: Uint8Array): Promise<Uint8Array> {
    const adapter = await this.#adapter(ledger);
    const state = adapter.genesisState(bytes);
    try {
      return adapter.stateRoot(state);
    } finally {
      adapter.dispose(state);
    }
  }

  /** The kept transactions of `block`, as many as `count`; throws for a parse missing or of another size or ledger. */
  #transactions(block: BlockId, ledger: LedgerName, count: number): readonly Uint8Array[] {
    if (count === 0) return [];
    const kept = this.#kept.get(hexOf(block.hash));
    if (kept === undefined || kept.ledger !== ledger || kept.transactions.length !== count) {
      throw new Error(
        `block ${block.height}: the ledger worker parsed ${kept?.transactions.length ?? 0} transactions of it` +
          `${kept !== undefined && kept.ledger !== ledger ? ` with ${kept.ledger}` : ""}, not ${count}: core-block-parsed parses a block in the worker before its apply`,
      );
    }
    return kept.transactions;
  }

  /** The result of applying `input` to `state` (see the module comment), its batch persisting and releasing `keys`. */
  #applied(
    adapter: LedgerPackage,
    block: BlockId & { readonly ledger: LedgerName },
    state: StateHandle,
    input: ApplyInput,
    keys: Keys,
  ): Settled {
    const { state: after, output, transactionKeys } = timed("adapterApply", () => adapter.apply(state, input));
    let settled: Settled;
    try {
      settled = timed("settle", () => this.#settled(adapter, block, after, output, keys, transactionKeys));
    } catch (error) {
      // The block is refused: nothing holds the state its apply returned.
      adapter.dispose(after);
      throw error;
    }
    endApply(block.height, input.transactions.length, { cacheNodes: this.#cache.size, cacheMib: this.#cache.bytes / 1_048_576 });
    return settled;
  }

  /**
   * `state` after `block` persisted, `keys.release` released, `keys.contracts`' keys and `transactionKeys` persisted,
   * flushed, and described as plain data. `transactionKeys` are checked first (see the module comment).
   */
  #settled(
    adapter: LedgerPackage,
    block: BlockId & { readonly ledger: LedgerName },
    state: StateHandle,
    output: ApplyOutput,
    keys: Keys,
    transactionKeys: readonly TransactionContractKey[] = [],
  ): Settled {
    const key = timed("stateKey", () => adapter.stateKey(state));
    this.#installStore(adapter, key);
    // Before any persist: a block refused here leaves no root-count change for a later flush to carry.
    timed("transactionKeysCheck", () => checkLastKeys(adapter, block.height, state, transactionKeys));
    // Read before the flush, while every node of the state is still pending in memory (see the module comment).
    const stateRoot = timed("stateRoot", () => adapter.stateRoot(state));
    const summary = timed("summary", () => adapter.stateSummary(state));
    timed("persist", () => adapter.persist(key));
    let contracts: ContractKeys[];
    let batch: NodeBatch;
    try {
      contracts = timed("contracts", () =>
        keys.contracts.map((address): ContractKeys => {
          const stateKey = adapter.contractStateKey(state, address);
          const zswapStateKey = this.#zswapKey(adapter, state, address, summary, stateKey !== null);
          if (stateKey !== null) adapter.persist(stateKey);
          if (zswapStateKey !== null) adapter.persist(zswapStateKey);
          return { address, stateKey, zswapStateKey };
        }),
      );
      timed("transactionKeys", () => {
        for (const taken of transactionKeys) adapter.persist(taken.stateKey);
      });
      timed("release", () => {
        for (const released of keys.release) adapter.release(released);
      });
      batch = timed("flush", () => adapter.flush());
      // Without a node store nothing is ever forgotten, so nothing is noted.
      if (this.#store !== undefined) for (const node of batch.inserts) this.#touched.set(hexOf(node.key), node.key);
    } catch (error) {
      // The state is abandoned: no zswap state key built from it may outlive it (see `#zswapKey`).
      this.#forgetZswapKeys();
      throw error;
    }
    const result: AppliedState = {
      ledger: block.ledger,
      height: block.height,
      hash: block.hash,
      stateKey: key,
      stateRoot,
      summary,
      output,
      batch,
      contracts,
      transactionKeys: Object.freeze([...transactionKeys]),
    };
    return { result, state, key };
  }

  /**
   * The zswap state key of the contract `address` in `state`, whose summary is `summary`; `held` is whether `state`
   * holds the contract (its contract state key is not null). The package builds the key from the state's commitment
   * tree with every range that is not the contract's collapsed, up to the tree's first free index, and has none for a
   * contract the state does not hold (nothing is kept for it). The key the same package built for the same tree (the
   * same first free index and root) is returned again and the package is not asked: most blocks that touch a contract
   * add no commitment. One key is kept per contract, at most {@link ZSWAP_KEYS_KEPT} (or the engine's option) in all:
   * each key returned or built becomes the most recently used, and above the bound the least recently used is
   * dropped, to be built again when it is asked for. The kept key is this state's because of three things, the first
   * two enforced here:
   * - `state` holds the contract: for a state that does not, the package is asked, whatever is kept.
   * - The kept key was built from `state` or from a state before it on the same chain. Every kept key is forgotten
   *   ({@link #forgetZswapKeys}) when the engine abandons a state it may have built one from: the pending state
   *   dropped ({@link #dropPending}), the committed state replaced by one read from the database ({@link load}), a
   *   settle that failed ({@link #settled}). So each kept key was built from the newest state the engine holds (the
   *   pending one, else the committed one) or from one before it, and a block is applied only on the committed state,
   *   once a pending state for another block is dropped.
   * - On one chain, an equal first free index and root are the same tree for the package's filter, which keeps a leaf
   *   by the contract address stored beside it. The root does not cover that address (it is computed from the leaves'
   *   hashes only), but the tree only grows, one leaf with its address at the first free index, so two states of one
   *   chain with the same first free index hold the same leaves with the same addresses. The root is a further check.
   */
  #zswapKey(adapter: LedgerPackage, state: StateHandle, address: Uint8Array, summary: StateSummary, held: boolean): Uint8Array | null {
    const contract = hexOf(address);
    const root = hexOf(summary.zswapRoot);
    const kept = this.#zswapKeys.get(contract);
    // Taken out, and put back last if it is used: the map's order is the least recently used first.
    this.#zswapKeys.delete(contract);
    if (held && kept !== undefined && kept.adapter === adapter && kept.firstFree === summary.zswapFirstFree && kept.root === root) {
      this.#zswapKeys.set(contract, kept);
      return kept.key;
    }
    const key = adapter.contractZswapStateKey(state, address);
    if (key !== null) {
      this.#zswapKeys.set(contract, { adapter, firstFree: summary.zswapFirstFree, root, key });
      // One key added, so at most one over the bound: the least recently used goes (the one added, at a bound of 0).
      if (this.#zswapKeys.size > this.#zswapKeysKept) this.#zswapKeys.delete(this.#zswapKeys.keys().next().value as string);
    }
    return key;
  }

  /** Forgets every kept zswap state key ({@link #zswapKey}): the engine abandons a state it may have built one from. */
  #forgetZswapKeys(): void {
    this.#zswapKeys.clear();
  }

  /**
   * Installs the node store in `adapter`'s package, once (see the module comment): the package's own `loadState` is
   * the one way to, so the state whose root key it was just given is loaded — from memory, where it still is — and
   * dropped.
   */
  #installStore(adapter: LedgerPackage, key: Uint8Array): void {
    if (this.#store === undefined || this.#installed.has(adapter)) return;
    adapter.dispose(adapter.load(key, this.#store));
    this.#installed.add(adapter);
  }

  /** Drops the pending state, if any, and with it every kept zswap state key ({@link #zswapKey}). */
  #dropPending(): void {
    if (this.#pending === null) return;
    this.#pending.adapter.dispose(this.#pending.state);
    this.#pending = null;
    this.#endBatch();
    this.#forgetZswapKeys();
  }

  /** The pending block is no longer pending: its batch's nodes are served no more from here. */
  #endBatch(): void {
    this.#batch = new Map();
    this.#evicted.clear();
  }

  /** Records `settled` as the pending state after `block`. */
  #pend(adapter: LedgerPackage, block: BlockId & { readonly ledger: LedgerName }, settled: Settled): AppliedState {
    this.#pending = {
      ...idOf(block),
      ledger: block.ledger,
      adapter,
      state: settled.state,
      key: settled.key,
      root: settled.result.stateRoot,
      result: settled.result,
    };
    this.#evicted.clear();
    this.#batch = new Map(settled.result.batch.inserts.map((node) => [hexOf(node.key), { data: node.data, children: node.children }]));
    return settled.result;
  }

  /** The node store, which a load and a conversion read through; throws on the main thread, which has none. */
  #storeFor(what: string): NodeStore {
    if (this.#store === undefined) throw new Error(`the ledger engine has no node store to ${what} from (the main thread has none)`);
    return this.#store;
  }

  /** Applies block 0 (see the module comment). */
  async genesis(input: GenesisBlock): Promise<AppliedState> {
    if (this.#pending !== null && same(this.#pending, input)) return this.#pending.result;
    if (input.height !== 0n) throw new RangeError(`the genesis apply is block 0's, not block ${input.height}'s`);
    if (this.#committed !== null) {
      throw new Error(`block 0 cannot be applied: the ledger worker holds the state at ${this.#committed.height} already`);
    }
    this.#dropPending();
    const adapter = await this.#adapter(input.ledger);
    const transactions = this.#transactions(input, input.ledger, input.transactions);
    const block: ApplyInput = {
      transactions: [...transactions],
      ...(input.outcomes === undefined ? {} : { outcomes: input.outcomes }),
      height: 0n,
      hash: input.hash,
      parentHash: input.parentHash,
      timestampMs: input.timestampMs,
      parentTimestampMs: input.timestampMs,
      firstRegularAtParentTime: false,
    };
    const genesis = adapter.genesisState(input.genesisState);
    let settled: Settled;
    try {
      if (input.includesBlockZero) {
        const empty = adapter.emptyState(adapter.networkIdOf(genesis));
        try {
          const { state: after, output } = adapter.apply(empty, block);
          adapter.dispose(after);
          // The empty state's parameters are not the chain's: those after block 0 are the genesis state's.
          settled = this.#settled(adapter, input, genesis, { ...output, ...adapter.stateParameters(genesis) }, NO_KEYS);
        } finally {
          adapter.dispose(empty);
        }
      } else {
        settled = this.#applied(adapter, input, genesis, block, NO_KEYS);
        adapter.dispose(genesis);
      }
    } catch (error) {
      adapter.dispose(genesis);
      throw error;
    }
    return this.#pend(adapter, input, settled);
  }

  /** Applies a block after 0 (see the module comment). */
  async apply(input: ApplyBlock): Promise<AppliedState> {
    if (this.#pending !== null && same(this.#pending, input)) return this.#pending.result;
    const committed = this.#committed;
    if (committed === null) {
      throw new Error(`block ${input.height} cannot be applied: the ledger worker holds no state (the stored state at h − 1 is loaded first)`);
    }
    if (committed.height !== input.height - 1n) {
      throw new Error(`block ${input.height} cannot be applied: the ledger worker holds the state at ${committed.height}, not ${input.height - 1n}`);
    }
    if (!sameBytes(committed.hash, input.parentHash)) {
      throw new Error(`block ${input.height} cannot be applied: its parent is not block ${committed.height}, whose state the ledger worker holds`);
    }
    const converts = convertsFromV8(committed.ledger, input.ledger);
    const carries = V9_CARRIES.some(([from, to]) => committed.ledger === from && input.ledger === to);
    if (committed.ledger !== input.ledger && !converts && !carries) {
      throw new Error(
        `block ${input.height} is a ${input.ledger} block on a ${committed.ledger} state: the ledger worker changes a ` +
          "state's ledger only at an upgrade's first block, from v8 to v9 or v9-rc5 (a conversion: v8 → v9) and from an " +
          "earlier v9 build to a later one (v9-rc3 → v9-rc5, v9-rc3 → v9, v9-rc5 → v9)",
      );
    }
    const transactions = this.#transactions(input, input.ledger, input.transactions);
    this.#dropPending();
    this.#used = true;
    const block: ApplyInput = {
      transactions: [...transactions],
      ...(input.outcomes === undefined ? {} : { outcomes: input.outcomes }),
      ...(input.transactionContracts === undefined ? {} : { transactionContracts: input.transactionContracts }),
      height: input.height,
      hash: input.hash,
      parentHash: input.parentHash,
      timestampMs: input.timestampMs,
      parentTimestampMs: input.parentTimestampMs,
      firstRegularAtParentTime: input.firstRegularAtParentTime,
    };
    const keys: Keys = { release: input.release ?? [committed.key], contracts: input.contracts ?? [] };
    if (!converts && !carries) {
      return this.#pend(committed.adapter, input, this.#applied(committed.adapter, input, committed.state, block, keys));
    }
    const adapter = await this.#adapter(input.ledger);
    let state: StateHandle;
    if (carries) {
      // An upgrade within v9: the state at U loaded in F's package by its key, then F applied to it.
      state = adapter.load(committed.key, this.#storeFor(`carry the ${committed.ledger} state into ${input.ledger}`));
    } else {
      // The v8 state at U is converted first, then F is applied to it (see the module comment).
      const convert = adapter.convertFromV8;
      if (convert === undefined) throw new Error(`the ledger ${input.ledger} adapter has no convertFromV8`);
      state = convert(committed.key, this.#storeFor("convert the v8 state"));
    }
    this.#installed.add(adapter);
    try {
      return this.#pend(adapter, input, this.#applied(adapter, input, state, block, keys));
    } finally {
      adapter.dispose(state);
    }
  }

  /**
   * `block` committed (the host sends it once the `COMMIT` that holds the block answered): its pending state becomes
   * the committed one. False when not pending.
   */
  commit(block: BlockId): boolean {
    const pending = this.#pending;
    if (pending === null || !same(pending, block)) return false;
    if (this.#committed !== null) this.#committed.adapter.dispose(this.#committed.state);
    this.#committed = {
      ...idOf(pending),
      ledger: pending.ledger,
      adapter: pending.adapter,
      state: pending.state,
      key: pending.key,
      root: pending.root,
    };
    this.#pending = null;
    // The database holds the block's nodes now: they enter the node cache, less those evicted with the block.
    for (const [name, node] of this.#batch) if (!this.#evicted.has(name)) this.#cache.put(name, node);
    this.#endBatch();
    this.#used = true;
    return true;
  }

  /**
   * Drops the kept parses at heights up to `upTo` and of the blocks `hashes` names, their native objects freed (task
   * 12.5: see {@link LedgerEngine.evict}); returns how many it dropped.
   */
  async release(drop: { readonly upTo?: bigint; readonly hashes?: readonly Uint8Array[] }): Promise<number> {
    const named = new Set((drop.hashes ?? []).map(hexOf));
    let dropped = 0;
    for (const [key, kept] of [...this.#kept]) {
      if (named.has(key) || (drop.upTo !== undefined && kept.height <= drop.upTo)) {
        this.#kept.delete(key);
        await this.#forget(kept);
        dropped += 1;
      }
    }
    return dropped;
  }

  /** Frees the native objects of a kept parse (its arrays and plain data stay where they are kept). */
  async #forget(kept: Kept): Promise<void> {
    const adapter = await this.#adapters.get(kept.ledger)?.catch(() => undefined);
    adapter?.forgetTransactions(kept.transactions);
  }

  /**
   * The state after block `input` when the engine holds it, committed or pending (which it then commits), its reset
   * made when one is due (see the module comment); null when it holds another or none, and nothing changes.
   */
  async hold(input: LoadState): Promise<LoadedState | null> {
    const holds = (held: Held | null): held is Held =>
      held !== null && same(held, input) && held.ledger === input.ledger && sameBytes(held.key, input.stateKey);
    if (holds(this.#pending) && !holds(this.#committed)) this.commit(input);
    const held = this.#committed;
    if (!holds(held)) return null;
    // Only with nothing pending: a pending block applied again must get its kept batch back.
    const due =
      this.#store !== undefined && this.#pending === null && this.#used && this.#resetInterval > 0n && held.height % this.#resetInterval === 0n;
    return due ? this.#loaded(input) : { stateRoot: held.root, loaded: false };
  }

  /**
   * Makes the state the database stores for block `input`, by its key, the committed state (see the module comment):
   * the state held already when it is that block's with that key ({@link hold}), else one read through the node store.
   */
  async load(input: LoadState): Promise<LoadedState> {
    const held = await this.hold(input);
    if (held !== null) return held;
    // The committed state is replaced: no zswap state key built from the states before may outlive them.
    this.#forgetZswapKeys();
    return this.#loaded(input);
  }

  /**
   * Frees the states held, empties the packages ({@link #forgetNodes}) and loads the state after `input` from its key,
   * lazy: the committed state from then on. Freed before the load: while a state lives, a new one's nodes resolve to
   * its loaded ones.
   */
  async #loaded(input: LoadState): Promise<LoadedState> {
    const store = this.#storeFor("load a state");
    const adapter = await this.#adapter(input.ledger);
    this.#dropPending();
    const before = this.#committed;
    this.#committed = null;
    before?.adapter.dispose(before.state);
    await timedAsync("reset", () => this.#forgetNodes());
    const state = adapter.load(input.stateKey, store);
    this.#installed.add(adapter);
    const root = adapter.stateRoot(state);
    this.#committed = { ...idOf(input), ledger: input.ledger, adapter, state, key: input.stateKey, root };
    this.#used = false;
    return { stateRoot: root, loaded: true };
  }

  /**
   * Has every loaded package forget the stored nodes it read or flushed since the last reset, once the engine holds no
   * state. A package refuses, naming it, a node a live object still holds (a kept parse's native object): that node is
   * left, and asked again at the next reset.
   */
  async #forgetNodes(): Promise<void> {
    const held = new Map<string, Uint8Array>();
    const all = [...this.#touched];
    for (const adapter of await this.#loadedAdapters()) {
      for (let from = 0; from < all.length; from += FORGET_AT_ONCE) {
        const asked = new Map(all.slice(from, from + FORGET_AT_ONCE));
        for (;;) {
          try {
            adapter.evict([...asked.values()]);
            break;
          } catch (error) {
            const name = error instanceof WebAssembly.RuntimeError ? undefined : /node ([0-9a-f]{64}) is still held/.exec(String(error))?.[1];
            const key = name === undefined ? undefined : asked.get(name);
            if (name === undefined || key === undefined) throw error;
            asked.delete(name);
            held.set(name, key);
          }
        }
      }
    }
    this.#touched = held;
  }

  /** The adapters loaded so far. */
  async #loadedAdapters(): Promise<LedgerPackage[]> {
    const loaded = await Promise.all([...this.#adapters.values()].map((loading) => loading.catch(() => undefined)));
    return loaded.filter((adapter) => adapter !== undefined);
  }

  /**
   * Drops the nodes reclamation deletes from the node cache and from every loaded package's caches, so a later block
   * that needs one again flushes it again. When the package refuses (a live object still holds one), the kept parses' native objects are
   * freed and the eviction is tried once more. A second refusal rejects with {@link EvictionRefused}; the main thread
   * answers by ending this thread and starting a new one. A trap is never retried.
   */
  async evict(keys: readonly Uint8Array[]): Promise<number> {
    if (keys.length === 0) return 0;
    for (const name of keys.map(hexOf)) {
      this.#cache.delete(name);
      if (this.#pending !== null) this.#evicted.add(name);
    }
    let packages = 0;
    for (const adapter of await this.#loadedAdapters()) {
      try {
        adapter.evict([...keys]);
      } catch (first) {
        if (first instanceof WebAssembly.RuntimeError) throw first;
        // A live object holds one: reclamation keeps what the held states reach through the stored child lists, so
        // it is a kept parse's (a later block's transaction carrying the same value) or, should one hold it, an
        // object nothing here can reach, or one holding it by reference where the stored lists embed it. The kept
        // parses' native objects are freed — the block's apply parses them again — and the eviction tried once more.
        for (const kept of this.#kept.values()) await this.#forget(kept);
        try {
          adapter.evict([...keys]);
        } catch (second) {
          if (second instanceof WebAssembly.RuntimeError) throw second;
          throw new EvictionRefused(
            `the ${adapter.ledger} package refuses to forget ${keys.length} swept node(s) after the ledger worker freed ` +
              `every kept parse's native objects: ${second instanceof Error ? second.message : String(second)}`,
          );
        }
      }
      packages += 1;
    }
    return packages;
  }

  /**
   * Runs one module's ledger tasks for block `input` and returns their results by task name. Each task runs on the
   * block's kept parse: its native objects, `rawPackages()` of its ledger and, for a task that declares `needsState`,
   * the committed state, which must be the state before the block. Each result is checked as plain data. A task that
   * throws, returns anything else, or that the worker's entry does not give fails with {@link LedgerTaskFailed}; a trap
   * is thrown as it is (the worker ends).
   */
  async tasks(input: TaskRun): Promise<Readonly<Record<string, unknown>>> {
    const declared = this.#tasks.get(input.module);
    const named = input.tasks.map((name) => {
      const task = declared?.find((candidate) => candidate.name === name);
      if (task === undefined) {
        throw new LedgerTaskFailed(
          input.module,
          name,
          input.height,
          "is not one the ledger worker has: its entry gives the worker the modules the host ships, with their tasks " +
            "(runLedgerWorker(modules))",
        );
      }
      return task;
    });
    const adapter = await this.#adapter(input.ledger);
    const kept = this.#transactions(input, input.ledger, input.transactions);
    const transactions = Object.freeze(kept.map((bytes) => adapter.nativeTransaction(bytes)));
    const packages = adapter.rawPackages();
    const results: Record<string, unknown> = {};
    for (const task of named) {
      // Block 0 has no state before it (the genesis state is made in its apply), so such a task gets none there.
      const stateBefore = task.needsState && input.height > 0n ? this.#stateBefore(input, task.name) : undefined;
      let result: unknown;
      try {
        // The trace's `task.<module>.<task>`: the task's own work on this thread (for a task that returns a promise,
        // its part before the first await).
        result = await timed(`task.${input.module}.${task.name}`, () =>
          task.run(
            Object.freeze({
              height: input.height,
              hash: input.hash,
              ledger: input.ledger,
              transactions,
              packages,
              ...(stateBefore === undefined ? {} : { stateBefore }),
            }),
          ),
        );
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) throw error;
        throw new LedgerTaskFailed(input.module, task.name, input.height, `threw: ${error instanceof Error ? error.message : String(error)}`);
      }
      results[task.name] = this.#plain(
        result,
        (problem) =>
          new LedgerTaskFailed(
            input.module,
            task.name,
            input.height,
            `returned ${problem}: a task returns structured-cloneable plain data, never a ledger package's object`,
          ),
      );
    }
    return results;
  }

  /** The state before block `input` for its task `task`: the committed state, which must be at h − 1. */
  #stateBefore(input: TaskRun, task: string): StateHandle {
    const committed = this.#committed;
    if (committed === null || committed.height !== input.height - 1n || !sameBytes(committed.hash, input.parentHash)) {
      throw new LedgerTaskFailed(
        input.module,
        task,
        input.height,
        `needs the state before the block, and the ledger worker holds ${committed === null ? "no state" : `the state at ${committed.height}`}` +
          " (core-ledger-state's on-compute has it hold that state)",
      );
    }
    return committed.state;
  }

  /** A retained state's root: the state is loaded by its key beside the held ones, then dropped. */
  async retained(input: LoadState): Promise<{ readonly stateRoot: Uint8Array }> {
    const store = this.#storeFor("load a retained state");
    const adapter = await this.#adapter(input.ledger);
    const state = adapter.load(input.stateKey, store);
    this.#installed.add(adapter);
    try {
      return { stateRoot: adapter.stateRoot(state) };
    } finally {
      adapter.dispose(state);
    }
  }

  /** What the engine holds now. */
  holds(): EngineHolding {
    const parsed = [...this.#kept]
      .sort(([a, x], [b, y]) => (x.height < y.height ? -1 : x.height > y.height ? 1 : a < b ? -1 : a > b ? 1 : 0))
      .map(([key]) => key);
    return Object.freeze({
      committed: this.#committed === null ? null : idOf(this.#committed),
      pending: this.#pending === null ? null : idOf(this.#pending),
      parsed: Object.freeze(parsed),
    });
  }
}
