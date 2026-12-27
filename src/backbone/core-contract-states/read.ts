/**
 * A contract's state as of a height, as `ContractState.serialize` bytes, for a module to decode with its own library.
 * Nodes are read here and decoded in a worker thread (`./state-worker.ts`), since the main thread loads no ledger.
 *
 * Request time only: the nodes come from `core_ledger_state.nodes` (module guide §4.4). The caller must require
 * `contract-states`, `ledger-state` and `blocks`, whose tables this reads. Ledger v9 states only.
 *
 * **Two ways to a state's bytes.** Both keep what they give in memory, up to `cacheBytes` (`./kept-states.ts`), and
 * answer a state that is kept without reading a node.
 * - {@link ContractStateReader.rebuild}, for a route: called once the request's read ended (`afterRead`,
 *   `../../modules/route.ts`), it reads the nodes in a read of its own. At most {@link MAX_REBUILDS} are in progress in
 *   a reader, and the others wait in the order asked, holding their key and neither a database session nor a node. So
 *   no number of requests for states takes the sessions other routes need, or memory for their nodes. Requests for one
 *   state share one rebuild, and one that nobody waits for any more is not started.
 * - {@link ContractStateReader.load}, inside the caller's read. It holds that read's session while the thread works, and
 *   never waits for a rebuild another request asked for: that one may itself be waiting for a session.
 */

import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { ReadHandle, ReadOnlyDatabase } from "../../db/api.js";
import { childRefKeys } from "../../ledger/node-refs.js";
import type { LedgerName, StoredNode } from "../../ledger/types.js";
import { typeScriptEntry } from "../../ledger/worker/host.js";
import { nodesByKey } from "../core-ledger-state/sql.js";
import { KeptStates } from "./kept-states.js";
import { lastStateRow } from "./sql.js";

/** Where a contract's state as of a height is stored: what {@link ContractStateReader.load} reads. */
export interface ContractStateRef {
  /** The height `core-contract-states` recorded the state at. */
  readonly height: bigint;
  /** The ledger version of that block. */
  readonly ledger: LedgerName;
  /** The state's root node key: the same key is the same state. */
  readonly key: Uint8Array;
}

/** A contract's state as of a height. */
export interface ContractStateAt {
  /** The height `core-contract-states` recorded the state at: the last block at or below the asked height that touched the contract. */
  readonly height: bigint;
  /** The ledger version of that block, the version to decode `bytes` with. */
  readonly ledger: LedgerName;
  /** The state's tagged serialization, as `ContractState.serialize` gives it. Shared with other readers: not to be changed. */
  readonly bytes: Uint8Array;
}

export interface ContractStateReaderOptions {
  /** The most bytes of nodes one state may take; a larger state is refused. 16 MiB by default. */
  readonly maxBytes?: number;
  /** The most bytes of states kept in memory, the least recently used leaving first; 0 keeps none. 64 MiB by default. */
  readonly cacheBytes?: number;
}

/** A request to the worker thread. */
export interface StateRequest {
  readonly id: number;
  readonly ledger: LedgerName;
  readonly key: Uint8Array;
  readonly nodes: StoredNode[];
}

/** The worker thread's answer. */
export type StateAnswer =
  | { readonly id: number; readonly bytes: Uint8Array }
  | { readonly id: number; readonly error: string; readonly fatal: boolean };

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

/** The default of `cacheBytes`: 64 MiB. */
export const DEFAULT_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * How many states a reader rebuilds at once: one in the thread, and the next ones' nodes read meanwhile so that it does
 * not wait for the database. Each holds a session only while its nodes are read, and its nodes until the thread took
 * them.
 */
export const MAX_REBUILDS = 4;

/** The bound of a rebuild's own read, in milliseconds. */
const REBUILD_READ_TIMEOUT_MS = 20_000;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A copy that owns its buffer, so posting it to the thread does not copy the buffer a driver may have sliced it from. */
const own = (bytes: unknown): Uint8Array => new Uint8Array(bytes as Uint8Array);

function workerEntry(): URL {
  const compiled = new URL("./state-worker.js", import.meta.url);
  return existsSync(compiled) ? compiled : typeScriptEntry(new URL("./state-worker.ts", import.meta.url));
}

interface Pending {
  readonly resolve: (bytes: Uint8Array) => void;
  readonly reject: (error: unknown) => void;
}

/** A state asked for with {@link ContractStateReader.rebuild} and not given yet: waiting for its turn, or in progress. */
interface Rebuild {
  readonly id: string;
  readonly db: Pick<ReadOnlyDatabase, "read">;
  readonly ref: ContractStateRef;
  /** The requests it answers; one that gave up is no longer here. */
  readonly waiting: Set<Pending>;
}

/** The threads that run, of every reader in the program: what {@link closeContractStateReaders} ends. */
const threads = new Set<StateThread>();

/**
 * A reader's worker thread, with the states asked of it and not given yet. It keeps the program running only while there
 * are any. It takes requests until it is `ending`: by {@link StateThread.end}, a trap, or by itself.
 */
class StateThread {
  ending = false;
  readonly #worker = new Worker(workerEntry());
  readonly #pending = new Map<number, Pending>();
  #next = 1;
  /** Called once nothing is pending, for {@link end}. */
  #idle: (() => void) | undefined;
  #ended: Promise<void> | undefined;

  constructor() {
    const worker = this.#worker;
    threads.add(this);
    worker.on("message", (answer: StateAnswer) => {
      const request = this.#pending.get(answer.id);
      if (request === undefined) return;
      this.#pending.delete(answer.id);
      if ("bytes" in answer) request.resolve(answer.bytes);
      else request.reject(new Error(`reading a contract state failed: ${answer.error}`));
      if (!("bytes" in answer) && answer.fatal) {
        this.ending = true;
        void worker.terminate();
      } else if (this.#pending.size === 0) this.#rest();
    });
    worker.on("error", (error: Error) => this.#gone(new Error(`the contract-state thread failed: ${error.message}`, { cause: error })));
    worker.on("exit", (code) => this.#gone(new Error(`the contract-state thread exited with code ${code}`)));
    // After the listeners: adding the one for messages makes the thread's port keep the program running again.
    worker.unref();
  }

  /** The bytes of the state `ref` names, joined from its `nodes`. */
  join(ref: ContractStateRef, nodes: StoredNode[]): Promise<Uint8Array> {
    const request: StateRequest = { id: this.#next++, ledger: ref.ledger, key: ref.key, nodes };
    return new Promise((resolve, reject) => {
      if (this.#pending.size === 0) this.#worker.ref();
      this.#pending.set(request.id, { resolve, reject });
      this.#worker.postMessage(request);
    });
  }

  /** Ends the thread once it gave every state asked of it. */
  end(): Promise<void> {
    this.ending = true;
    this.#ended ??= (async () => {
      if (this.#pending.size > 0) await new Promise<void>((resolve) => (this.#idle = resolve));
      await this.#worker.terminate();
    })();
    return this.#ended;
  }

  /** Nothing is pending. */
  #rest(): void {
    this.#worker.unref();
    this.#idle?.();
  }

  /** The thread ended, or is about to: what is pending fails with `error`. */
  #gone(error: Error): void {
    this.ending = true;
    threads.delete(this);
    for (const request of this.#pending.values()) request.reject(error);
    this.#pending.clear();
    this.#rest();
  }
}

/** What a state is kept and shared by: its ledger and its root key, which name one state for good. */
const idOf = (ref: ContractStateRef): string => `${ref.ledger}:${hex(ref.key)}`;

/**
 * Reads contract states (see the module comment). Its worker thread starts on the first read, keeps the program running
 * only while a state is being read, and ends with {@link close} or when a process of the program stops.
 */
export class ContractStateReader {
  readonly #maxBytes: number;
  readonly #kept: KeptStates;
  /** The rebuilds asked for and not done, by state: those in progress and those waiting for their turn. */
  readonly #rebuilds = new Map<string, Rebuild>();
  /** Those waiting for their turn, in the order asked. */
  readonly #queue: Rebuild[] = [];
  /** How many are in progress. */
  #busy = 0;
  #thread: StateThread | undefined;

  constructor(options: ContractStateReaderOptions = {}) {
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#kept = new KeptStates(options.cacheBytes ?? DEFAULT_CACHE_BYTES);
  }

  /**
   * The state of the contract at `address` (32 bytes) as of `height` (by default the height `read` sees), or null
   * when no block at or below it touched the contract, or before the first block commits.
   */
  async read(read: ReadHandle, address: Uint8Array, height: bigint | null = read.height): Promise<ContractStateAt | null> {
    const ref = await this.locate(read, address, height);
    if (ref === null) return null;
    return { height: ref.height, ledger: ref.ledger, bytes: await this.load(read, ref) };
  }

  /** Where {@link read} would read from, in one query: a caller that cached the state at `ref.height` can stop here. */
  async locate(read: ReadHandle, address: Uint8Array, height: bigint | null = read.height): Promise<ContractStateRef | null> {
    if (address.length !== 32) throw new RangeError(`a contract address is 32 bytes, not ${address.length}`);
    if (height === null) return null;
    const row = await lastStateRow(read, address, height);
    if (row === undefined) return null;
    if (row.ledger_version === null) {
      throw new Error(
        `the contract's state at height ${String(row.height)} has no ledger version: core_block_commit.runtimes holds no ` +
          "row at or below it",
      );
    }
    return { height: row.height as bigint, ledger: row.ledger_version as LedgerName, key: own(row.state_key) };
  }

  /**
   * The state's bytes, inside the caller's `read` (see the module comment): kept ones, or its nodes read through `read`
   * and joined in the worker thread. Not to be changed: others are given the same bytes. A state over `maxBytes` is
   * refused with a `RangeError`.
   */
  async load(read: ReadHandle, ref: ContractStateRef): Promise<Uint8Array> {
    const id = idOf(ref);
    const kept = this.#kept.get(id);
    if (kept !== undefined) return kept;
    const bytes = await this.join(ref, await this.#nodes(read, ref.key));
    this.#kept.keep(id, bytes);
    return bytes;
  }

  /**
   * The state's bytes, for a caller whose read ended (see the module comment): as {@link load} gives them, its nodes
   * read through `db` when its turn comes. Never called inside a read: with every session held by a caller that waits
   * here, no rebuild would get one. Once `signal` is aborted it rejects with the signal's reason, and the rebuild is not
   * started if nobody else waits for it.
   */
  rebuild(db: Pick<ReadOnlyDatabase, "read">, ref: ContractStateRef, signal?: AbortSignal): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = idOf(ref);
      const kept = this.#kept.get(id);
      if (kept !== undefined) return resolve(kept);
      let rebuild = this.#rebuilds.get(id);
      if (rebuild === undefined) {
        rebuild = { id, db, ref, waiting: new Set() };
        this.#rebuilds.set(id, rebuild);
        this.#queue.push(rebuild);
      }
      const { waiting } = rebuild;
      const leave = (): void => {
        waiting.delete(request);
        reject(signal?.reason);
      };
      const ended = (): void => signal?.removeEventListener("abort", leave);
      const request: Pending = {
        resolve: (bytes) => (ended(), resolve(bytes)),
        reject: (error) => (ended(), reject(error)),
      };
      waiting.add(request);
      signal?.addEventListener("abort", leave, { once: true });
      this.#advance();
    });
  }

  /** Ends the worker thread once it gave the states asked of it; a later read starts another. */
  async close(): Promise<void> {
    await this.#thread?.end();
  }

  /** Starts the rebuilds whose turn it is, passing over those nobody waits for any more. */
  #advance(): void {
    while (this.#busy < MAX_REBUILDS) {
      const next = this.#queue.shift();
      if (next === undefined) return;
      if (next.waiting.size === 0) {
        this.#rebuilds.delete(next.id);
        continue;
      }
      this.#busy++;
      void this.#run(next);
    }
  }

  /** Rebuilds `rebuild`'s state and answers everyone waiting for it, with the error when it fails; never rejects. */
  async #run({ id, db, ref, waiting }: Rebuild): Promise<void> {
    let answer: (request: Pending) => void;
    try {
      const nodes = await db.read((read) => this.#nodes(read, ref.key), { timeoutMs: REBUILD_READ_TIMEOUT_MS });
      const bytes = await this.join(ref, nodes);
      this.#kept.keep(id, bytes);
      answer = (request) => request.resolve(bytes);
    } catch (error) {
      answer = (request) => request.reject(error);
    }
    // Before the requests are answered, so that one that asks again after a failure starts a new rebuild.
    this.#rebuilds.delete(id);
    this.#busy--;
    for (const request of waiting) answer(request);
    this.#advance();
  }

  /** Every node reachable from `key`, a level per statement. */
  async #nodes(read: ReadHandle, key: Uint8Array): Promise<StoredNode[]> {
    const nodes: StoredNode[] = [];
    const seen = new Set<string>([hex(key)]);
    let level = [key];
    let bytes = 0;
    while (level.length > 0) {
      const rows = await nodesByKey(read, level);
      if (rows.length !== level.length) {
        const found = new Set(rows.map((row) => hex(row.node_key as Uint8Array)));
        const missing = level.find((asked) => !found.has(hex(asked))) as Uint8Array;
        throw new Error(`the contract state ${hex(key)} has a node that is not stored: ${hex(missing)}`);
      }
      const next: Uint8Array[] = [];
      for (const row of rows) {
        const node = { key: own(row.node_key), data: own(row.data), children: own(row.children) };
        bytes += node.data.length + node.children.length;
        if (bytes > this.#maxBytes) throw new RangeError(`the contract state ${hex(key)} is larger than ${this.#maxBytes} bytes`);
        nodes.push(node);
        for (const child of childRefKeys(node.children)) {
          const id = hex(child);
          if (seen.has(id)) continue;
          seen.add(id);
          next.push(child);
        }
      }
      level = next;
    }
    return nodes;
  }

  /** The bytes of the state `ref` names, joined from its `nodes` in the worker thread. Protected for tests that hold it. */
  protected join(ref: ContractStateRef, nodes: StoredNode[]): Promise<Uint8Array> {
    if (this.#thread === undefined || this.#thread.ending) this.#thread = new StateThread();
    return this.#thread.join(ref, nodes);
  }
}

/**
 * {@link ContractStateReader.close} for every reader of the program: the end of a process's stop. Another process of the
 * same program loses no read: what it asked for is given, and its next read starts a thread again.
 */
export async function closeContractStateReaders(): Promise<void> {
  await Promise.all([...threads].map((thread) => thread.end()));
}

let shared: ContractStateReader | undefined;

/** The reader the process shares. */
export function sharedContractStateReader(): ContractStateReader {
  shared ??= new ContractStateReader();
  return shared;
}

/** {@link ContractStateReader.read} on the reader the process shares. */
export function readContractState(read: ReadHandle, address: Uint8Array, height?: bigint | null): Promise<ContractStateAt | null> {
  return sharedContractStateReader().read(read, address, height === undefined ? read.height : height);
}
