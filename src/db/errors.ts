/**
 * The database API's errors. `UmbraError`, `ERROR_CODES`, `ErrorCode` and `ErrorDetails` are defined in the
 * `deterministic_postgresql` component (`../deterministic-postgresql/errors.ts`, whose result mapping throws them) and
 * re-exported here unchanged. This file also builds the errors that both backends give alike.
 */

import { TRUNCATE_NOT_ALLOWED_SQLSTATE, UmbraError } from "../deterministic-postgresql/index.js";

export { ERROR_CODES, type ErrorCode, type ErrorDetails, UmbraError } from "../deterministic-postgresql/index.js";

/**
 * `handle-closed`: a read handle or transaction used after it ended, or a database used after it was closed — the
 * same error, with the same message, from both backends.
 */
export function handleClosed(handle: "read" | "transaction" | "database"): UmbraError {
  const what = {
    read: "a read handle was used after its read ended",
    transaction: "a transaction was used after it ended",
    database: "the database was used after it was closed",
  }[handle];
  return new UmbraError("handle-closed", what, { handle });
}

/**
 * `handle-closed` for a write handle used after its callback returned or threw (`./write-handles.ts`). It has the same
 * code as {@link handleClosed} and names the handle, the part whose callback it was given to, and the point: a block
 * write handle's is `on-db-write` unless `point` says `on-settle`. The runner treats it as that part's callback error.
 */
export function writeHandleClosed(
  handle: "block-write" | "schema-write",
  part: string,
  point: "on-db-write" | "on-settle" | "on-start-db" = handle === "block-write" ? "on-db-write" : "on-start-db",
): UmbraError {
  const kind = handle === "block-write" ? "block" : "schema";
  return new UmbraError(
    "handle-closed",
    `a ${kind} write handle of ${part} was used after its ${point} callback ended: a write handle is valid only while ` +
      "its callback runs; use the handle each callback is given, and keep none",
    { handle, module: part, point },
  );
}

/** The read timeout that ended a bounded read. */
export type ReadTimeoutSetting = "statement_timeout" | "idle_in_transaction_session_timeout";

/**
 * `query-timeout`: a read bounded by the read option (`ReadOptions.timeoutMs`, a module API request's
 * `apiReadTimeoutMs`) that `setting` ended. Either a statement ran for `timeoutMs` (`statement_timeout`), or the read
 * stayed idle in its transaction that long (`idle_in_transaction_session_timeout`). Not retryable: the same read would
 * run as long again.
 */
export function queryTimeout(timeoutMs: number, setting: ReadTimeoutSetting, cause?: unknown): UmbraError {
  const what = setting === "statement_timeout" ? "a statement ran" : "the read stayed idle in its transaction";
  return new UmbraError(
    "query-timeout",
    `the read was ended by its timeout: ${what} for ${timeoutMs} ms (${setting})`,
    { timeoutMs, setting },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * `query-timeout` for the writes of a module API request (`./request-writes.ts`): they waited `timeoutMs` for the
 * writer, or one of their statements ran that long. Either way nothing was written.
 */
export function writeTimeout(timeoutMs: number, ended: "waiting" | "statement_timeout", cause?: unknown): UmbraError {
  const what = ended === "waiting" ? "it waited for the writer" : "a statement ran";
  return new UmbraError(
    "query-timeout",
    `the write was ended by its timeout: ${what} for ${timeoutMs} ms; nothing was written`,
    { timeoutMs, setting: ended },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * `query-timeout` for what a module API route finishes after its read (`afterRead`, `../modules/route.ts`): it was not
 * done `timeoutMs` (`apiFinishTimeoutMs`) after the read ended.
 */
export function finishTimeout(timeoutMs: number): UmbraError {
  return new UmbraError("query-timeout", `the answer was not finished ${timeoutMs} ms after its read ended`, { timeoutMs, setting: "finish" });
}

/** A module API request that wrote `tables`, which are not declared `deterministic: false`: rolled back. */
export function deterministicRequestWrite(module: string, tables: readonly string[]): UmbraError {
  return new UmbraError(
    "database-error",
    `a request of ${module} wrote ${tables.join(", ")}, and was rolled back: a request may write only tables declared ` +
      "deterministic: false; write the others in on-db-write",
    { reason: "deterministic-request-write", module, tables },
  );
}

/**
 * A `COMMIT` that PostgreSQL answered with `ROLLBACK`, because a failed statement aborted the transaction and the body
 * caught its error: never reported as a commit, on either backend.
 */
export function commitRolledBack(): UmbraError {
  return new UmbraError(
    "database-error",
    "the transaction was rolled back, not committed: a statement in it failed, and its error was caught",
    { reason: "commit-rolled-back" },
  );
}

/**
 * A statement the server refused, as both backends report it: `truncate-not-allowed` when the
 * `deterministic_postgresql` component's `TRUNCATE` trigger raised it (its SQLSTATE is in `details.sqlstate`), and
 * `database-error` otherwise. Neither is retryable.
 */
export function statementRefused(message: string, details: Record<string, unknown>, cause: unknown): UmbraError {
  const code = details.sqlstate === TRUNCATE_NOT_ALLOWED_SQLSTATE ? "truncate-not-allowed" : "database-error";
  return new UmbraError(code, message, details, { cause });
}
