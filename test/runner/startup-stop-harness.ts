import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { NodeBlockSource, nodeSourceOf } from "../../src/backbone/core-block-fetch/node-source.js";
import { type ChainCheck, type ChainCheckInput, checkChain } from "../../src/backbone/core-chain/index.js";
import { NodeClient, type NodeClientOptions } from "../../src/node/client.js";
import type { ConnectSocket } from "../../src/node/socket.js";
import { connectWebSocket } from "../../src/node/ws-socket.js";
import { engineInputOf, handleOf, type UmbraDBHandle, type UmbraDBOptions } from "../../src/library/start-umbradb.js";
import { type EngineInput, type EngineOptions, type ProcessHandle, terminationSignal } from "../../src/runner/process.js";
import type { ProcessBackend, ProcessDatabase } from "./process-backends.js";
import { core, startProcess, testBuild } from "./process-build.js";
import { freePort } from "./process-harness.js";

/**
 * What the tests of a stop during startup share (`startup-stop.test.ts` and its negative control
 * `startup-stop.negative-control.test.ts`). During startup, a stop must take effect before startup's next step and
 * end any wait for the node at once, including an unreachable node's retries. The shared parts:
 * - a process on a new database whose startup waits for a node it cannot reach. The node is a closed port, so every
 *   connection is refused and the node client retries it with its back-off;
 * - the stop there, by `ProcessHandle.stop()` or by SIGTERM (`terminationSignal` on an emitter of the test's);
 * - what the process did then ({@link A167Observation}), and the oracle {@link a167Problems}.
 *
 * The process is the tests' build (`process-build.ts`) with the node source on the `core` entry's `node`
 * (`nodeSourceOf`, as `umbradb run` makes it) and `backoffCeilingMs` 1 s, so a client that kept retrying would connect
 * again every second. Its node clients — the one it makes, through the `nodeClient` seam, and any a negative control's
 * startup makes — connect through a connector that counts each attempt and those made once the test stopped the
 * process, and note whether they were closed ({@link NodeWatch}). After the bound the test closes whatever the process
 * left open, so that a process that did not stop (the defect, a negative control) still ends and closes its database.
 */

/** The bound: the process ends within 5 s of its stop. */
export const STOP_LIMIT_MS = 5_000;

/** How long the tests watch for a connection attempt once the process closed or the bound passed: two retries. */
export const WATCH_MS = 2_500;

/** How long a process may take to reach its retrying startup on a loaded machine. */
export const PATIENCE_MS = 120_000;

/** The `core` entry's `backoffCeilingMs` here: a client that kept retrying would connect again every second. */
export const CEILING_MS = 1_000;

/** A node client that notes whether it was closed. */
class WatchedClient extends NodeClient {
  closedByProcess = false;

  override close(): Promise<void> {
    this.closedByProcess = true;
    return super.close();
  }
}

/**
 * The node clients a process made and their connection attempts: each attempt is counted, and counted again as late
 * once {@link stopped} is set — set by the test in the same turn as it stops the process, so an attempt the process
 * scheduled before the stop and made after it counts as late.
 */
export class NodeWatch {
  stopped = false;
  attempts = 0;
  late = 0;
  readonly #clients: WatchedClient[] = [];
  /** How each attempt connects: `ws` unless given (the loop-stop tests give one that cuts the node at a request). */
  readonly #through: ConnectSocket;

  constructor(through: ConnectSocket = connectWebSocket) {
    this.#through = through;
  }

  readonly connect: ConnectSocket = (url, events, timers) => {
    this.attempts += 1;
    if (this.stopped) this.late += 1;
    return this.#through(url, events, timers);
  };

  /** A client on `options` (the process's, with its `onRetry`), connecting through {@link connect}. */
  client(options: NodeClientOptions): NodeClient {
    const client = new WatchedClient({ ...options, connect: this.connect });
    this.#clients.push(client);
    return client;
  }

  get clients(): number {
    return this.#clients.length;
  }

  /** How many of the clients were not closed. */
  open(): number {
    return this.#clients.filter((client) => !client.closedByProcess).length;
  }

  /** Closes every client (the test's clean-up of a process that did not stop): its calls end with `handle-closed`. */
  async closeAll(): Promise<void> {
    await Promise.all(this.#clients.map((client) => client.close()));
  }
}

/**
 * How a test stops the process: its handle's `stop()` (the engine's `ProcessHandle.stop()`, or a library host's
 * `UmbraDBHandle.stop()`), SIGTERM through `terminationSignal`, or a library host's own `AbortSignal` aborted.
 */
export type StopBy = "stop" | "sigterm" | "signal";

/**
 * How a run starts its process: the engine with the tests' build (`startProcess`), or as a library host does —
 * `startUmbraDB`'s input for the same configuration (`engineInputOf`, the command's build) and the handle it gives
 * (`handleOf`), with the run's node client seam added.
 */
export type StartVia = "engine" | "library";

/** What a run reads of its process: the engine's handle or a library host's. */
export type StopHandle = Pick<ProcessHandle, "status" | "closed" | "ended" | "stop">;

/** What one run of a stop during startup showed. */
export interface A167Observation {
  /** Before the stop: the state, and the attempts of its `node-retrying` condition (null without one). */
  readonly before: { readonly state: string; readonly retrying: number | null };
  /** The state just after the stop. */
  readonly atStop: string;
  /** From the stop to `closed`, in milliseconds; null when it had not closed within {@link STOP_LIMIT_MS}. */
  readonly closedMs: number | null;
  /** How processing had ended at that point (`ended`'s kind), or null when it had not. */
  readonly ended: string | null;
  /** The state then. */
  readonly after: string;
  /** The node clients the process made, and how many of them were not closed by the end of the watch. */
  readonly clients: number;
  readonly openClients: number;
  /** Connection attempts to the node before the stop, and after it until the end of the watch. */
  readonly attemptsBefore: number;
  readonly attemptsAfter: number;
  /** Null when the database the process opened was closed; otherwise how it was not. */
  readonly unclean: string | null;
}

/** The oracle: every problem with what was observed, none when the stop during startup behaved as required. */
export function a167Problems(observed: A167Observation): string[] {
  const problems: string[] = [];
  const { before } = observed;
  if (before.state !== "starting" || before.retrying === null || observed.attemptsBefore < 2) {
    problems.push(
      `before the stop the process was ${before.state} with node-retrying at ${before.retrying} after ` +
        `${observed.attemptsBefore} connection attempts, not starting and retrying the node`,
    );
  }
  if (observed.atStop !== "stopping") problems.push(`the stop left the process ${observed.atStop}, not stopping`);
  if (observed.closedMs === null) problems.push(`the process did not close within ${STOP_LIMIT_MS} ms of its stop`);
  if (observed.ended !== "signal") {
    problems.push(`processing ended ${observed.ended ?? "not at all"} within ${STOP_LIMIT_MS} ms of the stop, not by the signal`);
  }
  if (observed.after !== "stopping") problems.push(`after the stop the process was ${observed.after}, not stopping`);
  if (observed.openClients > 0) problems.push(`node clients not closed: ${observed.openClients} of ${observed.clients}`);
  if (observed.attemptsAfter > 0) problems.push(`connection attempts to the node after the stop: ${observed.attemptsAfter}`);
  if (observed.unclean !== null) problems.push(`the database was not closed: ${observed.unclean}`);
  return problems;
}

/** PGlite's `pg_control` state: 1 when shut down, 6 in production (`DBState`, at byte 16). */
const controlState = (directory: string): number => readFileSync(join(directory, "global", "pg_control")).readUInt32LE(16);

/** Null when the process's database is closed: no session of the process left (PostgreSQL), or shut down (PGlite). */
export async function databaseLeftOpen(kind: ProcessBackend["kind"], db: ProcessDatabase): Promise<string | null> {
  if (kind === "pglite") {
    const state = controlState(db.directory as string);
    return state === 1 ? null : `PGlite's pg_control state is ${state}, not 1 (shut down)`;
  }
  const sql = "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'umbradb'";
  const deadline = Date.now() + 30_000;
  for (;;) {
    const [row] = await db.query(sql);
    const sessions = Number(row?.n);
    if (sessions === 0) return null;
    if (Date.now() > deadline) return `${sessions} sessions of the process are still open`;
    await sleep(50);
  }
}

/** The process's `node-retrying` attempts, or null without the condition. */
export function retryingOf(handle: Pick<ProcessHandle, "status">): number | null {
  const condition = handle.status().conditions.find((one) => one.code === "node-retrying");
  return condition !== undefined && "attempts" in condition ? condition.attempts : null;
}

/** Waits until startup retries the node: `starting`, with `node-retrying` at 2 attempts or more. */
async function startupRetrying(handle: Pick<ProcessHandle, "status">, watch: NodeWatch): Promise<void> {
  const deadline = Date.now() + PATIENCE_MS;
  for (;;) {
    const { state } = handle.status();
    const retrying = retryingOf(handle);
    if (state === "starting" && retrying !== null && retrying >= 2 && watch.attempts >= 2) return;
    if (state !== "starting" || Date.now() > deadline) {
      throw new Error(`startup never retried the node: ${JSON.stringify(handle.status(), (_, v) => (typeof v === "bigint" ? `${v}` : v))}`);
    }
    await sleep(20);
  }
}

/** Resolves with the milliseconds from `from` to `closed`, or null once {@link STOP_LIMIT_MS} passed first. */
export async function closedWithin(handle: Pick<ProcessHandle, "closed">, from: number): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), STOP_LIMIT_MS);
  });
  try {
    return await Promise.race([handle.closed.then(() => performance.now() - from), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A negative control's startup check against the node, given the run's {@link NodeWatch} and the options the process
 * made its client with.
 */
export type CheckOf = (watch: NodeWatch, options: () => NodeClientOptions) => NonNullable<EngineInput["checkChain"]>;

/**
 * One run on `db` (see the module comment): the process's startup retries the node, `by` stops it, and the run
 * observes the state, `closed` against the bound, how processing ended, the node clients and their connection attempts
 * over {@link WATCH_MS} more, then — after closing what the process left — whether the database was closed. `check`
 * replaces startup's checks against the node (a negative control's).
 */
export async function a167Run(
  backend: ProcessBackend,
  db: ProcessDatabase,
  by: StopBy,
  check?: CheckOf,
  via: StartVia = "engine",
): Promise<A167Observation> {
  const node = `ws://127.0.0.1:${await freePort()}`;
  const watch = new NodeWatch();
  let options: NodeClientOptions | undefined;
  const signals = new EventEmitter();
  const termination = by === "sigterm" ? terminationSignal(signals) : undefined;
  const host = by === "signal" ? new AbortController() : undefined;
  const signal = termination?.signal ?? host?.signal;
  const data = { entries: [core(db.setting, 1, { extra: { node, backoffCeilingMs: CEILING_MS } })] };
  const seams = {
    nodeClient: (given: NodeClientOptions) => {
      options = given;
      return watch.client(given);
    },
    ...(check === undefined ? {} : { checkChain: check(watch, () => options as NodeClientOptions) }),
  };
  const handle: StopHandle =
    via === "engine"
      ? startProcess({
          declarations: testBuild([]).declarations,
          config: { data },
          source: nodeSourceOf,
          ...seams,
          ...(signal === undefined ? {} : { signal }),
          log: () => undefined,
        })
      : libraryProcess({ config: { data }, ...(signal === undefined ? {} : { signal }) }, seams);
  let observed: Omit<A167Observation, "unclean">;
  try {
    await startupRetrying(handle, watch);
    const before = { state: handle.status().state, retrying: retryingOf(handle) };
    const attemptsBefore = watch.attempts;
    watch.stopped = true;
    const from = performance.now();
    stopBy(by, handle, signals, host);
    const atStop = handle.status().state;
    const closedMs = await closedWithin(handle, from);
    const ended = handle.status().ended?.kind ?? null;
    const after = handle.status().state;
    await sleep(WATCH_MS);
    observed = {
      before,
      atStop,
      closedMs,
      ended,
      after,
      clients: watch.clients,
      openClients: watch.open(),
      attemptsBefore,
      attemptsAfter: watch.late,
    };
  } finally {
    // A process that did not stop: its clients closed, so that its startup's node calls end and it closes.
    await watch.closeAll();
    await handle.stop();
    termination?.dispose();
  }
  return { ...observed, unclean: await databaseLeftOpen(backend.kind, db) };
}

/** Stops `handle` `by` (see {@link StopBy}): its `stop()`, SIGTERM on `signals`, or the host's `controller` aborted. */
export function stopBy(by: StopBy, handle: Pick<ProcessHandle, "stop">, signals: EventEmitter, controller?: AbortController): void {
  if (by === "stop") void handle.stop();
  else if (by === "sigterm") signals.emit("SIGTERM");
  else controller?.abort(new Error("the host stops UmbraDB"));
}

/**
 * A library host's process for `options` (see {@link StartVia}): the engine given `startUmbraDB`'s input plus `seams`,
 * under the handle `startUmbraDB` gives.
 */
export function libraryProcess(options: UmbraDBOptions, seams: Partial<EngineOptions>): UmbraDBHandle {
  const { input } = engineInputOf(options);
  return handleOf(startProcess({ ...input, ...seams }));
}

/**
 * The negative control's startup: `core-chain`'s checks against the node as they are, asked through a node source
 * over a client of its own that the stop does not reach. The client is made from the process's options, so the process
 * shows its `node-retrying`. Its wait for block 0 ignores the stop, as every startup's did before startup honoured
 * stops.
 */
export const ignoringWait: CheckOf =
  (watch, options) =>
  (input: ChainCheckInput): Promise<ChainCheck> =>
    checkChain({ ...input, source: new NodeBlockSource({ client: watch.client(options()), prefetchWindow: 64, tipCap: 600 }) });
