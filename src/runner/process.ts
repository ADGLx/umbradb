/**
 * The engine: the one lifecycle every entry point starts a process through (`umbradb run`, the browser demo).
 * {@link startProcess} loads the configuration, resolves the build, runs the runner's startup, runs the finalized
 * loop, and publishes the process's state.
 *
 * **Startup** runs these steps in order; each step refuses with its own typed error:
 * 1. Load the configuration ({@link EngineConfig}): a `{ file }` imported against `cwd` (`loadConfig`), with its
 *    `modules` export, or the data given; and a module file's list when the user modules come from one
 *    (`loadModuleList`, `startUmbraDB`'s `modulesFrom`). No other file is looked for.
 * 2. Resolve the build and the configuration (`resolve`, `./resolve.ts`): the command's build with the user modules ({@link UserModulesSource}) validated, the data held to the
 *    plain-data rules and validated, and the `core` entry's operational and secret fields taken from its latest
 *    revision of the build's version, for the whole run: the database, the node, `listen.api`, the timeouts, the
 *    development opt-in, the core's stop. User modules given as objects that declare ledger tasks refuse here
 *    (`ledger-tasks-need-modules-from`: the ledger worker imports files, never objects). Then the network plan
 *    (`planNetwork`, {@link EngineNetwork}): what listens and what connects, from the request and the addresses the
 *    revision writes; a host's request at odds with them refuses here (`network-address-conflict`). A host program's own checks of this step
 *    ({@link LibraryChecks}: its options, before the load; what resolved, after) refuse here too.
 * 3. Make the process's one node client from this revision's `node` (`nodeOptionsOf`), and the block source from the
 *    revision and that client: the node's (`core-block-fetch`'s node source, `nodeSourceOf`).
 * 4. Open the database that revision names (`openConfiguredDatabase`; PGlite is refused without its opt-in) and start
 *    its writer (`startWriter`: the lock, and the durability probe, whose warnings are logged). Then check the
 *    checksum `core-chain`'s first migration was recorded with against the build's (`checkFirstApplied`), before
 *    anything else is read: a database whose tables an earlier build created is refused with
 *    `migration-checksum-changed` before a read names a column it lacks.
 * 5. In one read, read the cursor (the block source's), the configuration history (`readHistoryProvides`) and the
 *    chain's identity (`readIdentity`). Check the history against the configuration (`checkHistory`), so that every
 *    refusal comes before any migration.
 * 6. Run `core-chain`'s startup checks against the node, through the block source (`checkChain`), also before any
 *    migration. At every start, the genesis hash is checked against the configured network's (`configuredGenesisOf`
 *    of the `core` revision). On a database with a cursor, the checks also compare the stored genesis hash
 *    (`genesis-mismatch`), wait while the node's finalized head is below the cursor (the condition
 *    `waiting-for-node`), and compare the node's hash at the cursor (`cursor-hash-mismatch`).
 * 7. Resolve the graph from the check (`resolveGraph`, `graphInputOf`). Then:
 *    - build the schema plan and the process contexts, with each part's revisions ({@link processRevisions});
 *    - bind `core-chain` to its context with what startup checked and opened (`bindCoreChain`: the configuration, the
 *      declarations, the cursor, the database, S, the genesis hash, the node client, the revision's ledger table);
 *    - bind `core-block-fetch` to the block source when the source gives block items (`bindCoreBlockFetch`), and the
 *      core module `core-chain-events` when it is enabled and the source gives a block's events
 *      (`bindCoreChainEvents`);
 *    - when the graph has `core-block-parsed` or `core-ledger-state`: check the vendored ledger packages
 *      (`checkLedgerPackages`: `package-hash-mismatch` names a changed file, `invalid-configuration` names a
 *      `ledgerSources` entry that is not `vendored`), start the process's ledger worker once per process
 *      (`startLedgerWorker`), and bind the parts to it (`bindLedgerParser`; `bindCoreLedgerState`, with the source's
 *      ledger calls);
 *    - run the migrations and `on-start-db` (`startDatabase`), each through its context's publishing window.
 *      `core-chain`'s `on-start-db` records the history and the identity and publishes its `process` items. A failing
 *      `on-start-db` names its point and module, as a failing `on-start-api` does (a `CallbackFailure`);
 *    - seal the contexts (`process-item-missing`).
 * 8. On a database without a cursor, after every bootstrap step has run, wait while S is above the node's finalized
 *    head (`waitForNode`). The process stays `starting`, with the condition `waiting-for-node`.
 * 9. Run `on-start-api` and serve the module API where the plan puts it (`startModuleApi`; the command's at
 *    `listen.api`).
 * 10. Run the finalized loop, with the core's stop and the upgrade boundary ({@link upgradeBoundary}).
 *
 * A refusal closes what startup opened: the node client, the ledger worker, the database (its writer lock released),
 * then the block source. It rejects {@link ProcessHandle.started} with the reason's code (`startupRejection`): the
 * refusal itself when it is an `UmbraError` of that code, else one whose `cause` is what failed. The process stays up,
 * `refused` with the refusal's reason, until it is stopped.
 *
 * **A stop during startup** ({@link ProcessHandle.stop}, or {@link EngineOptions.signal}) is no refusal: `started`
 * rejects with the abort reason, as `fetch` does — the signal's `reason`, or for `stop()` an `AbortError`
 * `DOMException` —, in place of whatever the step it cut short threw (a closed node client's `handle-closed`, the stop's
 * own abort); the process is `stopping` with no reason.
 *
 * **Every close runs whole** ({@link closeSteps}): startup's after a refusal, {@link ProcessHandle.stop}'s, and the end
 * of a refused configuration. Each step runs whatever an earlier one did; a step that fails is logged (`close: <step>
 * failed (<code>): <message>`), a refusal stays the one thrown, and `closed` resolves.
 *
 * **A refusal of the configuration step** (class A) ends the process instead. The class is the startup step's: steps
 * 1 and 2 — loading the configuration, the declarations, its plain data and validation, the choice of its revision,
 * the network plan, and a host program's own checks ({@link EngineOptions.library}: its options, its in-memory chain,
 * the settings it refuses) —, before the database opens, the ledger worker starts or any port opens. The process logs
 * every finding with its path (`./configuration-refusal.ts`) and opens no admin listener (it listens only once the plan
 * is made and the step passed). It is
 * `refused` with `closed` resolved, so nothing is left to stop, and `umbradb run` then exits 1. Every later refusal
 * (class B) keeps the process up, as above.
 *
 * A retryable failure of steps 4 to 8 (`connection-lost`, `node-unreachable`) refuses nothing. After the retry back-off
 * (see **Retries**), steps 4 to 10 run again, with new process contexts and new bindings of `core-chain` and
 * `core-block-fetch`; the node client and the block source are kept. The waits come before the module API, so a retry
 * never finds it open.
 *
 * **The state** ({@link ProcessStatus}) is exactly one of these:
 * - `starting` until the loop runs;
 * - `refused` when startup refused;
 * - `syncing` or `following`, by the lag (the latest finalized head the block source holds, at least the one the loop
 *   last read, minus the cursor) against `followingThreshold`;
 * - `stopped` once processing ended at the core's stop or before an upgrade boundary. At a boundary it has the
 *   condition `upgrade-required`. The process stays up, and the module API answers at the cursor;
 * - `halted` when processing failed. A failure before the `COMMIT` left nothing of its height (the loop rolled it
 *   back); one after it left the height committed. The process stays up: the module API answers at the cursor, and the
 *   database stays open until the process is stopped;
 * - `stopping` from {@link ProcessHandle.stop} on.
 *
 * **The finalized head reported** (`status().head`, hence `/status`'s, the lag, the state and readiness) is the head
 * the loop last read, raised at each read of the status to the latest one the block source holds
 * (`BlockSource.latestHead`). That read asks nothing of the chain and changes nothing of processing: the loop still
 * reads the head once per batch. So a head the node finalizes during a batch shows at once, rather than once the loop
 * has processed the batch and read the head again. The reported head never goes back, and is null until the loop has
 * read one: a first startup shows none.
 *
 * `refused` and `halted` carry their reason ({@link ProcessReason}: the error code, the height, the module and the
 * point; `./failures.ts`). The process is ready (`/health/ready`, `readinessOf`) when `stopped`, and otherwise unless a
 * set `readinessLag` is exceeded; it is never ready while `starting`, `refused`, `halted` or `stopping`.
 *
 * While startup waits for the node (steps 6 and 8), the process is `starting` with the condition `waiting-for-node`,
 * next to a retry's condition when one is raised. The block source's own conditions are the process's too, such as
 * `finality-stall` while the node source's queue is full.
 *
 * `slow-block` shows while the loop's height in progress has run longer than the process revision's `slowBlockMs`. It
 * gives the height, the point it is in, and the first module running there or null (`./loop.ts` defines the window and
 * its limits). It is logged when raised and when that height commits or its run fails, and published at once each
 * time. Nothing cuts the height off or retries it because of its time.
 *
 * The same condition shows while callbacks that the loop awaits outside a height's processing run too long: a height's
 * `on-after-db-write` and `on-stop-height` after its commit (one window), an `on-finalized` (at the height of the head
 * it announces), and the callbacks delivered again at a run's start (at the cursor's height). It clears when its
 * window ends; the log lines name the window. The admin endpoints show all of this.
 *
 * **Retries.** A lost database connection (`connection-lost`) and an unreachable node (`node-unreachable`) are the two
 * retryable codes. Wherever startup's later steps or the loop meet them, they never halt or refuse. The process raises
 * the condition `database-retrying` or `node-retrying` with the attempts and the height, waits the back-off
 * (`backoffDelay`: 1 s, doubling up to the process revision's `backoffCeilingMs`), and runs again
 * :
 * - startup runs again from its database steps;
 * - the loop runs again. It first reads the cursor on the writer, whose new session takes the lock again. A
 *   height that failed after its `on-parse` and is not committed is processed again from `on-compute`, its earlier
 *   items kept. After a lost `COMMIT` that did land, the loop goes on with the height's `on-after-db-write`. A cursor
 *   that is neither halts with `unexpected-cursor` (`./loop.ts`);
 * - after any other failure, the loop runs again from the cursor, which it delivers again.
 *
 * The condition clears, and the back-off starts again from 1 s, once startup completes, a height commits, or the loop
 * finds nothing to process. A stop ends the wait at once.
 *
 * The node client retries its own calls and its connection without limit, with the same back-off
 * (`../node/client.ts`), so a finalized call never fails with `node-unreachable`. While it retries, the process shows
 * `node-retrying` too, with the most attempts the client counted for one call or for the connection since it began
 * retrying, and the height the loop processes or waits for (null during startup). The process logs each of the
 * client's retries (`node retries in <ms> ms (node-retrying, <call or connect>, attempt <n>): …`). The condition clears
 * when the client stops retrying.
 *
 * **SIGTERM.** {@link terminationSignal} gives a signal that SIGTERM of the `process` it is given aborts. Aborting {@link EngineOptions.signal}, or
 * calling {@link ProcessHandle.stop}, enters `stopping` and aborts the loop's signal. The loop finishes the height in
 * progress (so a block whose transaction is open commits) and starts no other. The process awaits it, then closes the
 * module API (WebSocket clients get 1001, every connection ends), the node client, the ledger worker, the database, the
 * contract-state readers' threads and the block source.
 *
 * During startup, a stop takes effect before the next step and ends every wait for the chain at once. It closes the
 * node client and the block source first. So each node call that startup awaits ends (an unreachable node's retries
 * included), and no connection is attempted after the stop.
 *
 * Once the loop runs, a stop closes the node client at once when no block transaction is open, or else as soon as the
 * open one has committed or rolled back. A node call that the loop awaits outside a transaction then ends with
 * `handle-closed`, its retries included: for example the next height's block through the node source's prefetch, or
 * the state root that `core-ledger-state`'s `on-compute` awaits. Processing ends with the signal. The height in
 * progress stores nothing and is processed again after a restart; if it had committed, its later points are delivered
 * again then.
 *
 * The stop is in the log, in two lines. When it begins: what asked for it — `stop()`, or `signal` with the abort
 * reason's text, which for `umbradb run` is the signal's name — and what it lets finish: the height in progress,
 * which commits or stores nothing, none, or startup (`stopping (signal: SIGTERM): height 412 is in progress; …`). Once
 * processing (or startup) has ended by it: the last height the process saw committed — its cursor in memory —, or that
 * it saw none or had not read the cursor; a restart resumes after the cursor the database stored
 * (`processing stopped (signal: SIGTERM): the last height this process saw committed is 412; a restart resumes after
 * the stored cursor`). The line claims nothing of the database: a `COMMIT` whose answer was lost may have stored the
 * height after the one the process saw, and the stop reads nothing to find out. A stop after processing ended by itself
 * (a refusal, a halt, the core's stop) logs the first line only.
 *
 * **The pause, and the backup on SIGUSR2.** The loop pauses between heights while a hold of the process's
 * {@link LoopPauses} is kept (`./pause.ts`, `./loop.ts`). {@link ProcessHandle.pause} takes one until
 * {@link ProcessHandle.resume}.
 *
 * A process whose `core` revision sets `backupOnSignal` listens for SIGUSR2 on its {@link EngineOptions.backupSignals}
 * port, from the moment that revision is known until the process has closed; without the port it listens for nothing
 * and logs that SIGUSR2 writes no backup there. Each SIGUSR2
 * takes a hold, writes the backup of the cursor's height once the loop is paused there (by the same rules as the backup
 * at stop: `backupAtStop`, `../backup/backup.ts`), and releases the hold, so processing goes on from the next height.
 * All of it is logged.
 * - A SIGUSR2 while a backup is pending or being written adds none.
 * - After processing ended (the core's stop, a halt), a SIGUSR2 writes at once.
 * - While stopping, or after a refused startup, it writes none.
 *
 * A stop waits for a backup being written before it closes the database.
 *
 * **The configuration hash** is read once at startup, after step 7's `on-start-db` recorded the configuration
 * (`readConfigHash`: the hash of the process's own `core_chain.config`). It is kept in memory for the run: the module
 * API sets it as `X-Umbra-Config-Hash` on every answer.
 *
 * **Paths.** Every relative path the process meets — a `{ file }`, a PGlite `path`, a backup's target, at the stop and
 * on SIGUSR2 included — resolves against {@link EngineOptions.cwd}; nothing here reads the working directory.
 *
 * **Logs** go through the configuration's redaction (`configRedactor`) once it is validated, and before that through
 * the data's secrets as far as they are known (the resolver's `knownSecrets`, from the moment the data is given or the
 * file imported, before a module file is imported or the user modules are checked; the URL patterns only before). A
 * refusal of the configuration itself is logged finding by finding, with those secrets and the ones the validation
 * read (the resolver's `refusalSecrets`) redacted in what may hold the host's text — the messages, the file — and the
 * codes and UmbraDB's paths as written: `startup refused: <code> (<n> findings); the process ends`, then
 * `startup refused: <path>: <message> [<code>]` for each finding; `started` rejects with the refusal redacted alike
 * (`shownRefusal`, its reason and its findings' rules kept), and admin shows its reason so. A later refusal, a halt and each retry are logged with their
 * reason's code (`startup refused: <code>: …`, `processing halted (<code>): …`, `processing retries in <ms> ms
 * (<condition>, attempt <n>): …`, `startup retries …`).
 *
 * **Ports.** What a process does to the program it runs in comes only through its ports, each off when absent, so a
 * host program's process does nothing to it by default; `umbradb run` gives all but the ledger worker's entry
 * :
 * - {@link EngineOptions.log}: the log; nothing is written anywhere without it;
 * - {@link EngineOptions.adminListener}: the admin listener and its thread; neither without it;
 * - {@link EngineOptions.backupSignals}: SIGUSR2 for `backupOnSignal`; no signal is listened for without it;
 * - {@link EngineOptions.backupAtStop}: the backup at the configured stop; none without it;
 * - {@link EngineOptions.workerOutput}: the worker threads' standard output and standard error inherited; read into
 *   the log without it (`./worker-output.ts`);
 * - {@link EngineOptions.ledgerWorkerEntry}: the ledger worker's script (the browser's); Node.js's entry without it.
 *
 * **The admin endpoints** (`../admin/`): every process has admin — the heartbeat, the publication of `status()`, the
 * fact reads and the mounted handler ({@link ProcessHandle.admin}) — and the {@link EngineOptions.adminListener} port,
 * when given, adds its listener:
 * - The heartbeat ticks from `startProcess` on and publishes `status()`: to the admin worker once it listens, else into
 *   the snapshot kept in memory, its timer then never keeping the program's event loop alive. It ends when the process
 *   has closed, or when a refusal of the configuration ends the process.
 * - `/status` and `/config` show the configuration once the resolver validated it, a refusal of the configuration step
 *   after that included; a refusal before it is shown redacted by the configuration's secrets as loaded.
 * - The admin listener starts where the network plan puts it (the command's on `listen.admin`, `0.0.0.0:8081` unless
 *   written) once the process's `core` revision and its plan are known, before the database opens, and never before
 *   (a refusal before that ends the process, as above). A listener that cannot listen (for
 *   example, when another listener holds the address) refuses startup with `listen-failed`. It closes after the
 *   database at {@link ProcessHandle.stop}.
 * - `/status`'s node shows the node client's connection state (published at once when it changes, and once the client
 *   and the source are made), and the block source's best head announced last and its queue depth
 *   (`BlockSource.nodeView`).
 *
 * **The handlers** a library host mounts in its own server exist from `startProcess`'s return on, whether or not a
 * surface listens:
 * - {@link ProcessHandle.api}: the module API's own handlers (`./api-server.ts`: the listener's rules — the body limit,
 *   the read timeout on PostgreSQL, the subscription protocol, its message limit and slow-subscriber close — and the
 *   core's headers) while the module API is open: from its start (step 9) through the states `syncing`, `following`,
 *   `stopped` and `halted`, and a stop's drain, until the stop closes it — its listener, and the subscriptions opened
 *   through the handlers. Otherwise (`starting`, `refused`, after the drain) the lifecycle's 503 (`./api-answers.ts`),
 *   with `X-Umbra-Version` and, once startup read it, `X-Umbra-Config-Hash`.
 * - {@link ProcessHandle.admin}: the four endpoints from the snapshot in memory, in every state and after `closed`.
 *
 * The browser demo, which has no Node.js server, reaches the same handlers through three internal members of the
 * handle, which `startUmbraDB` does not give a host: `api.fetch` (a fetch-style `Request` in, its
 * `Response` out, the module API's rules and headers), `api.connect` (the subscription protocol on a host's channel,
 * with the module API's message limit and slow-subscriber close, no envelope) and `admin.fetch`, each with the same
 * lifecycle as `api.http`, `api.upgrade` and `admin.http`; and it reads its process through {@link ProcessHandle.opened}.
 */

import { openedCursorHeight } from "../backbone/core-block-commit/sql.js";
import { bindCoreBlockFetch, CORE_BLOCK_FETCH_ID, isBlockItemSource } from "../backbone/core-block-fetch/core-block-fetch.js";
import { isBlockEventSource } from "../backbone/core-block-fetch/events.js";
import { bindLedgerParser, CORE_BLOCK_PARSED_ID } from "../backbone/core-block-parsed/core-block-parsed.js";
import { isBlockLedgerSource } from "../backbone/core-block-fetch/ledger-source.js";
import { bindCoreChainEvents, CORE_CHAIN_EVENTS_ID } from "../backbone/core-chain-events/core-chain-events.js";
import { closeContractStateReaders } from "../backbone/core-contract-states/read.js";
import { bindCoreLedgerState, CORE_LEDGER_STATE_ID } from "../backbone/core-ledger-state/core-ledger-state.js";
import {
  bindCoreChain,
  type ChainCheck,
  type ChainCheckInput,
  checkChain,
  configuredGenesisOf,
  CORE_CHAIN_ID,
  type NodeWait,
  nodeOptionsOf,
  readConfigHash,
  readHistoryProvides,
  readIdentity,
  waitForNode,
} from "../backbone/core-chain/index.js";
import { readinessOf } from "../backbone/core-health/readiness.js";
import { buildCoreVersion, type CoreVersion } from "../config/build.js";
import { openConfiguredDatabase } from "../config/database.js";
import { type DatabaseParts, databaseText } from "../config/database-parts.js";
import { CORE_ENTRY_ID } from "../config/entries.js";
import { checkHistory, graphInputOf, type HistoryCheck, runEntries, versionText } from "../config/history.js";
import { configModules, configModuleUrl, configPath, importConfig, loadModuleList } from "../config/load.js";
import { resolve } from "node:path";
import { type RecordedHistory, skippedText } from "../config/recorded-history.js";
import type { PlainObject } from "../config/plain-data.js";
import { configRedactor, type Redactor, redactor } from "../config/redact.js";
import type { CheckedConfig, CheckedEntry } from "../config/validate.js";
import type { Database, ReadHandle } from "../db/api.js";
import { checkFirstApplied, type MigrationPart, startDatabase } from "../db/migrate.js";
import { requestWriter } from "../db/request-writes.js";
import { startWriter } from "../db/writer-lock.js";
import { checkLedgerPackages, type VerifyLedgerPackagesOptions } from "../ledger/identity.js";
import type { LedgerTable } from "../ledger/version-table.js";
import { bindLedgerTasks, hasLedgerTasks, withLedgerTaskPoints } from "../ledger/tasks.js";
import { type LedgerHost, startLedgerWorker } from "../ledger/worker/host.js";
import { NODE_CACHE_BYTES } from "../ledger/worker/node-cache.js";
import type { WorkerOutput } from "./worker-output.js";
import { schemaPlan, skippedModules, tableIndexRequests } from "../modules/adapters.js";
import type { ModuleDeclaration, PointName, Revision } from "../modules/declaration.js";
import { backoffDelay } from "../node/backoff.js";
import type { NetworkShown } from "../admin/configuration.js";
import { mountedAdminFetch, mountedAdminHandler } from "../admin/mounted.js";
import { type AdminSeams, ProcessAdmin } from "../admin/process-admin.js";
import { type NodeFacts, utcText } from "../admin/snapshot.js";
import type { AdminStarter } from "../admin/server.js";
import { NodeClient, type NodeClientOptions, type NodeRetry } from "../node/client.js";
import { resolveGraph } from "../modules/graph.js";
import type { DeclarationSet } from "../modules/validation.js";
import {
  answerNotServing,
  type NodeHttpHandler,
  type NodeUpgradeHandler,
  notServingResponse,
  refuseChannelNotServing,
  refuseNotServing,
} from "./api-answers.js";
import type { ApiDocs } from "./api-docs.js";
import { blocksAgain } from "./blocks-again.js";
import type { CorsOrigins } from "./api-cross-origin.js";
import { type FetchHandler, type MountedApiSeams, type StartedModuleApi, startModuleApi } from "./api-server.js";
import { runningModules } from "./module-api.js";
import { TopicBus } from "./topic-bus.js";
import { followAll } from "./transaction-follower.js";
import { nodeSourceOf } from "../backbone/core-block-fetch/node-source.js";
import {
  addressText,
  type NetworkPlan,
  type NetworkRequest,
  type NetworkRule,
  knownSecrets,
  planNetwork,
  refusalSecrets,
  type Resolved,
  resolve as resolveBuild,
  type ServicePlan,
} from "./resolve.js";
import type { BlockSource, SourceCondition } from "./block-source.js";
import type { InMemoryBlockSource } from "./in-memory-source.js";
import { configurationRefusalLines, shownRefusal } from "./configuration-refusal.js";
import { CallbackFailure, isBackbonePart } from "./dispatch.js";
import { type ProcessReason, reasonOf, type RetryCode, retryOf, startupRejection } from "./failures.js";
import { followSignal } from "./host-signal.js";
import {
  FinalizedLoop,
  HeightFailure,
  type LoopEnd,
  type LoopInput,
  type SlowBlockEvent,
  type SlowWindow,
} from "./loop.js";
import { LoopPauses, type PauseBy, type PauseHold } from "./pause.js";
import { ProcessContexts } from "./process-context.js";
import type { ApiChannel } from "../library/channels.js";
import { type BackupInput, type BackupSeams, type BackupWritten, backupAtStop, writeBackup } from "../backup/backup.js";
import { databaseTarget } from "../config/database.js";
import { handleClosed, UmbraError } from "../db/errors.js";
import type { ContentDefinedTables } from "../determinism/contents-hash.js";
import type { TableName } from "../deterministic-postgresql/index.js";

/**
 * The configuration a process runs with: a file to load — a path, absolute or relative to {@link EngineOptions.cwd}, or
 * a file URL — or its data (a host's, the browser's bundle, a test's). Startup loads the file itself (`loadConfig`) and
 * holds given data to the same plain-data rules as a file's default export (`plainData`). No other file is looked for.
 */
export type EngineConfig = { readonly file: string | URL } | { readonly data: unknown };

/**
 * Where the build's user modules come from:
 * - `{ from: "config" }`: the configuration file's own `modules` export (`umbradb run`'s; a `{ data }` configuration
 *   has none);
 * - `{ from: URL }`: a module file's `modules` export (`startUmbraDB`'s `modulesFrom`), which startup imports
 *   (`loadModuleList`) and the ledger worker imports too;
 * - `{ modules }`: declarations given as objects (a host's, the browser demo's, a test's), which the ledger worker
 *   cannot import: a module of them that declares ledger tasks refuses startup (`ledger-tasks-need-modules-from`).
 */
export type UserModulesSource =
  | { readonly from: "config" | URL }
  | { readonly modules: readonly unknown[] };

/**
 * The build: its user modules, which the resolver joins to UmbraDB's own backbone parts and core modules (`resolve`,
 * `./resolve.ts`) — or, for the tests only, a build of their own (their test
 * backbone, core modules and user modules), not validated, in its place.
 */
export type EngineBuild =
  | { readonly userModules: UserModulesSource; readonly declarations?: undefined }
  | { readonly declarations: DeclarationSet; readonly userModules?: undefined };

/**
 * Which surfaces listen and connect, as the network plan makes it from this and the addresses the `core` revision
 * writes (`planNetwork`, `./resolve.ts`): `"configured"`, `umbradb run`'s — the module API at `listen.api` when written,
 * and admin at `listen.admin` or its default —, or a host program's request ({@link NetworkRequest}): nothing unless
 * asked, the module API's and admin's handlers then the host's to mount. Admin listens only through the
 * {@link EngineOptions.adminListener} port.
 */
export type EngineNetwork = "configured" | NetworkRequest;

/**
 * A host program's own checks of startup's configuration step (`startUmbraDB`'s, `../library/`), refusals of class A
 * like the configuration's own: the process ends `refused` by itself, nothing opened.
 */
export interface LibraryChecks {
  /** The refusal of the host's options, given before anything is read: startup refuses with it first. */
  readonly refusal: UmbraError | null;
  /** Throws the refusal of a build and configuration the host may not run, once they are resolved. */
  readonly resolved?: (resolved: Resolved) => void;
}

/** What {@link startProcess}, the engine, takes besides the build ({@link EngineInput}). */
export interface EngineOptions {
  /** The configuration (see {@link EngineConfig}). */
  readonly config: EngineConfig;
  /** Which surfaces listen and connect (see {@link EngineNetwork}). */
  readonly network: EngineNetwork;
  /** The negative controls' rules of the network plan: `NETWORK_RULES` (`./resolve.ts`) unless given. */
  readonly networkRules?: readonly NetworkRule[];
  /** A host program's checks of the configuration step (see {@link LibraryChecks}); none unless given. */
  readonly library?: LibraryChecks;
  /** The working directory: a relative `{ file }` resolves against it, never against the host's own. */
  readonly cwd: string;
  /**
   * The block source, or how to make it from the process's `core` revision and what the process shares with it, its
   * node client: a test seam. Unless given, the engine reads the node through `core-block-fetch`'s node source
   * (`nodeSourceOf`). A function is called once, after the configuration is validated and before the database opens.
   */
  readonly source?: BlockSource | ((core: CheckedEntry, shared: SourceShared) => BlockSource);
  /**
   * A host program's chain in memory (`startUmbraDB`'s `source`, which the library holds to exactly an
   * `InMemoryBlockSource`): the process's block source in place of the node's, and the process makes
   * no node client — the `core` revision's `node`, validated as the configuration format requires, is never contacted,
   * and the `node-client` item is absent (a module requiring it finds none).
   */
  readonly inMemorySource?: InMemoryBlockSource;
  /** Stops the process when it aborts ({@link terminationSignal} for SIGTERM). */
  readonly signal?: AbortSignal;
  /**
   * A port (see **Ports** in the module comment): where each log line goes, redacted, and the worker threads' output
   * unless {@link workerOutput} inherits it. Nothing is logged when absent.
   */
  readonly log?: (line: string) => void;
  /** The negative controls' startup checks against the node; `core-chain`'s `checkChain` unless given. */
  readonly checkChain?: (input: ChainCheckInput) => Promise<ChainCheck>;
  /** The negative controls' loop; the finalized loop unless given. */
  readonly loop?: new (input: LoopInput) => FinalizedLoop;
  /** The negative controls' choice of the process's `core` revision; `processCoreEntry` unless given. */
  readonly processCore?: (config: CheckedConfig) => CheckedEntry;
  /**
   * The tests' node client: makes the process's one client from the options the process gives it (the `core`
   * revision's, with the process's `onRetry` and `onRetryingChange`) — on a clock of the test's own; `new
   * NodeClient(options)` unless given.
   */
  readonly nodeClient?: (options: NodeClientOptions) => NodeClient;
  /**
   * A port: the admin listener (`../admin/`). Given, the admin endpoints are served through it — `startAdminServer`,
   * the admin worker on `listen.admin`, for `umbradb run`; a test's or a negative control's starter; the browser's
   * message channel — with the heartbeat, from startup until {@link ProcessHandle.stop}. Absent, there is no admin
   * thread and no admin port. A program or a test that starts several processes gives each its own `listen.admin`
   * (port 0 for a free one): a second process on one address refuses startup with `listen-failed` before its database
   * opens.
   */
  readonly adminListener?: AdminStarter;
  /**
   * The process's ledger worker: started when the graph has `core-block-parsed` or `core-ledger-state`, and closed with
   * the process. Unless given (a test package's, a negative control's), it is UmbraDB's own entry (`startLedgerWorker`
   * at {@link ledgerWorkerEntry}), which for a `{ file }` configuration imports that file in the worker for its user
   * modules' ledger tasks, as the main thread imports it ({@link ledgerWorkerOf}).
   */
  readonly ledgerWorker?: () => LedgerHost;
  /**
   * A port: the ledger worker's entry, a script the thread runs — the browser's Web Worker script. Node.js's
   * `worker_threads` entry of UmbraDB (`ledgerWorkerEntry` of `../ledger/worker/host.ts`) when absent.
   */
  readonly ledgerWorkerEntry?: URL;
  /**
   * A port: `"inherit"` gives the worker threads (the ledger worker, the admin worker) the process's own standard output
   * and standard error, as `umbradb run` does. Absent, each thread's two streams are read line by line into
   * {@link log}, or dropped without one (`./worker-output.ts`).
   */
  readonly workerOutput?: "inherit";
  /**
   * A port: `true` writes the backup at the configured stop (the `core` revision's `backupAtStop`, after the core's
   * `on-stop-height`), as `umbradb run` does. Absent, no backup is written at the stop, and a revision that sets
   * `backupAtStop` gets a log line saying so at the stop.
   */
  readonly backupAtStop?: boolean;
  /**
   * The startup check of the vendored ledger packages, given the `core` revision's `ledgerSources` before the ledger
   * worker starts: `checkLedgerPackages` (`../ledger/identity.ts`) unless given (a test's, over a copy of the packages;
   * a negative control's, which checks nothing).
   */
  readonly checkLedgerPackages?: (options: VerifyLedgerPackagesOptions) => void;
  /**
   * The process's configuration hash, read once at startup after `core-chain` recorded the configuration:
   * `readConfigHash` of its own database unless given (a negative control's, over its secrets).
   */
  readonly configHash?: (read: ReadHandle, core: CheckedEntry) => Promise<string>;
  /**
   * A port: where SIGUSR2 comes from for the `core` revision's `backupOnSignal` — `umbradb run`'s relay, which listens
   * for SIGUSR2 itself for the whole command and logs one it ignores, or a test's emitter. It is listened to only when
   * `backupOnSignal` is set, from the moment the process's `core` revision is known until the process has closed (see
   * the module comment). Absent, the process listens for no signal: `backupOnSignal` then writes nothing, which the
   * process logs.
   */
  readonly backupSignals?: BackupSignals;
  /**
   * The fault tests' named program point in every close (`stop()`'s, startup's after a refusal, the end of a refused
   * configuration): called with each step's name before the step runs; what it throws or rejects with is that step's
   * failure.
   */
  readonly closeFault?: (step: string) => unknown;
  /** The negative control's way of running the close steps; {@link closeSteps} unless given. */
  readonly closeHelper?: CloseHelper;
  /**
   * The negative controls' changes of the module API's mounted handlers only (`MountedApiSeams`: a limit, an error
   * answer, the core's headers, the module API they answer through); none unless given.
   */
  readonly mountedApi?: MountedApiSeams;
  /** The fact-read tests' hold and the negative controls' admin (`AdminSeams`); none unless given. */
  readonly adminSeams?: AdminSeams;
}

/** What {@link startProcess}, the engine, takes: the build and the options. */
export type EngineInput = EngineOptions & EngineBuild;

/** What delivers SIGUSR2 for `backupOnSignal`: Node.js's `process`, or a test's emitter. */
export interface BackupSignals {
  on(event: "SIGUSR2", listener: () => void): unknown;
  removeListener(event: "SIGUSR2", listener: () => void): unknown;
}

/** What the process shares with the block source it makes: its one node connection, S and its log. */
export interface SourceShared {
  /** The node client made from the process's `core` revision (`nodeOptionsOf`), or null for a revision with no node. */
  readonly nodeClient: NodeClient | null;
  /** S, the database's start. */
  readonly start: bigint;
  /** The process's log, redacted. */
  readonly log: (line: string) => void;
}

/** The process's state: exactly one at a time. */
export type ProcessState = "starting" | "refused" | "syncing" | "following" | "stopped" | "halted" | "stopping";

/** One entry at an upgrade boundary: its id, the revision's start, the version it needs, the build's. */
export interface UpgradeEntry {
  readonly id: string;
  readonly start: number;
  readonly needed: string | CoreVersion;
  readonly build: string | CoreVersion;
}

/** An upgrade boundary: its height, and the entries whose revision starting there this build does not carry. */
export interface UpgradeBoundary {
  readonly height: bigint;
  readonly entries: readonly UpgradeEntry[];
}

/** A condition of the process: `upgrade-required` at an upgrade boundary. */
export interface UpgradeCondition extends UpgradeBoundary {
  readonly code: "upgrade-required";
}

/**
 * A condition of the process, in one of two cases:
 * - a failure is being retried (`database-retrying` for a lost database connection, `node-retrying` for an unreachable
 *   node), after `attempts` failures since startup completed or the last commit, at `height` (null at startup, or at
 *   the loop's cursor read);
 * - the node client retries (`node-retrying`): its most attempts for one call or the connection since it began, at the
 *   height the loop processes or waits for (null at startup).
 */
export interface RetryCondition {
  readonly code: RetryCode;
  readonly attempts: number;
  readonly height: bigint | null;
}

/**
 * The condition `waiting-for-node`: startup waits, `starting`, for the node's finalized head to reach `height` (S on a
 * new database, the cursor on one with a cursor). `head` is the node's head when the wait began.
 */
export interface WaitingCondition extends NodeWait {
  readonly code: "waiting-for-node";
}

/**
 * The condition `slow-block`: the height in progress has run longer than `slowBlockMs` (the window of `./loop.ts`), or
 * callbacks that the loop awaits outside a height's processing have: the points after its commit, an `on-finalized`
 * (`height` is the head's), or the callbacks delivered again at a run's start. `point` is the point it is in, and
 * `module` the first module whose callback runs there, or null while none runs.
 *
 * It clears when its window ends: the height commits or its run fails, or the callbacks end or fail. Nothing cuts
 * anything off.
 */
export interface SlowBlockCondition {
  readonly code: "slow-block";
  readonly height: bigint;
  readonly point: PointName;
  readonly module: string | null;
}

/** How the log names a window outside a height's processing: when it is raised, and when it ended. */
const SLOW_WINDOW_NAMES: Readonly<
  Record<Exclude<SlowWindow, "height">, { readonly raised: string; readonly ended: string }>
> = {
  "after-commit": { raised: "after its commit", ended: "points after its commit" },
  finalized: { raised: "the new finalized head", ended: "on-finalized" },
  redelivery: { raised: "its re-delivery at the run's start", ended: "re-delivery" },
};

/**
 * The condition `paused`: the finalized loop is paused between heights (`./pause.ts`). `since` is the time it paused,
 * as RFC 3339 text in UTC; `by` is `pause` while a {@link ProcessHandle.pause} is kept, else `signal` (a backup on
 * SIGUSR2). It is gone once the loop runs again. Like every condition, it does not change readiness.
 */
export interface PausedCondition {
  readonly code: "paused";
  readonly since: string;
  readonly by: PauseBy;
}

/**
 * The process's conditions, among them the block source's own (`finality-stall`), `slow-block` and `paused`.
 */
export type ProcessCondition =
  | UpgradeCondition
  | RetryCondition
  | WaitingCondition
  | SourceCondition
  | SlowBlockCondition
  | PausedCondition;

/** How processing ended. */
export type ProcessingEnd =
  /** At its last height: the core's stop (`core`), or before an upgrade boundary (`upgrade`); the process is `stopped`. */
  | { readonly kind: "stopped"; readonly height: bigint; readonly core: boolean; readonly upgrade: UpgradeBoundary | null }
  /** Stopped by {@link ProcessHandle.stop} or the signal, during startup or processing. */
  | { readonly kind: "signal" }
  /** Startup refused or failed: `error` is what {@link ProcessHandle.started} rejected with. */
  | { readonly kind: "refused"; readonly error: unknown }
  /** The loop failed and did not retry (a `HeightFailure`, or a cursor read's error); the process is `halted`, up. */
  | { readonly kind: "failed"; readonly error: unknown };

/** The process's state now. */
export interface ProcessStatus {
  readonly state: ProcessState;
  /** Whether it should receive API traffic (`/health/ready`). */
  readonly ready: boolean;
  readonly conditions: readonly ProcessCondition[];
  /** The last committed height, null before any. */
  readonly cursor: bigint | null;
  /**
   * The finalized head: the latest one the block source holds, at least the one the loop last read; null before the
   * loop read one.
   */
  readonly head: bigint | null;
  /** The head minus the cursor (minus S − 1 before any height committed), at least 0; null without a head. */
  readonly lag: bigint | null;
  /** How processing ended, or null while it has not. */
  readonly ended: ProcessingEnd | null;
  /**
   * Why startup refused or processing halted: the reason's code, height, module and point, never a message. Null
   * before either; kept once the process is `stopping`.
   */
  readonly reason: ProcessReason | null;
}

/** What a process that started gives. */
export interface StartedProcess {
  /** The `core` revision whose operational and secret fields the process runs with. */
  readonly core: CheckedEntry;
  /** Where the module API listens (where the plan puts it: the command's `listen.api`), or null without it. */
  readonly api: { readonly host: string; readonly port: number } | null;
  /** S, the database's start. */
  readonly start: bigint;
}

/** An address a listener is bound at: the host as the system reports it, and the port. */
export interface BoundAddress {
  readonly host: string;
  readonly port: number;
}

/**
 * Where the process's surfaces listen now: each listener's bound address once it is bound, null while it is not, when
 * the surface does not listen, and once it closed.
 */
export interface ProcessListening {
  readonly api: BoundAddress | null;
  readonly admin: BoundAddress | null;
}

/** What {@link ProcessHandle.opened} gives while the module API is open. */
export interface OpenedProcess {
  readonly db: Database;
  readonly optedOut: readonly TableName[];
  /** The schema plan's content-defined tables, which the contents hash takes by their content. */
  readonly contentDefined: readonly ContentDefinedTables[];
}

/** A process {@link startProcess} started. */
export interface ProcessHandle {
  /** The process's state now. */
  status(): ProcessStatus;
  /** Where its surfaces listen now (see {@link ProcessListening}). */
  listening(): ProcessListening;
  /**
   * Resolves once startup completed and the loop runs. Rejects with an `UmbraError` of the reason's code when startup
   * refused or failed, and with the abort reason when a stop ended it (see the module comment); marked handled.
   */
  readonly started: Promise<StartedProcess>;
  /** Resolves with how processing ended (also when startup did not complete); never rejects. */
  readonly ended: Promise<ProcessingEnd>;
  /**
   * Stops the process: enters `stopping`, aborts the loop's signal and awaits the loop, then closes the module API and
   * the database. During startup the node client and the block source are closed first, so every wait of startup for
   * the chain ends at once. Once the loop runs, the node client is closed first (when a block transaction is open, once
   * it has committed or rolled back), so every node call the loop awaits outside a transaction ends at the stop.
   *
   * Resolves once all of it is done; calling it again returns the same promise. After a refusal of the configuration
   * ended the process, it returns {@link closed}, and the state stays `refused`.
   */
  stop(): Promise<void>;
  /**
   * Resolves once {@link stop} completed, or once a refusal of the configuration itself ended the process (see the
   * module comment).
   */
  readonly closed: Promise<void>;
  /**
   * Writes a backup of the process's database at its committed height to the file `out` (a path relative to
   * {@link EngineOptions.cwd}; `../backup/`), while processing runs or after it ended: on PostgreSQL in one read's
   * snapshot beside the commits, on PGlite as one job of the database's queue, so commits wait for it. Resolves with the
   * backup once its file is complete; rejects with startup's refusal, with `handle-closed` once the process is
   * stopping, and with the backup's refusals (`backup-tools-missing`, `no-committed-height`), writing no file. `seams` are the
   * negative controls' only (`BackupSeams`: a dump outside the manifest's snapshot), not for programs.
   */
  backup(out: string, seams?: BackupSeams): Promise<BackupWritten>;
  /**
   * Pauses the finalized loop between heights. At its next point between two heights (no transaction open, every read
   * of the previous height ended; at once while it waits for the head), it stops and starts nothing (no head read, no
   * point, no height) until {@link resume}. A wait for the head already running goes on. Reads go on meanwhile: the module API, the admin endpoints, a
   * {@link backup}.
   *
   * Resolves once the loop is paused, once processing has ended (nothing processes then), or once `resume()` came
   * first. Asked again before `resume()`, it is the same pause. A stop while paused ends the process.
   */
  pause(): Promise<void>;
  /**
   * Lets the loop go on after {@link pause}, from the next height; a backup on SIGUSR2 being written keeps it paused
   * until written. Without a pause, nothing.
   */
  resume(): void;
  /**
   * The module API's handlers a host mounts in its own server, from the start on (see **The handlers** in the module
   * comment): `http` for its requests, `upgrade` for its subscriptions.
   */
  readonly api: {
    readonly http: NodeHttpHandler;
    readonly upgrade: NodeUpgradeHandler;
    /** The same module API for a fetch-style `Request` (the browser demo's; internal). Never rejects. */
    readonly fetch: FetchHandler;
    /** The module API's subscriptions on a host's channel (the browser demo's; internal). Never throws. */
    readonly connect: (channel: ApiChannel) => void;
  };
  /** Admin's handlers a host mounts, from the start on (`../admin/mounted.ts`); `fetch` the demo's. */
  readonly admin: { readonly http: NodeHttpHandler; readonly fetch: FetchHandler };
  /**
   * The database the module API reads and the schema plan's tables declared `deterministic: false`, while the module
   * API is open (see {@link ProcessHandle.api}); null before and after. The browser demo's contents hash, reads and
   * backup read through it (internal).
   */
  opened(): OpenedProcess | null;
}

/** What {@link statusOf} computes the state from. */
export interface StatusFacts {
  readonly phase: "starting" | "refused" | "running" | "stopped" | "halted" | "stopping";
  /** S, once the configuration is validated. */
  readonly start: bigint | null;
  readonly cursor: bigint | null;
  readonly head: bigint | null;
  readonly followingThreshold: number;
  readonly readinessLag: number | null;
  readonly conditions: readonly ProcessCondition[];
  readonly ended: ProcessingEnd | null;
  readonly reason: ProcessReason | null;
}

/** The process's state from `facts` (see the module comment): pure. */
export function statusOf(facts: StatusFacts): ProcessStatus {
  const { phase, start, cursor, head, readinessLag } = facts;
  const behind = head === null || start === null ? null : head - (cursor ?? start - 1n);
  const lag = behind === null || behind > 0n ? behind : 0n;
  const following = lag !== null && lag <= BigInt(facts.followingThreshold);
  const state: ProcessState = phase === "running" ? (following ? "following" : "syncing") : phase;
  const ready = readinessOf({ state, lag, readinessLag });
  const conditions = Object.freeze([...facts.conditions]);
  return Object.freeze({ state, ready, conditions, cursor, head, lag, ended: facts.ended, reason: facts.reason });
}

/**
 * The upgrade boundary for a startup's history check: the lowest start of a scheduled revision (one above the cursor
 * whose version this build does not carry). It lists every entry whose scheduled revision starts there, in the
 * configuration's order, with the version the build carries for it. Null when no revision is scheduled.
 *
 * The history check's version rule has made sure that the revision covering cursor + 1 is the build's, so the
 * boundary is above it.
 */
export function upgradeBoundary(
  check: HistoryCheck,
  declarations: DeclarationSet<ModuleDeclaration>,
): UpgradeBoundary | null {
  const scheduled = check.entries.filter((entry) => entry.scheduled);
  if (scheduled.length === 0) return null;
  const height = Math.min(...scheduled.map((entry) => entry.start));
  const builds = new Map([...declarations.core, ...declarations.user].map((declaration) => [declaration.id, declaration.version]));
  const entries = scheduled
    .filter((entry) => entry.start === height)
    .map((entry) =>
      Object.freeze({
        id: entry.id,
        start: entry.start,
        needed: entry.version,
        build: entry.id === CORE_ENTRY_ID ? buildCoreVersion() : (builds.get(entry.id) as string),
      }),
    );
  return Object.freeze({ height: BigInt(height), entries: Object.freeze(entries) });
}

/** A revision of the process contexts: frozen. */
function revisionOf(entry: CheckedEntry, stop: bigint | null, settings: PlainObject): Revision {
  return Object.freeze({ start: BigInt(entry.start), stop, version: versionText(entry.version), settings: Object.freeze(settings) });
}

/**
 * Each part's revisions for its process context, in start order, since a callback's settings are its revision's at
 * the height:
 * - a module's come from the history check's entries, with their effective stops (`graphEntries`) and their settings:
 *   the parsed settings of the build's version with defaults applied, or an earlier `versionEntry`'s `config` as
 *   recorded, or none for a scheduled one;
 * - every backbone part's are the `core` entry's, since the backbone runs with the core: each revision's data fields,
 *   plus every operational and secret field of `process`, the process's `core` revision. Data fields apply from each
 *   revision's start; the others hold for the process's whole run.
 */
export function processRevisions(check: HistoryCheck, process: CheckedEntry): (id: string) => readonly Revision[] {
  const byId = new Map<string, Revision[]>();
  runEntries(check.entries).forEach((entry, index) => {
    // `graphEntries` keeps the module revisions in the configuration's order.
    const { stop } = check.graphEntries[index] as { readonly stop: bigint | null };
    byId.set(entry.id, [...(byId.get(entry.id) ?? []), revisionOf(entry, stop, entry.settings ?? {})]);
  });
  const kinds = process.kinds as Readonly<Record<string, string>>;
  const own = Object.fromEntries(Object.entries(process.settings as PlainObject).filter(([field]) => kinds[field] !== "data"));
  const cores = check.entries.filter((entry) => entry.id === CORE_ENTRY_ID).sort((a, b) => a.start - b.start);
  const core = Object.freeze(
    cores.map((entry, index) => {
      const next = cores[index + 1];
      const data = (entry.buildVersion ? entry.data : entry.settings) ?? {};
      return revisionOf(entry, next === undefined ? null : BigInt(next.start - 1), { ...own, ...data });
    }),
  );
  const ordered = new Map(
    [...byId].map(([id, list]) => [id, Object.freeze(list.sort((a, b) => (a.start < b.start ? -1 : 1)))]),
  );
  return (id) => (isBackbonePart({ id }) ? core : (ordered.get(id) ?? Object.freeze([])));
}

/** What listens to a process's signals: `process` itself, or a test's emitter. */
export interface SignalTarget {
  once(event: "SIGTERM", listener: () => void): unknown;
  removeListener(event: "SIGTERM", listener: () => void): unknown;
}

/**
 * For a Node.js process: a signal that aborts on the first SIGTERM `target` receives (a program's own `process`, or a
 * test's emitter), and `dispose`, which stops listening. The engine never reads `process` itself.
 */
export function terminationSignal(target: SignalTarget): { readonly signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const listener = (): void => controller.abort();
  target.once("SIGTERM", listener);
  return Object.freeze({ signal: controller.signal, dispose: () => void target.removeListener("SIGTERM", listener) });
}

/** An error's message, or the value as text. */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * What a stop by the host's signal names in its log lines: `signal`, with the abort reason's text when it has one to
 * read — a string, or an error's message (`umbradb run`'s reason is the name of the signal it received). Never
 * throws: the reason is the host's value.
 */
function signalCause(reason: unknown): string {
  try {
    const text = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : undefined;
    return typeof text === "string" && text !== "" ? `signal: ${text}` : "signal";
  } catch {
    return "signal";
  }
}

/** One step of closing a process: its name, as the log names it, and its work. */
export type CloseStep = readonly [name: string, work: () => unknown];

/**
 * How a process closes: each step runs, in order, whatever an earlier one did; a step that throws or rejects is
 * logged — `close: <name> failed (<code>): <message>` — and the next runs. Never rejects.
 */
export type CloseHelper = (steps: readonly CloseStep[], log: (line: string) => void) => Promise<void>;

/** {@link CloseHelper}, every step isolated (see there). */
export const closeSteps: CloseHelper = async (steps, log) => {
  for (const [name, work] of steps) {
    try {
      await work();
    } catch (error) {
      const code = error instanceof UmbraError ? error.code : "error";
      log(`close: ${name} failed (${code}): ${messageOf(error)}`);
    }
  }
};

/**
 * `part`, with an `on-start-db` that fails with a `CallbackFailure` naming the point and the part (as a failing
 * `on-start-api` does, `registerModuleApis`), its error the cause. The refusal's reason then names them.
 */
function namedStartDb(part: MigrationPart): MigrationPart {
  const setup = part.onStartDb;
  if (setup === undefined) return part;
  return {
    ...part,
    onStartDb: async (w) => {
      try {
        await setup(w);
      } catch (error) {
        throw new CallbackFailure("on-start-db", part.id, error);
      }
    },
  };
}

/**
 * Whether `error`, a failure of the loop, came from a call on the node client after it was closed: `handle-closed` of
 * the node client, as the error itself or as the cause of what failed (a callback's, a height's). While the loop runs,
 * only the process's stop closes the client. The cause chain is followed eight levels deep at most. Exported for its
 * tests.
 */
export function nodeClientClosed(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 8 && cause instanceof Error; depth++) {
    if (cause instanceof UmbraError && cause.code === "handle-closed" && cause.details.handle === "node-client") {
      return true;
    }
    cause = cause.cause;
  }
  return false;
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** A configuration as startup loaded it: a file's evaluated data and its `modules` export, or data given (none). */
interface LoadedInput {
  /** The file, absolute; null for data given. */
  readonly file: string | null;
  readonly data: unknown;
  readonly modules: readonly unknown[];
  /** The file's recorded history (`history`); null for data given. */
  readonly history: RecordedHistory | null;
}

/**
 * The ledger worker the engine starts for `input` (see {@link EngineOptions.ledgerWorker}): the one given, else
 * UmbraDB's entry (at {@link EngineOptions.ledgerWorkerEntry} when given), which for a `{ file }` configuration imports
 * that file in the worker for its `modules` export's ledger tasks. The thread's output goes to `output`, and its cache
 * of stored nodes holds `nodeCacheBytes` at most (the core setting `ledgerNodeCacheBytes`).
 */
export function ledgerWorkerOf(
  input: Pick<EngineOptions, "config" | "cwd" | "ledgerWorker" | "ledgerWorkerEntry"> & {
    readonly userModules?: UserModulesSource | undefined;
  },
  output: WorkerOutput = "inherit",
  nodeCacheBytes: number = NODE_CACHE_BYTES,
): () => LedgerHost {
  if (input.ledgerWorker !== undefined) return input.ledgerWorker;
  const { config, ledgerWorkerEntry: entry, userModules } = input;
  // The module file the main thread imported (`modulesFrom`), else a `{ file }` configuration: both threads import it.
  const from =
    userModules !== undefined && "from" in userModules && userModules.from instanceof URL ? userModules.from : null;
  const modules = from ?? ("file" in config ? configModuleUrl(configPath(config.file, input.cwd)) : null);
  return () =>
    startLedgerWorker({ output, nodeCacheBytes, ...(entry === undefined ? {} : { entry }), ...(modules === null ? {} : { modules }) });
}

/** What startup leaves for the loop. */
interface Startup {
  readonly loop: FinalizedLoop;
  readonly started: StartedProcess;
}

/**
 * How startup ended, decided once when it settled, for `started` and the run alike: it completed; a stop ended it
 * (`started` rejects with the abort reason); or it refused, at the configuration step (class A) or later (class B),
 * `started` rejecting with `rejection`.
 */
type StartupOutcome =
  | { readonly kind: "started"; readonly startup: Startup }
  | { readonly kind: "stopped"; readonly rejection: unknown; readonly end: ProcessingEnd }
  | {
      readonly kind: "refused";
      readonly rejection: UmbraError;
      readonly end: ProcessingEnd;
      readonly configurationStep: boolean;
    };

/** What startup has once the database opened: what its later steps — run again on a retryable failure — need. */
interface Opened {
  readonly declarations: DeclarationSet<ModuleDeclaration>;
  readonly checked: CheckedConfig;
  readonly core: CheckedEntry;
  readonly source: BlockSource;
  readonly db: Database;
}

/** A process (see the module comment). */
class Process implements ProcessHandle {
  readonly started: Promise<StartedProcess>;
  readonly ended: Promise<ProcessingEnd>;
  readonly closed: Promise<void>;
  readonly #input: EngineInput;
  readonly #stop = new AbortController();
  #resolveClosed!: () => void;
  /**
   * Removes the process's listener from the host's signal: called once the process has closed, whichever way it ended,
   * so that a long-lived signal keeps no listener of a closed process (nor the process through it).
   */
  #unfollowSignal: () => void = () => undefined;
  #closing: Promise<void> | undefined;
  #phase: StatusFacts["phase"] = "starting";
  #redactor: Redactor | undefined;
  /**
   * The redaction of what startup shows before the configuration is validated: the data's secrets as far as they are
   * known (the resolver's `knownSecrets`), from the moment the data is (given, or the file imported); the URL patterns
   * only before.
   */
  #known: { readonly secrets: readonly string[]; readonly redactor: Redactor } = { secrets: [], redactor: redactor([]) };
  /** The redaction a refusal of the configuration step was shown with (its log lines, admin), for its rejection. */
  #refusalRedactor: Redactor | undefined;
  /**
   * Whether startup is still at its configuration step (steps 1 and 2, a host's checks included), where a refusal is of
   * class A and ends the process.
   */
  #configurationStep = true;
  /** What `started` rejects with when a stop ends startup: the first stop's abort reason. */
  #abortReason: unknown;
  #core: CheckedEntry | undefined;
  #start: bigint | null = null;
  #cursor: bigint | null = null;
  /** Whether startup has read the cursor from the database: until then a stop's line knows no height committed. */
  #cursorRead = false;
  /** The finalized head reported (see the module comment): the loop's reads, raised by the source's; only rises. */
  #head: bigint | null = null;
  #upgrade: UpgradeBoundary | null = null;
  #conditions: ProcessCondition[] = [];
  #end: ProcessingEnd | null = null;
  #reason: ProcessReason | null = null;
  /** The failure being retried, and the failures since startup completed or a height committed. */
  #retrying: RetryCondition | null = null;
  #attempts = 0;
  /** While the node client retries: the most attempts it reported since it began; null while it does not. */
  #nodeAttempts: number | null = null;
  #db: Database | undefined;
  #source: BlockSource | undefined;
  #api: StartedModuleApi | undefined;
  /** The process's configuration hash, once startup read it (after `on-start-db`). */
  #configHash: string | undefined;
  /** Admin: the heartbeat, the publication, the fact reads, the mounted handler's answers, and a listener once served. */
  readonly #admin: ProcessAdmin;
  /** The process's one node client, shared by `core-chain`'s `node-client` item and the block source. */
  #nodeClient: NodeClient | null = null;
  /** The node client's close, once begun (`#closeNode`). */
  #nodeClosed: Promise<void> | undefined;
  /** The process's ledger worker, once its graph needs one; kept across a retried startup. */
  #ledger: LedgerHost | undefined;
  /** The network plan, once startup made it (see {@link EngineNetwork}). */
  #plan: NetworkPlan | undefined;
  /** Whether the module API's listener was closed: its address is then no more. */
  #apiClosed = false;
  /** The loop startup made (for its slow height). */
  #loop: FinalizedLoop | undefined;
  /** The schema plan's tables declared `deterministic: false`, for the contents hash ({@link opened}). */
  #optedOut: readonly TableName[] = [];
  /** The schema plan's content-defined tables, for the contents hash ({@link opened}). */
  #contentDefined: readonly ContentDefinedTables[] = [];
  /**
   * The holds that pause the loop between heights: {@link pause}'s and SIGUSR2's. A change of the pause that `/status`
   * shows is published at once.
   */
  readonly #pauses = new LoopPauses({ onChange: () => this.#admin.publish() });
  /** {@link pause}'s hold, until {@link resume}. */
  #pauseHold: PauseHold | undefined;
  /** The backup on SIGUSR2 pending or being written, until it ended (never rejects). */
  #signalBackup: Promise<void> | undefined;
  /** Stops listening for SIGUSR2, once the process listens. */
  #unlisten: (() => void) | undefined;

  /**
   * The module API's handlers (see **The handlers** in the module comment): the module API's own while it is open,
   * else the lifecycle's 503 with the state, the reason and the core's headers.
   */
  readonly api = Object.freeze({
    http: (request: Parameters<NodeHttpHandler>[0], response: Parameters<NodeHttpHandler>[1]): void => {
      const api = this.#openApi();
      if (api === undefined) answerNotServing(response, this.status(), this.#configHash);
      else api.node().http(request, response);
    },
    upgrade: (request: Parameters<NodeUpgradeHandler>[0], socket: Parameters<NodeUpgradeHandler>[1], head: Buffer): void => {
      const api = this.#openApi();
      if (api === undefined) refuseNotServing(socket, this.status(), this.#configHash);
      else api.node().upgrade(request, socket, head);
    },
    fetch: (request: Request): Promise<Response> => {
      const api = this.#openApi();
      return api === undefined ? Promise.resolve(notServingResponse(this.status(), this.#configHash)) : api.fetch(request);
    },
    connect: (channel: ApiChannel): void => {
      const api = this.#openApi();
      if (api === undefined) refuseChannelNotServing(channel, this.status());
      else api.connect(channel);
    },
  });

  /** Admin's handlers (see **The handlers** in the module comment). */
  readonly admin = Object.freeze({
    http: mountedAdminHandler((method, url) => this.#admin.answer(method, url)),
    fetch: mountedAdminFetch((method, url) => this.#admin.answer(method, url)),
  });

  constructor(input: EngineInput) {
    this.#input = input;
    const { adminListener } = input;
    this.#admin = new ProcessAdmin({
      status: () => this.status(),
      log: (line) => this.#log(line),
      node: () => this.#nodeFacts(),
      network: () => this.#networkShown(),
      ...(adminListener === undefined ? {} : { start: adminListener }),
      output: this.#workerOutput(),
      ...(input.adminSeams === undefined ? {} : { seams: input.adminSeams }),
    });
    this.closed = new Promise((resolve) => {
      this.#resolveClosed = () => {
        this.#unfollowSignal();
        resolve();
      };
    });
    const startup = this.#startup();
    // Decided once, before anything else sees startup end: `/status` shows the reason as `started` rejects.
    const outcome = startup.then(
      (completed): StartupOutcome => ({ kind: "started", startup: completed }),
      (error: unknown): StartupOutcome => this.#startupEnded(error),
    );
    this.started = outcome.then((settled) => {
      if (settled.kind === "started") return settled.startup.started;
      throw settled.rejection;
    });
    // `ended` tells a refusal too: a caller that awaits only `ended` leaves no rejection unhandled.
    this.started.catch(() => undefined);
    this.ended = this.#run(outcome);
    this.#admin.follow(startup, this.ended);
    // The host's signal is read through AbortSignal's own members, never the object's: nothing of it throws here.
    if (input.signal !== undefined) {
      this.#unfollowSignal = followSignal(input.signal, (reason) => void this.#stopWith(reason, signalCause(reason)));
    }
  }

  status(): ProcessStatus {
    const settings = this.#core?.settings;
    return statusOf({
      phase: this.#phase,
      start: this.#start,
      cursor: this.#cursor,
      head: this.#reportedHead(),
      followingThreshold: (settings?.followingThreshold as number | undefined) ?? 0,
      readinessLag: (settings?.readinessLag as number | undefined) ?? null,
      conditions: [
        ...this.#conditions,
        ...(this.#source?.conditions?.() ?? []),
        ...this.#slowBlock(),
        ...this.#paused(),
        ...(this.#retrying === null ? [] : [this.#retrying]),
        ...(this.#nodeAttempts === null || this.#retrying?.code === "node-retrying"
          ? []
          : [this.#nodeRetrying(this.#nodeAttempts)]),
      ],
      ended: this.#end,
      reason: this.#reason,
    });
  }

  /**
   * The finalized head reported (see the module comment): the head the loop last read, raised to the latest head the
   * block source holds now, which is read without a call to the chain; null before the loop read one.
   */
  #reportedHead(): bigint | null {
    if (this.#head === null) return null;
    const latest = this.#source?.latestHead()?.height ?? null;
    if (latest !== null && latest > this.#head) this.#head = latest;
    return this.#head;
  }

  listening(): ProcessListening {
    const bound = (address: { readonly host: string; readonly port: number } | null | undefined): BoundAddress | null =>
      address === null || address === undefined ? null : Object.freeze({ host: address.host, port: address.port });
    return Object.freeze({
      api: this.#apiClosed ? null : bound(this.#api?.server),
      admin: bound(this.#admin.listening()),
    });
  }

  opened(): OpenedProcess | null {
    const db = this.#db;
    if (this.#openApi() === undefined || db === undefined) return null;
    return Object.freeze({ db, optedOut: this.#optedOut, contentDefined: this.#contentDefined });
  }

  /**
   * The module API while it serves: from `on-start-api` and its listener on (step 9) until a stop's drain has ended and
   * it closes; none before or after, and never after a refusal.
   */
  #openApi(): StartedModuleApi | undefined {
    return this.#apiClosed ? undefined : this.#api;
  }

  /**
   * Closes the module API's listener, if any, and the subscriptions of its mounted handlers; its address is then no
   * more ({@link listening}), and the mounted handlers answer the lifecycle's 503.
   */
  async #closeApi(): Promise<void> {
    if (this.#api === undefined) return;
    this.#apiClosed = true;
    await this.#api.close();
  }

  stop(): Promise<void> {
    const reason = new DOMException("the process was stopped (stop()) before its startup completed", "AbortError");
    return this.#stopWith(reason, "stop()");
  }

  /**
   * {@link stop}, by `stop()` or the signal: the first stop's `reason` is what a startup it ends rejects with, and its
   * `cause` what its log lines name (see the module comment).
   */
  #stopWith(reason: unknown, cause: string): Promise<void> {
    if (this.#closing === undefined) this.#abortReason = reason;
    this.#closing ??= this.#close(cause);
    return this.#closing;
  }

  /**
   * How startup ended with `error` (see {@link StartupOutcome}): by a stop, `started` rejecting with the abort reason;
   * else a refusal, its reason recorded (`refused`) and `started` rejecting with the reason's code. How processing
   * ended is recorded at once too, so that the next publication of `/status` shows the reason with its failure's
   * details.
   */
  #startupEnded(error: unknown): StartupOutcome {
    if (this.#stop.signal.aborted) {
      return { kind: "stopped", rejection: this.#abortReason, end: this.#ended({ kind: "signal" }) };
    }
    // A refusal of the configuration step is given redacted as its log lines were: its own text may quote the host's.
    const shown = this.#refusalRedactor === undefined ? error : shownRefusal(error, this.#refusalRedactor.text);
    const reason = this.#fail("refused", shown);
    const rejection = startupRejection(shown, reason);
    const end = this.#ended({ kind: "refused", error: rejection });
    return { kind: "refused", rejection, end, configurationStep: this.#configurationStep };
  }

  async backup(out: string, seams: BackupSeams = {}): Promise<BackupWritten> {
    await this.started;
    if (this.#closing !== undefined || this.#db === undefined) throw handleClosed("database");
    return writeBackup(this.#backupInput(resolve(this.#input.cwd, out)), seams);
  }

  pause(): Promise<void> {
    this.#pauseHold ??= this.#pauses.hold("pause");
    return this.#pausedOrEnded(this.#pauseHold);
  }

  resume(): void {
    const hold = this.#pauseHold;
    this.#pauseHold = undefined;
    hold?.release();
  }

  /** Resolves once the loop is paused for `hold`, or once processing has ended. */
  #pausedOrEnded(hold: PauseHold): Promise<void> {
    return Promise.race([hold.reached, this.ended.then(() => undefined)]);
  }

  /**
   * Listens for SIGUSR2 when the `core` revision sets `backupOnSignal` (see the module comment), until the process has
   * closed.
   */
  #listenForBackups(core: CheckedEntry): void {
    const out = (core.settings as PlainObject).backupOnSignal;
    if (typeof out !== "string") return;
    const signals = this.#input.backupSignals;
    if (signals === undefined) {
      this.#log("backupOnSignal is set, but this process receives no signals: SIGUSR2 writes no backup here");
      return;
    }
    const listener = (): void => this.#onBackupSignal(out);
    signals.on("SIGUSR2", listener);
    this.#unlisten = () => void signals.removeListener("SIGUSR2", listener);
    this.#log(`SIGUSR2 writes a backup to ${out} at the loop's next pause (backupOnSignal)`);
  }

  /** A SIGUSR2 (see the module comment): a backup to `out` at the loop's next pause, unless one is pending. */
  #onBackupSignal(out: string): void {
    if (this.#closing !== undefined) {
      this.#log("SIGUSR2: no backup on signal, the process is stopping");
      return;
    }
    if (this.#signalBackup !== undefined) {
      this.#log(`SIGUSR2: a backup on signal to ${out} is already being written; this signal adds none`);
      return;
    }
    this.#log(`SIGUSR2: a backup to ${out} at the loop's next pause`);
    this.#signalBackup = this.#backupOnSignal(out).finally(() => {
      this.#signalBackup = undefined;
    });
  }

  /**
   * The backup on signal: a hold on the loop; once it is paused (or processing ended), the backup of the cursor's
   * height to `out` (relative to the process's `cwd`) by the same rules as the backup at stop; then the hold
   * released. Logged; never rejects.
   */
  async #backupOnSignal(out: string): Promise<void> {
    const hold = this.#pauses.hold("signal");
    try {
      await this.#pausedOrEnded(hold);
      if (this.#closing !== undefined) {
        this.#log("backup on signal not written: the process is stopping");
        return;
      }
      try {
        await this.started;
      } catch {
        this.#log("backup on signal not written: startup refused, so no database is open");
        return;
      }
      const height = this.#cursor;
      const how = this.#end === null ? "paused" : "ended";
      this.#log(
        `backup on signal: processing ${how} ${height === null ? "before any height committed" : `at height ${height}`}`,
      );
      const input = this.#backupInput(resolve(this.#input.cwd, out));
      const { written, manifest } =
        height === null ? { written: true, ...(await writeBackup(input)) } : await backupAtStop(input, height);
      this.#log(
        written
          ? `backup on signal written to ${out}: height ${manifest.height}`
          : `backup on signal: ${out} holds a backup of height ${height} already, so none was written`,
      );
    } catch (error) {
      const code = error instanceof UmbraError ? error.code : "error";
      this.#log(`backup on signal failed (${code}): ${messageOf(error)}; no backup was written`);
    } finally {
      hold.release();
    }
  }

  /**
   * What a backup of the process's database is given: its backend and the file.
   */
  #backupInput(out: string): BackupInput {
    const settings = (this.#core as CheckedEntry).settings as PlainObject;
    const target = databaseTarget(settings.database as unknown as DatabaseParts);
    return {
      db: this.#db as Database,
      target: target.backend === "postgres" ? { backend: "postgres", connection: target.connection } : { backend: "pglite" },
      out,
    };
  }

  /**
   * The backup at stop: after the core's `on-stop-height`, to the `core` revision's `backupAtStop` when set (relative
   * to the process's `cwd`) and the port given, unless the file there is a backup of `height` already. Logged, a failure too, which
   * leaves the process `stopped`.
   */
  async #backupAtStop(height: bigint): Promise<void> {
    const out = ((this.#core as CheckedEntry).settings as PlainObject).backupAtStop;
    if (typeof out !== "string" || this.#db === undefined) return;
    if (this.#input.backupAtStop !== true) {
      this.#log(`backupAtStop is set, but this process writes no backup at its stop: no backup was written to ${out}`);
      return;
    }
    try {
      const { written } = await backupAtStop(this.#backupInput(resolve(this.#input.cwd, out)), height);
      this.#log(
        written
          ? `backup at stop written to ${out}: height ${height}`
          : `backup at stop: ${out} holds a backup of height ${height} already, so none was written`,
      );
    } catch (error) {
      const code = error instanceof UmbraError ? error.code : "error";
      this.#log(`backup at stop failed (${code}): ${messageOf(error)}; no backup was written`);
    }
  }

  /**
   * Runs `steps` through the close helper (each isolated, its failure logged), with the fault tests' point before each.
   * Never rejects.
   */
  #closeAll(steps: readonly CloseStep[]): Promise<void> {
    const fault = this.#input.closeFault;
    const faulted: readonly CloseStep[] =
      fault === undefined
        ? steps
        : steps.map(([name, work]) => [name, async () => {
            await fault(name);
            return work();
          }]);
    return (this.#input.closeHelper ?? closeSteps)(faulted, (line) => this.#log(line));
  }

  /**
   * {@link stop}'s work, the stop asked for by `cause`. Every step runs, whatever an earlier one did, and `closed`
   * resolves.
   *
   * Its two log lines (see the module comment): when it begins, what it lets finish; once processing has ended by it,
   * the last height the process saw committed.
   */
  async #close(cause: string): Promise<void> {
    const starting = this.#phase === "starting";
    this.#log(`stopping (${cause}): ${this.#inProgress()}`);
    this.#phase = "stopping";
    this.#admin.publish();
    this.#stop.abort();
    // The waits for the chain end now, not once startup or the loop has ended.
    const waits = starting ? this.#endStartupWaits() : this.#endLoopWaits();
    await this.ended;
    if (this.#end?.kind === "signal") {
      this.#log(`${starting ? "startup" : "processing"} stopped (${cause}): ${this.#resumesAt()}`);
    }
    try {
      await this.#closeAll([
        ["module API", () => this.#closeApi()],
        ["the stop's waits", () => waits],
        ["node client", () => this.#closeNode()],
        ["ledger worker", () => this.#ledger?.close()],
        // A backup on SIGUSR2 being written ends before the database closes.
        ["backup on signal", () => this.#signalBackup],
        ["database", () => this.#db?.close()],
        // Once no read of this process can ask for a state.
        ["contract-state readers", closeContractStateReaders],
        ["block source", () => this.#source?.close?.()],
        ["admin", () => this.#admin.close()],
        ["SIGUSR2 listener", () => this.#unlisten?.()],
      ]);
    } finally {
      this.#resolveClosed();
    }
  }

  /**
   * What a stop finds when it begins, for its first line: startup, the height in progress — the loop's open height,
   * which commits or stores nothing —, none, or that processing had already ended (its state).
   */
  #inProgress(): string {
    if (this.#phase === "starting") return "during startup, which ends before its next step";
    if (this.#phase !== "running") return `processing had already ended (${this.#phase})`;
    const height = this.#loop?.heightInProgress() ?? null;
    return height === null
      ? "no height in progress, and no new height starts"
      : `height ${height} is in progress; it commits or stores nothing, and no new height starts`;
  }

  /**
   * What the process saw committed, once processing has ended by a stop, for its second line: the last height it saw
   * committed (its cursor in memory), none, or that startup had not read the cursor. A restart resumes after the cursor
   * the database stored, which this does not read: a `COMMIT` whose answer was lost may have stored one height more
   * than the process saw.
   */
  #resumesAt(): string {
    const restart = "a restart resumes after the stored cursor";
    if (!this.#cursorRead) return `this process had not read the cursor; ${restart}, if any`;
    if (this.#cursor === null) return `this process saw no height committed; ${restart}, if any`;
    return `the last height this process saw committed is ${this.#cursor}; ${restart}`;
  }

  /**
   * A stop during startup: ends every wait of startup for the chain at once, rather than once startup has ended, which
   * it does not while a node call retries an unreachable node without limit.
   *
   * The node client is closed, so each call startup awaits on it (`checkChain`'s blocks, the node source's
   * subscriptions and head read, a module's call in `on-start-db`) ends with `handle-closed`, and no connection is
   * attempted after the stop. The block source is closed, which ends a wait for its head. A step cut short fails, its transaction rolled
   * back, and startup ends with the stop. Both are closed again with the rest; closing is idempotent. Never rejects.
   */
  async #endStartupWaits(): Promise<void> {
    await Promise.allSettled([this.#closeNode(), this.#source?.close?.()]);
  }

  /**
   * A stop once startup has completed: ends every node call the loop awaits outside a block transaction (the next
   * height's block through the node source's prefetch, the state root that `core-ledger-state`'s `on-compute` awaits,
   * a module's node call), rather than once the loop has ended, which it does not while such a call retries an
   * unreachable node without limit.
   *
   * The node client is closed now when the loop has no block transaction open (`FinalizedLoop.blockTransaction`), else
   * as soon as that one has committed or rolled back. Each call on it ends with `handle-closed`, its retries and the
   * client's reconnection included, and no connection is attempted after. The loop's failure that follows ends
   * processing with the signal ({@link nodeClientClosed}). Never rejects.
   */
  async #endLoopWaits(): Promise<void> {
    const open = this.#loop?.blockTransaction() ?? null;
    if (open !== null) await open;
    await this.#closeNode().catch(() => undefined);
  }

  /**
   * Closes the process's node client (every call and subscription ends with `handle-closed`), once: a stop closes it
   * early, and the closes after it await the same.
   */
  async #closeNode(): Promise<void> {
    if (this.#nodeClient === null) return;
    this.#nodeClosed ??= this.#nodeClient.close();
    await this.#nodeClosed;
  }

  /**
   * What `/status` shows of the node besides `status()`: the node client's connection state and call counts, and the
   * best head announced last and the queue's depth as the block source reports them (`nodeView`); null without them.
   */
  #nodeFacts(): NodeFacts {
    const view = this.#source?.nodeView?.();
    return Object.freeze({
      bestHead: view?.bestHead ?? null,
      connection: this.#nodeClient?.connection ?? null,
      queueDepth: view?.queueDepth ?? null,
      calls: this.#nodeClient?.calls ?? null,
      lastRootMatch: view?.lastRootMatch ?? null,
      batches:
        this.#nodeClient === null || this.#nodeClient === undefined
          ? null
          : Object.freeze({ frames: this.#nodeClient.frames, refused: this.#nodeClient.batchesRefused }),
    });
  }

  /**
   * What `/config` shows of the network ({@link NetworkShown}): each surface's mode in the plan, and for a host's
   * request the process revision's addresses as bound — a listener's the plan's host with the port it bound, absent
   * until it binds and once it closed. The command's plan shows
   * the revision's addresses as written. Null before the plan.
   */
  #networkShown(): NetworkShown | null {
    const plan = this.#plan;
    if (plan === undefined) return null;
    const modes = { api: plan.api.mode, admin: plan.admin.mode };
    if (plan.configured) return { modes, addresses: null };
    const listening = this.listening();
    const listen: Record<string, string> = {};
    const bound = (surface: ServicePlan, at: BoundAddress | null): string | null =>
      surface.mode === "listening" && at !== null ? addressText(surface.address.host, at.port) : null;
    const api = bound(plan.api, listening.api);
    const admin = bound(plan.admin, listening.admin);
    if (api !== null) listen.api = api;
    if (admin !== null) listen.admin = admin;
    return { modes, addresses: { listen } };
  }

  /**
   * A log line, through the configuration's redaction once it is validated, else through the secrets known before
   * (`#known`); nowhere without the `log` port.
   */
  #log(text: string): void {
    const { log } = this.#input;
    if (log !== undefined) log((this.#redactor ?? this.#known.redactor).text(text));
  }

  /**
   * A line its maker redacted already, with every secret `#known` holds and more (a configuration refusal's lines): as
   * it is, so that what the maker kept in UmbraDB's own words — the codes — stays so; nowhere without the `log` port.
   */
  #logRedacted(line: string): void {
    this.#input.log?.(line);
  }

  /** The configuration's data `data` is known, its user modules `userModules` (null: not yet): see `#known`. */
  #know(data: unknown, userModules: readonly unknown[] | null): void {
    const secrets = knownSecrets(data, userModules);
    this.#known = { secrets, redactor: redactor(secrets) };
  }

  /** Where the worker threads' output goes: inherited (`umbradb run`), or into the log, redacted. */
  #workerOutput(): WorkerOutput {
    return this.#input.workerOutput === "inherit" ? "inherit" : (line) => this.#log(line);
  }

  /** Throws the stop's reason when the process is stopping: startup's steps end there. */
  #step(): void {
    this.#stop.signal.throwIfAborted();
  }

  /** The condition `waiting-for-node` while startup waits for the node (`wait`), removed when the wait ends (null). */
  #waiting(wait: NodeWait | null): void {
    this.#conditions = this.#conditions.filter((condition) => condition.code !== "waiting-for-node");
    if (wait !== null) this.#conditions.push(Object.freeze({ code: "waiting-for-node", ...wait }));
  }

  /**
   * Startup's load (step 1): a `{ file }` imported with its `modules` export (`loadConfig`: a file URL converted, a
   * path resolved against `cwd`), or the data given. Rejects with the loader's refusal, which names the file.
   */
  async #load(): Promise<LoadedInput> {
    const { config, cwd, userModules } = this.#input;
    let loaded: LoadedInput;
    if ("file" in config) {
      // The file's secrets are known once it is evaluated, before its default export and its `modules` export are
      // checked, whose refusals name the file: of its data as plain data, or of what is plain in it.
      const know = (exports: Readonly<Record<string, unknown>>): void => {
        const exported = Object.hasOwn(exports, "modules") ? exports.modules : [];
        this.#know(exports.default, Array.isArray(exported) ? exported : null);
      };
      const imported = await importConfig({ file: config.file, cwd, evaluated: know });
      loaded = { file: imported.file, data: imported.data, modules: configModules(imported), history: imported.history };
    } else {
      loaded = { file: null, data: config.data, modules: [], history: null };
    }
    // A module file's list (`modulesFrom`), imported as the ledger worker imports it.
    if (userModules !== undefined && "from" in userModules && userModules.from instanceof URL) {
      const modules = await loadModuleList(userModules.from);
      this.#know(loaded.data, modules);
      return { ...loaded, modules };
    }
    return loaded;
  }

  /**
   * Refuses user modules given as objects that declare ledger tasks: the ledger worker imports a configuration file or a
   * module file for its user modules' tasks, never objects (`ledger-tasks-need-modules-from`, class A).
   */
  #refuseObjectTasks(resolved: Resolved): void {
    const given = this.#input.userModules;
    if (given === undefined || !("modules" in given)) return;
    const tasked = resolved.declarations.user
      .filter((declaration) => hasLedgerTasks(declaration))
      .map((declaration) => declaration.id);
    if (tasked.length === 0) return;
    throw new UmbraError(
      "ledger-tasks-need-modules-from",
      `the user module${tasked.length === 1 ? "" : "s"} ${tasked.join(", ")} declare${tasked.length === 1 ? "s" : ""} ` +
        "ledger tasks, which run in the ledger worker: give such a module through modulesFrom, a module file both " +
        "threads import, not as an object",
      { modules: Object.freeze(tasked) },
    );
  }

  /**
   * Startup's resolution of the build and the configuration (`./resolve.ts`): the user modules the build names (the
   * configuration's `modules` export, or the list given), or a test's build in their place. Throws the resolver's
   * refusal unchanged.
   */
  #resolve(loaded: LoadedInput): Resolved {
    const input = this.#input;
    const given = input.userModules;
    const userModules = given === undefined ? [] : "modules" in given ? given.modules : loaded.modules;
    return resolveBuild({
      data: loaded.data,
      file: loaded.file,
      userModules,
      history: loaded.history,
      ...(input.declarations === undefined ? {} : { declarations: input.declarations }),
      ...(input.processCore === undefined ? {} : { processCore: input.processCore }),
    });
  }

  /** Startup (see the module comment); on a refusal or a stop, closes what it opened and rejects. */
  async #startup(): Promise<Startup> {
    // Begins on the next microtask, so that a signal aborted before `startProcess` returned stops it before anything.
    await Promise.resolve();
    const input = this.#input;
    try {
      this.#step();
      // A refusal of a host's options comes before anything is read.
      const refusal = input.library?.refusal ?? null;
      if (refusal !== null) throw refusal;
      // Data given is known before anything can fail with text of the host's: a module file's own error, a user module's
      // value. Its user modules, objects, are known with it; a module file's, once it is imported.
      if ("data" in input.config) {
        const given = input.userModules;
        this.#know(input.config.data, given === undefined ? [] : "modules" in given ? given.modules : given.from === "config" ? [] : null);
      }
      const loaded = await this.#load();
      this.#step();
      const resolved = this.#resolve(loaded);
      // `/status` and `/config` show the validated configuration from now on, a refusal of this step's included.
      this.#admin.validated(resolved.checked, resolved.core);
      if (resolved.lowered !== null) {
        const { from, to, module, network } = resolved.lowered;
        this.#log(
          `the database starts at ${to}, not ${from}: ${module} starts a new database on ${network} no later than ${to} ` +
            "(its latestStarts), so the entries starting with the database start there",
        );
      }
      const skipping = skippedText(resolved.skipped);
      if (skipping !== null) this.#log(skipping);
      this.#refuseObjectTasks(resolved);
      // The network plan: a request at odds with the written addresses refuses here, before anything opens.
      const planned = planNetwork(resolved, input.network, input.networkRules);
      if (planned.refusal !== null) throw planned.refusal;
      const plan = planned.plan;
      this.#plan = plan;
      // A host's own checks of what resolved: still the configuration step, so the process ends as above.
      input.library?.resolved?.(resolved);
      // The configuration step ends here: a later refusal keeps the process up (class B).
      this.#configurationStep = false;
      // A module's ledger tasks run through points of its own (`src/ledger/tasks.ts`).
      const declarations = withLedgerTaskPoints(resolved.declarations);
      const { checked, core } = resolved;
      this.#redactor = configRedactor(checked);
      this.#start = BigInt(checked.start);
      this.#core = core;
      this.#listenForBackups(core);
      // Admin listens where the plan puts it, through the admin port, once the configuration and the plan are
      // validated; without the port it is the mounted handler's only.
      const adminAddress = input.adminListener !== undefined && plan.admin.mode === "listening" ? plan.admin.address.text : null;
      await this.#admin.serve(checked, core, adminAddress);
      this.#step();
      // A host's in-memory chain needs no node: no client is made, so `node` is never contacted.
      const nodeOptions = input.inMemorySource === undefined ? nodeOptionsOf(core.settings as PlainObject) : null;
      const makeClient = input.nodeClient ?? ((options: NodeClientOptions) => new NodeClient(options));
      this.#nodeClient =
        nodeOptions === null
          ? null
          : makeClient({
              ...nodeOptions,
              onRetry: (retry) => this.#nodeRetry(retry),
              onRetryingChange: (retrying) => {
                if (!retrying) this.#nodeAttempts = null;
              },
              // `/status` shows a change of the connection at once: the heartbeat may be a second away.
              onConnectionChange: () => this.#admin.publish(),
              // Once per client: its calls then go one per frame on that connection (`node.batches.refused`).
              onBatchRefused: () =>
                this.#log(
                  "node refused a JSON-RPC batch (or answered none of one): its calls go one per frame on this " +
                    "connection; nodeBatchBlocks: 1 sends no batches",
                ),
            });
      const shared: SourceShared = {
        nodeClient: this.#nodeClient,
        start: BigInt(checked.start),
        log: (line) => this.#log(line),
      };
      const given = input.inMemorySource ?? input.source ?? nodeSourceOf;
      const source: BlockSource = typeof given === "function" ? given(core, shared) : given;
      this.#source = source;
      // `/status` shows the client's `connecting` and the source's queue from now on.
      this.#admin.publish();
      // A read's height is the cursor's: the cursor table's.
      const db = await openConfiguredDatabase(core, {
        committedHeight: openedCursorHeight(),
        // A relative PGlite path is the process's working directory's, never the host's own.
        cwd: input.cwd,
        log: (line) => this.#log(line),
      });
      // The log shows the database's parts, except the password.
      this.#log(`database: ${databaseText((core.settings as PlainObject).database as unknown as DatabaseParts)}`);
      this.#db = db;
      for (;;) {
        this.#step();
        try {
          const startup = await this.#open({ declarations, checked, core, source, db });
          this.#recovered();
          return startup;
        } catch (error) {
          const code = retryOf(error);
          if (code === null || !(await this.#retry("startup", code, error, null))) throw error;
        }
      }
    } catch (error) {
      if (!this.#stop.signal.aborted) {
        if (this.#configurationStep) {
          // A refusal of the configuration step: every finding logged, its secrets redacted as the validation read
          // them (the resolver's), and the URL patterns only before; `#run` then ends the process.
          const early = redactor([...this.#known.secrets, ...refusalSecrets(error)]);
          this.#refusalRedactor = early;
          for (const line of configurationRefusalLines(error, early.text)) this.#logRedacted(line);
          // The mounted handler's `/status` shows the reason redacted alike.
          this.#admin.refusedWith(early);
        } else {
          this.#log(`startup refused: ${reasonOf(error).code}: ${messageOf(error)}`);
        }
      }
      // The module API opens in the last step, after which only a stop throws: the stop closes it. Every step runs and
      // the refusal stays the one thrown, whatever a step does.
      await this.#closeAll([
        ["node client", () => this.#closeNode()],
        ["ledger worker", () => this.#ledger?.close()],
        ["database", () => this.#db?.close()],
        ["block source", () => this.#source?.close?.()],
      ]);
      throw error;
    }
  }

  /** Startup's steps once the database opened (4 to 7 of the module comment), run again after a retryable failure. */
  async #open({ declarations, checked, core, source, db }: Opened): Promise<Startup> {
    const input = this.#input;
    const settings = core.settings as PlainObject;
    const { durabilityWarnings } = await startWriter(db);
    for (const warning of durabilityWarnings) this.#log(`durability: ${warning.message}`);
    this.#step();
    const chain = declarations.backbone.find((part) => part.id === "core-chain");
    if (chain !== undefined) await db.read((read) => checkFirstApplied(read, chain));
    const { cursor, history, identity } = await db.read(async (read) => ({
      cursor: await source.cursor(read),
      history: await readHistoryProvides(read),
      identity: await readIdentity(read),
    }));
    this.#step();
    this.#cursor = cursor?.height ?? null;
    this.#cursorRead = true;
    const check = checkHistory({ config: checked, cursor: this.#cursor, declarations, history, process: core });
    const waiting = (wait: NodeWait | null): void => this.#waiting(wait);
    const { genesisHash } = await (input.checkChain ?? checkChain)({
      source,
      identity,
      cursor,
      configured: configuredGenesisOf(settings),
      signal: this.#stop.signal,
      onWaiting: waiting,
    });
    this.#step();
    const graph = resolveGraph(graphInputOf(check, declarations));
    const plan = schemaPlan(graph.modules);
    this.#optedOut = plan.optedOut;
    this.#contentDefined = plan.contentDefined;
    // Reading a host's in-memory chain, the process has no node client to publish.
    const contexts = new ProcessContexts({
      graph,
      revisionsOf: processRevisions(check, core),
      ...(input.inMemorySource === undefined ? {} : { absent: ["node-client"] }),
    });
    const start = BigInt(checked.start);
    // Every build has core-chain, the first backbone part (`contexts.of` throws for a graph without it); a retried
    // startup binds its new contexts, the node client kept.
    bindCoreChain(contexts.of(CORE_CHAIN_ID), {
      config: checked,
      process: core,
      declarations,
      cursor: this.#cursor,
      db,
      start,
      genesisHash,
      nodeClient: this.#nodeClient,
      ledgerTable: settings.ledgerTable as unknown as LedgerTable,
    });
    if (graph.modules.some((part) => part.id === CORE_BLOCK_FETCH_ID) && isBlockItemSource(source)) {
      bindCoreBlockFetch(contexts.of(CORE_BLOCK_FETCH_ID), source);
    }
    if (graph.modules.some((part) => part.id === CORE_CHAIN_EVENTS_ID) && isBlockEventSource(source)) {
      bindCoreChainEvents(contexts.of(CORE_CHAIN_EVENTS_ID), source);
    }
    // The ledger worker: core-block-parsed parses there, core-ledger-state applies there.
    const parses = graph.modules.some((part) => part.id === CORE_BLOCK_PARSED_ID);
    const applies = graph.modules.some((part) => part.id === CORE_LEDGER_STATE_ID);
    if (parses || applies) {
      // No ledger package is imported before it is checked: a changed one, or a version ledgerSources says is
      // released, refuses startup here, before the worker starts and before block S.
      const sources = settings.ledgerSources as VerifyLedgerPackagesOptions["sources"];
      (input.checkLedgerPackages ?? checkLedgerPackages)(sources === undefined ? {} : { sources });
      this.#ledger ??= ledgerWorkerOf(input, this.#workerOutput(), settings.ledgerNodeCacheBytes as number)();
      // A request given no read (a parse) reads stored nodes through the process's database.
      this.#ledger.useDatabase({ read: (body) => db.read(body) });
      if (parses) bindLedgerParser(contexts.of(CORE_BLOCK_PARSED_ID), this.#ledger);
      for (const part of graph.modules) if (hasLedgerTasks(part)) bindLedgerTasks(contexts.of(part.id), this.#ledger);
      if (applies && isBlockLedgerSource(source)) {
        bindCoreLedgerState(contexts.of(CORE_LEDGER_STATE_ID), {
          ledger: this.#ledger,
          source,
          blockAgain: blocksAgain({ graph, contextOf: (id) => contexts.of(id) }, CORE_LEDGER_STATE_ID),
        });
      }
    }
    await startDatabase(db, {
      plan,
      parts: graph.modules.map((part) =>
        namedStartDb({ ...contexts.startDbPart(part), tableIndexes: tableIndexRequests(part, graph.modules) }),
      ),
      committedVersions: check.committedVersions,
      skipped: skippedModules(check.entries, history),
      handles: { height: this.#cursor },
    });
    this.#step();
    contexts.seal();
    // The configuration hash: read once, now that core-chain recorded the configuration, and kept in memory for the
    // run. It goes on X-Umbra-Config-Hash of every module API answer.
    const configHash = await db.read((read) => (input.configHash === undefined ? readConfigHash(read) : input.configHash(read, core)));
    // From now on the module API's answers carry it, the lifecycle's included.
    this.#configHash = configHash;
    // `/status` and `/config` show the database's parts from here on, and what startup read.
    this.#admin.opened({
      declarations,
      modules: graph.modules,
      revisionsOf: processRevisions(check, core),
      db,
      check,
      history,
      genesisHash,
    });
    const network = this.#plan as NetworkPlan;
    // The bootstrap's wait: every bootstrap step has run, and nothing is processed until block S commits. It comes
    // before the module API, so that a retried startup (a node unreachable meanwhile) never finds it listening.
    if (cursor === null) await waitForNode(source, start, this.#stop.signal, waiting);
    this.#step();
    // The module API's listener where the plan puts it; otherwise none, a host mounting its handlers.
    const address = network.api.mode === "listening" ? network.api.address.text : undefined;
    const topics = new TopicBus(runningModules(graph, cursor?.height ?? null), cursor?.height ?? null);
    this.#api = await startModuleApi({
      topics,
      graph,
      contexts,
      cursor: cursor?.height ?? null,
      db,
      write: requestWriter(db, plan, settings.apiReadTimeoutMs as number),
      ...(address === undefined ? {} : { address }),
      apiReadTimeoutMs: settings.apiReadTimeoutMs as number,
      apiFinishTimeoutMs: settings.apiFinishTimeoutMs as number,
      nextHeightWaitMs: settings.apiNextHeightWaitMs as number,
      docs: settings.apiDocs as ApiDocs,
      range: { heights: settings.apiRangeHeights as number, bytes: settings.apiRangeBytes as number },
      ...(settings.apiCorsOrigins === undefined ? {} : { corsOrigins: settings.apiCorsOrigins as CorsOrigins }),
      configHash,
      onError: (error, where) => this.#log(`module API: ${where.route} of ${where.module} failed: ${messageOf(error)}`),
      ...(input.mountedApi === undefined ? {} : { mounted: input.mountedApi }),
    });
    this.#step();
    this.#upgrade = upgradeBoundary(check, declarations);
    const Loop = input.loop ?? FinalizedLoop;
    const loop = new Loop({
      db,
      graph,
      plan,
      source,
      contextOf: (id) => contexts.of(id),
      misuses: contexts,
      signal: this.#stop.signal,
      coreStop: core.stop === null ? null : BigInt(core.stop),
      boundary: this.#upgrade?.height ?? null,
      slowBlockMs: settings.slowBlockMs as number,
      pause: this.#pauses,
      // The ledger worker's host follows each block's transaction: it commits in the worker the blocks applied there.
      // The topic bus follows them too: it sends each height's frame once the height commits.
      follower: followAll(this.#ledger, topics),
      topics,
      observer: {
        slow: (event) => this.#slowBlockEvent(event, settings.slowBlockMs as number),
        head: (head) => {
          if (this.#head === null || head.height > this.#head) this.#head = head.height;
          // Nothing to process (the loop waits): whatever was retried works again.
          if (head.height < (this.#cursor === null ? graph.start : this.#cursor + 1n)) this.#recovered();
        },
        committed: (block) => {
          this.#cursor = block.height;
          this.#recovered();
          this.#admin.committed();
        },
      },
    });
    this.#loop = loop;
    const { server } = this.#api;
    const api = server === null ? null : Object.freeze({ host: server.host, port: server.port });
    // Not stopping (the step above): from here on a stop finds the loop running.
    this.#phase = "running";
    return { loop, started: Object.freeze({ core, api, start }) };
  }

  /**
   * The retry of `error`, which `where` met at `height` (`code` is its condition): the condition raised, the failure
   * logged, the back-off waited (a stop ends it at once). Resolves true to run again, false when the process stops.
   */
  async #retry(where: "startup" | "processing", code: RetryCode, error: unknown, height: bigint | null): Promise<boolean> {
    if (this.#stop.signal.aborted) return false;
    this.#attempts += 1;
    const delay = backoffDelay(this.#attempts, (this.#core?.settings as PlainObject).backoffCeilingMs as number);
    this.#retrying = Object.freeze({ code, attempts: this.#attempts, height });
    this.#log(`${where} retries in ${delay} ms (${code}, attempt ${this.#attempts}): ${messageOf(error)}`);
    await pause(delay, this.#stop.signal);
    return !this.#stop.signal.aborted;
  }

  /** One retry the node client scheduled: its attempts counted for `node-retrying`, and a log line. */
  #nodeRetry(retry: NodeRetry): void {
    this.#nodeAttempts = Math.max(retry.attempt, this.#nodeAttempts ?? 0);
    const what = `node-retrying, ${retry.operation}, attempt ${retry.attempt}`;
    this.#log(`node retries in ${retry.delayMs} ms (${what}): ${messageOf(retry.error)}`);
  }

  /**
   * `node-retrying` while the node client retries: `attempts`, at the height the loop processes or waits for now — the
   * cursor + 1, S before the first block — or null outside processing (startup).
   */
  #nodeRetrying(attempts: number): RetryCondition {
    const height = this.#phase === "running" ? (this.#cursor === null ? this.#start : this.#cursor + 1n) : null;
    return Object.freeze({ code: "node-retrying", attempts, height });
  }

  /** `paused` while the loop is paused between heights, else none. */
  #paused(): PausedCondition[] {
    const paused = this.#pauses.pausedAt;
    return paused === null ? [] : [Object.freeze({ code: "paused", since: utcText(paused.since), by: paused.by })];
  }

  /** `slow-block` while the loop's height in progress is slow, else none. */
  #slowBlock(): SlowBlockCondition[] {
    const slow = this.#loop?.slowBlock() ?? null;
    if (slow === null) return [];
    return [Object.freeze({ code: "slow-block", height: slow.height, point: slow.point, module: slow.module })];
  }

  /**
   * A window became slow, or a slow window closed (the loop's observer): logged, naming the window unless it is a
   * height's processing, and published at once (the heartbeat's next tick may be a second away).
   */
  #slowBlockEvent(event: SlowBlockEvent, slowBlockMs: number): void {
    if (event.kind === "raised") {
      const { window, height, point, module } = event.activity;
      const where = module === null ? point : `${point} of ${module}`;
      const which = window === "height" ? "" : ` (${SLOW_WINDOW_NAMES[window].raised})`;
      this.#log(
        `slow block: height ${height} is still processing after slowBlockMs (${slowBlockMs} ms), in ${where}${which}`,
      );
    } else if (event.window === "height") {
      const how = event.completed ? "committed" : "stopped without committing";
      this.#log(`slow block: height ${event.height} ${how} after ${Math.round(event.ms)} ms`);
    } else {
      const how = event.completed ? "ended" : "failed";
      const what = SLOW_WINDOW_NAMES[event.window].ended;
      this.#log(`slow block: height ${event.height}'s ${what} ${how} after ${Math.round(event.ms)} ms`);
    }
    this.#admin.publish();
  }

  /** What was retried works again: no condition, and the next retry's back-off starts from 1 s. */
  #recovered(): void {
    this.#retrying = null;
    this.#attempts = 0;
  }

  /** Records why startup refused or processing halted, and enters that state unless the process is stopping. */
  #fail(phase: "refused" | "halted", error: unknown): ProcessReason {
    const reason = reasonOf(error);
    this.#reason = reason;
    this.#retrying = null;
    if (this.#phase !== "stopping") this.#phase = phase;
    return reason;
  }

  /** Startup, then the loop: resolves with how processing ended (see {@link ProcessingEnd}). */
  async #run(outcome: Promise<StartupOutcome>): Promise<ProcessingEnd> {
    const settled = await outcome;
    if (settled.kind === "stopped") return settled.end;
    if (settled.kind === "refused") {
      // Refused at the configuration step (class A), which ends the process.
      if (settled.configurationStep) this.#closing ??= this.#endItself();
      return settled.end;
    }
    const { loop } = settled.startup;
    let end: LoopEnd;
    for (;;) {
      try {
        end = await loop.run();
        break;
      } catch (error) {
        // A node call ended by the stop's close of the node client: the height in progress stored nothing and is
        // processed again after a restart, or, if it committed, has its later points delivered again then.
        if (this.#stop.signal.aborted && nodeClientClosed(error)) return this.#ended({ kind: "signal" });
        const code = retryOf(error);
        if (code === null) {
          const { code: halt } = this.#fail("halted", error);
          this.#log(`processing halted (${halt}): ${messageOf(error)}`);
          return this.#ended({ kind: "failed", error });
        }
        const height = error instanceof HeightFailure ? error.height : null;
        if (!(await this.#retry("processing", code, error, height))) return this.#ended({ kind: "signal" });
      }
    }
    if (end.kind === "signal") return this.#ended(end);
    const upgrade = end.boundary === null ? null : this.#upgrade;
    if (upgrade !== null) this.#conditions.push(Object.freeze({ code: "upgrade-required", ...upgrade }));
    // A stop during the last height leaves the process stopping.
    if (this.#phase === "running") this.#phase = "stopped";
    const why = [end.core ? "the core's stop" : null, upgrade === null ? null : `an upgrade boundary at ${upgrade.height}`];
    this.#log(`processing stopped at ${end.height}: ${why.filter((text) => text !== null).join(" and ")}`);
    if (end.core) await this.#backupAtStop(end.height);
    return this.#ended(Object.freeze({ kind: "stopped", height: end.height, core: end.core, upgrade }));
  }

  /** Records how processing ended. */
  #ended(end: ProcessingEnd): ProcessingEnd {
    this.#end = end;
    return end;
  }

  /**
   * Ends the process after a refusal of its configuration, which opened nothing but the heartbeat: the heartbeat
   * stopped, `closed` resolved. The state stays `refused`, and {@link stop} returns this.
   */
  async #endItself(): Promise<void> {
    try {
      await this.#closeAll([["admin", () => this.#admin.close()]]);
    } finally {
      this.#resolveClosed();
    }
  }
}

/**
 * Starts a process (see the module comment): returns its handle at once, startup running — `started` tells when it
 * completed, `ended` how processing ended, `status()` the state meanwhile.
 */
export function startProcess(input: EngineInput): ProcessHandle {
  return new Process(input);
}
