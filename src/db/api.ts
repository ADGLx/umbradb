/**
 * The database API: the one interface the runner, the backbone parts and the modules use to read and write a database,
 * over PostgreSQL (`./postgres.ts`) and PGlite (`./pglite.ts`), with the same observable results. Its errors are
 * {@link UmbraError}s (`./errors.ts`). Its result mapping and parameter texts come from the `deterministic_postgresql`
 * component (`../deterministic-postgresql/mapping.ts`), the same on both backends.
 *
 * The handles:
 * - A read handle sees exactly one committed height and reports it. The determinism code takes only its `query`
 *   (`ConsistentRead`, `../deterministic-postgresql/catalog.ts`).
 * - Writes go through {@link Database.transaction}, one transaction at a time: on PostgreSQL on the writer connection,
 *   on PGlite as a job of the one queue every read and transaction waits in.
 * - The block and schema write handles (own schema, `SET LOCAL ROLE`, closing) are built on it in
 *   `./write-handles.ts`.
 * - The `db` item a module may require is a {@link ReadOnlyDatabase} over a database: its `read` and nothing else
 *   (`./read-only.ts`).
 */

import type { Statement } from "./repeated-statements.js";

export type { Row } from "../deterministic-postgresql/index.js";
export { ERROR_CODES, type ErrorCode, type ErrorDetails, UmbraError } from "./errors.js";

/** One consistent read of committed data. */
export interface ReadHandle {
  /** The committed height the read sees; null before block S commits. */
  readonly height: bigint | null;
  /**
   * Runs one statement. Parameters are sent as the component's `parameterText` makes them, and rows come back through
   * the component's result mapping. `sql` is the statement's text. UmbraDB's own code also passes its marked
   * statements (`./repeated-statements.ts`), which a module cannot make; a handle built on another passes `sql` on as
   * it came, or takes its text with `statementText`.
   */
  query(sql: Statement, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

/**
 * Inside the block transaction, under the module's role: what `on-db-write` and `on-settle` get. It reads committed data
 * plus what earlier callbacks wrote in the block, and is closed once the callback it was given to returns or throws:
 * every later use fails with `handle-closed`, naming that callback's point. Built in `./write-handles.ts`.
 */
export interface BlockWriteHandle extends ReadHandle {
  /** Runs one statement and returns the number of rows it affected; own schema only. */
  execute(sql: string, params?: unknown[]): Promise<number>;
}

/**
 * `on-start-db`: own schema, own transaction, closed once its callback ends (`./write-handles.ts`).
 */
export interface SchemaWriteHandle extends BlockWriteHandle {}

/** A statement a module API request queued, with its parameters. */
export interface QueuedWrite {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * How a module API handler writes: to its own module's tables declared `deterministic: false`, and no others. The
 * request's writes run in one transaction after the handler returned and its read ended, and the answer is sent once
 * they committed. If they fail, none is kept and the request is answered with the failure. Nothing is written when the
 * handler throws.
 */
export interface RequestWrites {
  /** Queues one statement. The handler cannot see its result: a write that depends on rows reads them in its SQL. */
  readonly queueWrite: (sql: string, params?: readonly unknown[]) => void;
}

/** One transaction on the writer connection: what the write handles, migrations and the runner's commit build on. */
export interface Transaction {
  /**
   * Runs one statement in the transaction and returns its rows; it sees the transaction's own writes. `sql` as
   * {@link ReadHandle.query} takes it.
   */
  query(sql: Statement, params?: unknown[]): Promise<Record<string, unknown>[]>;
  /** Runs one statement in the transaction and returns the number of rows it affected. */
  execute(sql: string, params?: unknown[]): Promise<number>;
}

/**
 * How a read learns its committed height: it reads the cursor inside the same transaction. The process's cursor (the
 * block source's `cursor(read)`) is read through the handle it is given, which runs it as the read's first statement,
 * so the height and the read's snapshot are the same. It must read the database, not a value held in memory. Null
 * before any height commits.
 */
export type CommittedHeight = (read: Pick<ReadHandle, "query">) => Promise<bigint | null>;

/**
 * Options of one read (`Database.read`). Without them a read is not bounded: the read handles given to callbacks, like
 * the writer, run with every server-side timeout at 0 (the component's `ZERO_TIMEOUTS`), because they run work the
 * runner must finish.
 */
export interface ReadOptions {
  /**
   * Bounds this read, as a read for a module API request is bounded by `apiReadTimeoutMs` (the module API passes it).
   * It is in milliseconds, a whole number from 1 to 2147483647 (PostgreSQL's limit); anything else is rejected with
   * `invalid-configuration` before anything runs.
   *
   * On PostgreSQL the read runs with `statement_timeout` and `idle_in_transaction_session_timeout` set to it, for this
   * read only (`SET LOCAL`). It fails with `query-timeout` (not retryable) once either ends it, even when `body` caught
   * the statement's error:
   * - a statement ran that long (the connection stays in the pool);
   * - the read was idle in its transaction that long, between two statements or after its last one while `body` still
   *   runs (this ends the session, and the pool opens a new one).
   *
   * PGlite enforces neither timeout and hangs once the second fires, so on PGlite it sets neither: the read is not
   * bounded.
   */
  readonly timeoutMs?: number;
}

/** Options of one transaction (`Database.transaction`). */
export interface TransactionOptions {
  /**
   * On PostgreSQL, a statement of the transaction that runs this many milliseconds fails with `query-timeout`, and the
   * writer keeps its session. PGlite does not bound it, as it does not a read ({@link ReadOptions.timeoutMs}).
   */
  readonly statementTimeoutMs?: number;
}

/** A database, opened on one backend. */
export interface Database {
  /**
   * Runs `body` with a read handle that sees one committed height: on PostgreSQL one `REPEATABLE READ READ ONLY`
   * transaction on a pooled read connection, on PGlite one job of its queue. Its height is read first, by
   * {@link CommittedHeight}. The handle closes when `body` settles; using it afterwards fails with `handle-closed`.
   * Resolves with `body`'s result. Rejects with `body`'s own error unchanged, or with an {@link UmbraError}, which is
   * `query-timeout` when {@link ReadOptions.timeoutMs} ended the read.
   */
  read<T>(body: (read: ReadHandle) => Promise<T>, options?: ReadOptions): Promise<T>;
  /**
   * Runs `body` in one transaction: on PostgreSQL on the writer connection, on PGlite as one exclusive job of its queue.
   * It commits when `body` resolves and rolls back when `body` rejects (with `body`'s own error, unchanged).
   * Transactions run one at a time, in the order asked for. The transaction closes when it ends; using it afterwards
   * fails with `handle-closed`. A transaction that a failed statement aborted is rolled back, never reported as
   * committed, even when `body` caught the statement's error. On PostgreSQL a lost connection fails with
   * `connection-lost` (retryable), and the next transaction opens a new connection; PGlite runs in the process and has
   * no connection to lose.
   */
  transaction<T>(body: (tx: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T>;
  /**
   * Which session the writer has: a number that changes whenever the writer's session is replaced, and stays the same
   * while it is not; null while the writer has none it can use (before its first transaction, once the session it had
   * was lost, once closed). Inside a transaction it is that transaction's session. On PostgreSQL a session lost between
   * two transactions is replaced by the next one, which takes the writer lock again, so another writer may have held
   * the lock in between; on PGlite one session serves the database from its opening to its close, and the number
   * never changes.
   */
  writerSession(): number | null;
  /** Closes every connection; later reads and transactions fail with `handle-closed`. Closing twice is harmless. */
  close(): Promise<void>;
}

/**
 * The `db` item: a database a module reads through for work outside the points, such as a timer, a background job or a
 * check at startup. It offers {@link Database.read} and nothing that writes, opens a transaction or closes the
 * database; modules write only through what the runner gives their callbacks and API handlers. Made by `readOnlyDatabase`
 * (`./read-only.ts`).
 *
 * Inside a callback a module uses the handle it was given. On PGlite a `read` from inside a callback that runs in a job
 * of the queue fails at once with `nested-call`; on PostgreSQL it runs on another connection and sees committed data
 * only.
 */
export interface ReadOnlyDatabase {
  /** {@link Database.read}, with the same arguments and results: the read option is passed through unchanged. */
  read<T>(body: (read: ReadHandle) => Promise<T>, options?: ReadOptions): Promise<T>;
}
