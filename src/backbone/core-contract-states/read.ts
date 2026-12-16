/**
 * A contract's state as of a height, as `ContractState.serialize` bytes, for a module to decode with its own library.
 * Nodes are read here and decoded in a worker thread (`./state-worker.ts`), since the main thread loads no ledger.
 *
 * Request time only: the nodes come from `core_ledger_state.nodes` (module guide §4.4). The caller must require
 * `contract-states`, `ledger-state` and `blocks`, whose tables this reads. Ledger v9 states only.
 */

import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { ReadHandle } from "../../db/api.js";
import { childRefKeys } from "../../ledger/node-refs.js";
import type { LedgerName, StoredNode } from "../../ledger/types.js";
import { typeScriptEntry } from "../../ledger/worker/host.js";
import { STATES_TABLE } from "./sql.js";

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
  /** The state's tagged serialization, as `ContractState.serialize` gives it. */
  readonly bytes: Uint8Array;
}

export interface ContractStateReaderOptions {
  /** The most bytes of nodes one state may take; a larger state is refused. 16 MiB by default. */
  readonly maxBytes?: number;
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

/**
 * The contract's last state at or below `$2`, with the ledger version in force at its height (the runtimes row at or
 * below it).
 */
const STATE_SQL = `SELECT s.height, s.state_key,
    (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= s.height ORDER BY r.height DESC LIMIT 1)
      AS ledger_version
  FROM ${STATES_TABLE} s WHERE s.contract_address = $1 AND s.height <= $2 ORDER BY s.height DESC LIMIT 1`;
const NODES_SQL = "SELECT node_key, data, children FROM core_ledger_state.nodes WHERE node_key = ANY($1::bytea[])";

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A copy that owns its buffer, so posting it to the thread does not copy the buffer a driver may have sliced it from. */
const own = (bytes: unknown): Uint8Array => new Uint8Array(bytes as Uint8Array);

function workerEntry(): URL {
  const compiled = new URL("./state-worker.js", import.meta.url);
  return existsSync(compiled) ? compiled : typeScriptEntry(new URL("./state-worker.ts", import.meta.url));
}

interface Pending {
  readonly resolve: (bytes: Uint8Array) => void;
  readonly reject: (error: Error) => void;
}

/** Reads contract states (see the module comment). Its worker thread starts on the first read and does not keep the process alive. */
export class ContractStateReader {
  readonly #maxBytes: number;
  #worker: Worker | null = null;
  readonly #pending = new Map<number, Pending>();
  #next = 1;

  constructor(options: ContractStateReaderOptions = {}) {
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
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
    const [row] = await read.query(STATE_SQL, [address, height]);
    if (row === undefined) return null;
    if (row.ledger_version === null) {
      throw new Error(
        `the contract's state at height ${String(row.height)} has no ledger version: core_block_commit.runtimes holds no ` +
          "row at or below it",
      );
    }
    return { height: row.height as bigint, ledger: row.ledger_version as LedgerName, key: own(row.state_key) };
  }

  /** The state's bytes: its nodes read from the database and joined in the worker thread. */
  async load(read: ReadHandle, ref: ContractStateRef): Promise<Uint8Array> {
    const nodes = await this.#nodes(read, ref.key);
    return this.#decode({ id: this.#next++, ledger: ref.ledger, key: ref.key, nodes });
  }

  /** Ends the worker thread; a later read starts another. */
  async close(): Promise<void> {
    const worker = this.#worker;
    this.#worker = null;
    if (worker !== null) await worker.terminate();
  }

  /** Every node reachable from `key`, a level per statement. */
  async #nodes(read: ReadHandle, key: Uint8Array): Promise<StoredNode[]> {
    const nodes: StoredNode[] = [];
    const seen = new Set<string>([hex(key)]);
    let level = [key];
    let bytes = 0;
    while (level.length > 0) {
      const rows = await read.query(NODES_SQL, [level]);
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

  #decode(request: StateRequest): Promise<Uint8Array> {
    const worker = this.#thread();
    return new Promise((resolve, reject) => {
      this.#pending.set(request.id, { resolve, reject });
      worker.postMessage(request);
    });
  }

  #thread(): Worker {
    if (this.#worker !== null) return this.#worker;
    const worker = new Worker(workerEntry());
    worker.unref();
    worker.on("message", (answer: StateAnswer) => {
      const pending = this.#pending.get(answer.id);
      if (pending === undefined) return;
      this.#pending.delete(answer.id);
      if ("bytes" in answer) {
        pending.resolve(answer.bytes);
        return;
      }
      pending.reject(new Error(`reading a contract state failed: ${answer.error}`));
      if (answer.fatal) void worker.terminate();
    });
    const end = (error: Error): void => {
      if (this.#worker === worker) this.#worker = null;
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
    };
    worker.on("error", (error: Error) => end(new Error(`the contract-state thread failed: ${error.message}`, { cause: error })));
    worker.on("exit", (code) => end(new Error(`the contract-state thread exited with code ${code}`)));
    this.#worker = worker;
    return worker;
  }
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
