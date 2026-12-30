/**
 * The ledger worker thread's main function, {@link runLedgerWorker}. A ledger worker entry calls it with the modules the
 * process runs, the same modules as on the main thread, so the worker has their ledger tasks: functions cannot cross
 * between threads. It is internal: a host program gives its modules through a module file both threads import
 * (`startUmbraDB`'s `modulesFrom`), never an entry of its own.
 *
 * Entries that call it:
 * - UmbraDB's own entry (`./entry.ts`): the tasks of UmbraDB's core modules (`src/backbone/ledger-tasks.ts`), plus the
 *   user modules of the module file the process names (`LedgerWorkerOptions.modules`: the `umbradb` command's
 *   configuration file, a `{ file }` configuration's, or `modulesFrom`).
 * - A test's entry, given to `startLedgerWorker` as `LedgerWorkerOptions.entry`, which calls
 *   `runLedgerWorker([...CORE_LEDGER_TASK_MODULES, ...its modules])`.
 * - The browser build, which runs UmbraDB's entry in its ledger worker's bundle.
 *
 * It runs the engine (`./engine.ts`) over the adapters `../load.ts` loads, or over a test package's loader
 * (`workerData.loader`), together with the worker's side of the node-store bridge (`./node-bridge.ts`). It answers the
 * main thread's requests one at a time, in the order they came (`./host.ts`).
 *
 * A package that traps (a WebAssembly `RuntimeError`), in a request's work or in a ledger task, leaves its module in no
 * known state. The answer says so (`fatal`), nothing runs after it, and the host ends the thread.
 *
 * It runs only as a thread of its own, so it is out of coverage; what it runs, the engine and the bridge, is covered on
 * the main thread too.
 */

import { parentPort, workerData } from "node:worker_threads";
import type { LedgerName, LedgerPackage, LedgerPackageOptions } from "../types.js";
import { LedgerEngine, type LedgerLoader, type LedgerWorkerModule, ledgerTasksOf } from "./engine.js";
import { posting, requestArrived, requestEnded, requestStarted, startWorkerTrace, traceClock } from "../../trace/worker-trace.js";
import { bridgeStore } from "./node-bridge.js";

export type { LedgerWorkerModule } from "./engine.js";
import type { FromLedgerWorker, LedgerRequest, ToLedgerWorker } from "./protocol.js";

interface LoaderModule {
  loadLedger?(ledger: LedgerName, options: LedgerPackageOptions, data: unknown): Promise<LedgerPackage>;
  loadLedgerPackage?: LedgerLoader;
  probe?(): unknown;
}

/** What the thread is started with (`./host.ts`'s `startLedgerWorker`). */
interface WorkerData {
  readonly memory: SharedArrayBuffer;
  readonly loader: string | null;
  readonly loaderData?: unknown;
  /** The node cache's limit in bytes (`./node-cache.ts`); the engine's own when absent. */
  readonly nodeCacheBytes?: number;
  /**
   * Whether the process is traced (`src/trace/trace.ts`): each applied block's entry is then posted to the host, and
   * the answers and node requests say when they were posted (`./protocol.ts`).
   */
  readonly trace?: boolean;
}

/**
 * Runs this thread as the ledger worker, with the ledger tasks of `modules` (see the module comment). Throws outside a
 * worker thread.
 */
export async function runLedgerWorker(modules: readonly LedgerWorkerModule[] = []): Promise<void> {
  if (parentPort === null) throw new Error("runLedgerWorker runs in the ledger worker's thread, which startLedgerWorker starts");
  const port = parentPort;
  const tasks = ledgerTasksOf(modules);
  const { memory, loader, loaderData, nodeCacheBytes, trace } = workerData as WorkerData;
  const traced = trace === true;
  if (traced) startWorkerTrace((entry) => port.postMessage({ type: "trace", entry } satisfies FromLedgerWorker));
  /** Posts `message`; in a traced process it says when, and the time posting an answer is recorded. Untraced, as given. */
  const send = (message: Exclude<FromLedgerWorker, { readonly type: "trace" }>): void => {
    if (!traced) return port.postMessage(message);
    if (message.type === "answer") posting(() => port.postMessage({ ...message, at: traceClock() } satisfies FromLedgerWorker));
    else port.postMessage({ ...message, at: traceClock() } satisfies FromLedgerWorker);
  };
  const loaded = (loader === null ? await import("../load.js") : await import(loader)) as LoaderModule;
  const load: LedgerLoader =
    loaded.loadLedger === undefined
      ? (loaded.loadLedgerPackage as LedgerLoader)
      : (ledger, options) => (loaded.loadLedger as NonNullable<LoaderModule["loadLedger"]>)(ledger, options, loaderData);
  let current = 0;
  const store = bridgeStore(memory, () => send({ type: "node", id: current }));
  const engine = new LedgerEngine({ load, store, tasks, ...(nodeCacheBytes === undefined ? {} : { nodeCacheBytes }) });

  const run = async (request: LedgerRequest): Promise<unknown> => {
    switch (request.type) {
      case "parse":
        return engine.parse(request.ledger, request.block, request.transactions);
      case "genesis-root":
        return engine.genesisRoot(request.ledger, request.bytes);
      case "genesis":
        return engine.genesis(request.input);
      case "apply":
        return engine.apply(request.input);
      case "commit":
        return engine.commit(request.block);
      case "release":
        return engine.release(request.drop);
      case "hold":
        return engine.hold(request.input);
      case "load":
        return engine.load(request.input);
      case "retained":
        return engine.retained(request.input);
      case "evict":
        return engine.evict(request.keys);
      case "tasks":
        return engine.tasks(request.input);
      case "probe":
        return loaded.probe?.() ?? null;
    }
  };

  let chain: Promise<void> = Promise.resolve();
  /** The trap that left the package in no known state, after which nothing runs (the host ends the thread). */
  let trapped: Error | null = null;
  port.on("message", ({ id, request, at }: ToLedgerWorker) => {
    // Traced only (null otherwise): when the request arrived, for the time it waits and the time the thread is idle.
    const arrival = requestArrived(at);
    chain = chain.then(async () => {
      requestStarted(request.type, arrival);
      current = id;
      store.begin();
      try {
        if (trapped !== null) throw trapped;
        const value = await run(request);
        send({ type: "answer", id, ok: true, value });
      } catch (thrown) {
        const fatal = thrown instanceof WebAssembly.RuntimeError;
        const error = thrown instanceof Error ? thrown : new Error(String(thrown));
        const read = store.lastError === null ? "" : ` (the node store: ${store.lastError})`;
        send({
          type: "answer",
          id,
          ok: false,
          fatal,
          error: { name: error.name, message: `${error.message}${read}` },
        });
        if (fatal) trapped = error;
      } finally {
        requestEnded();
      }
    });
  });
}
