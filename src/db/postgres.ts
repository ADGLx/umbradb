/**
 * The PostgreSQL backend of the database API (`./api.ts`), refactored from 0.9.5's `src/postgres/client.ts`, over
 * `postgres` 3.4.9.
 *
 * **Connections.** Each connection is a `postgres` client of its own with at most one connection (a *session*), so
 * that each one's loss is known at once, from the driver's `onclose`, before anything else can run. Otherwise the
 * driver would reconnect silently for the next statement (a new session, outside the transaction that was open), and a
 * reserved connection used after its loss crashes the process (`TypeError` in the driver's write, `postgres` 3.4.9). A
 * lost session is never used again: every later statement on it fails with `connection-lost`, and the next read or
 * transaction opens a new one.
 * - The **writer** is one session: transactions run on it one at a time, in the order asked for. A statement runs on
 *   the extended protocol, one per call. A migration's text of several statements runs on the simple protocol, inside
 *   the transaction, through the path only the migration runner takes (`./multi-statement.ts`).
 * - **Reads** use a pool of up to `readConnections` sessions (default 10); a read waits for a free one.
 *
 * **Reads.** `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`, then the committed height read by the process's
 * {@link CommittedHeight} as the first statement (which takes the snapshot), then the body's statements, then
 * `ROLLBACK`, which also undoes any `SET` the body ran, so no setting outlives the read.
 *
 * **Timeouts by connection role.** Every session starts with every server-side timeout at 0 (the component's zero
 * timeouts, part of its session settings below). So the writer (migrations, setup, block transactions) and the reads
 * given to callbacks are never cut off. A read with the read option (`timeoutMs`, a module API request's
 * `apiReadTimeoutMs`) is bounded instead: {@link BoundedRead}.
 *
 * **Results and parameters** go through the `deterministic_postgresql` component's mapping
 * (`../deterministic-postgresql/mapping.ts`). The driver hands over every value as text (raw mode; none of its parsers
 * runs), and every parameter as the text the mapping gives it, untyped. Every session pins the component's session
 * settings ({@link SESSION_SETTINGS}, `../deterministic-postgresql/settings.ts`: the five that decide how values print,
 * and the zero timeouts) as startup parameters, which take precedence over the server's, the database's and the role's
 * defaults. The connection is given as the `database` setting's parts, not a URL, so nothing can add a startup
 * parameter; `ssl` reaches the driver as {@link driverConnectionOptions} maps it.
 *
 * **Errors.** A lost connection is `connection-lost` (retryable). Every other error of the driver or the server is
 * `database-error` (not retryable), with the server's SQLSTATE and the names it gives (constraint, table, schema,
 * column); never the server's `detail`, which can hold row values, nor the password. There are two exceptions:
 * - a `TRUNCATE` the `deterministic_postgresql` component's trigger rejected is `truncate-not-allowed`;
 * - a bounded read one of its timeouts ended is `query-timeout` (only such a read reports it).
 *
 * **The writer lock and the durability probe.** Every writer session takes the writer lock when it opens, before its
 * first transaction (`./writer-lock.ts`). The first one then runs the durability probe on the same session
 * (`./durability-probe.ts`): a refusal ends that session, so a refused writer holds no lock and wrote nothing. A
 * session opened after a lost one only takes the lock again; finding it taken is `writer-lock-lost`, after which the
 * writer never writes again. Each session that took the lock has a number of its own (`Database.writerSession`): a
 * session lost while idle is replaced without an error, and another writer may have held the lock in between, which
 * the number tells. The read pool's sessions take no lock.
 */

import type { Writable } from "node:stream";
import postgres, { type Sql } from "postgres";
import type { SslMode } from "../config/database-parts.js";
import { mapRows, parameterText, type Row, SESSION_SETTINGS } from "../deterministic-postgresql/index.js";
import { RepeatedStatement, type Statement, statementText } from "./repeated-statements.js";
import type { CommittedHeight, Database, ReadHandle, ReadOptions, Transaction, TransactionOptions } from "./api.js";
import { type DurabilityWarning, probeDurability } from "./durability-probe.js";
import { commitRolledBack, handleClosed, queryTimeout, statementRefused, UmbraError, writeTimeout } from "./errors.js";
import { allowCopyIn } from "./copy-in.js";
import { allowMultiStatement } from "./multi-statement.js";
import { readTimeoutMs } from "./read-options.js";
import { traceAdd, traceStatement } from "../trace/trace.js";
import { allowWriterStart, takeWriterLock, type WriterSession } from "./writer-lock.js";

/**
 * The database a backend connects to: the `database` setting's PostgreSQL parts, with their defaults applied
 * (`../config/database-parts.ts`). They are the host (a Unix socket directory when it starts with `/`), the port, the
 * login and its password, the database's name, and `ssl`.
 */
export interface PostgresConnection {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  /** Absent: none passed, so the driver takes `PGPASSWORD` as libpq does. */
  readonly password?: string;
  readonly name: string;
  readonly ssl: SslMode;
}

/** The driver's connection options {@link driverConnectionOptions} gives (`postgres` 3.4.9). */
export interface DriverConnectionOptions {
  readonly host: readonly string[];
  readonly port: readonly number[];
  /** A Unix socket's file, for a host that is a socket directory. */
  readonly path?: string;
  readonly user: string;
  readonly pass?: string;
  readonly database: string;
  readonly ssl: false | "require" | { readonly rejectUnauthorized: true; readonly host: string };
}

/**
 * The driver's options for `connection`, as `postgres` 3.4.9 reads them:
 * - `disable` is `false`: the driver takes an `ssl` option as given when it is set (`src/index.js`, `parseOptions`), and
 *   would read the text `"disable"` as a request for TLS;
 * - `require` is the driver's own `"require"`: TLS, the certificate not checked (`src/connection.js`, `secure()`, sets
 *   `rejectUnauthorized: false` for it);
 * - `verify-full` is an object the driver merges into Node.js's `tls.connect` options: `rejectUnauthorized: true`, so the
 *   certificate is checked against Node.js's default roots (no other authority), and the `host`, which Node.js's
 *   `checkServerIdentity` compares with the certificate's names. The driver sets `servername` only for a host that is
 *   no IP address, so without it an IP address would be compared as `localhost`.
 *
 * The host, port, login, password and name are given, so the driver's environment defaults (`PGHOST`, `PGSSLMODE`, …)
 * never apply, except `PGPASSWORD` when no password is given. The host and port are given as lists of one, which the
 * driver takes as they are: given as text, it would split the host at `:` to find a port (`src/index.js`), turning
 * `::1` into an empty host. A host starting with `/` is a socket directory: `path` is its `.s.PGSQL.<port>`, as libpq
 * and the driver name it.
 */
export function driverConnectionOptions(connection: PostgresConnection): DriverConnectionOptions {
  const ssl =
    connection.ssl === "disable"
      ? false
      : connection.ssl === "require"
        ? "require"
        : ({ rejectUnauthorized: true, host: connection.host } as const);
  return {
    host: [connection.host],
    port: [connection.port],
    ...(connection.host.startsWith("/") ? { path: `${connection.host}/.s.PGSQL.${connection.port}` } : {}),
    user: connection.user,
    ...(connection.password === undefined ? {} : { pass: connection.password }),
    database: connection.name,
    ssl,
  };
}

/** Options of {@link openPostgres}. */
export interface PostgresOptions {
  /** The database's parts (the `database` setting). */
  readonly connection: PostgresConnection;
  /** How a read learns its committed height. */
  readonly committedHeight: CommittedHeight;
  /** The read pool's size; default 10. */
  readonly readConnections?: number;
  /** How long opening a connection may take, in seconds; default the driver's 30. */
  readonly connectTimeoutSeconds?: number;
  /** The core entry's `fullPageWritesOffAllowed`: the durability probe's override; default false. */
  readonly fullPageWritesOffAllowed?: boolean;
  /**
   * Whether sessions prepare the statements they repeat; default true. False for a pool on a database another process
   * migrates, or that runs SQL whose texts vary (see `SchemaChanges`).
   */
  readonly preparedStatements?: boolean;
  /** The negative control's mapping of the parts to the driver's options; {@link driverConnectionOptions} unless given. */
  readonly driverOptions?: (connection: PostgresConnection) => DriverConnectionOptions;
}

/** Which connection a session is. */
type Role = "writer" | "reader";

/**
 * Driver error codes of a lost connection: no SQLSTATE, as the connection never reached, or no longer reaches, the
 * server.
 */
const LOST_DRIVER_CODES: ReadonlySet<string> = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * SQLSTATEs the server ends a connection with, after which a retry on a new connection can succeed: class 08
 * (connection exception), `57P01` admin shutdown (`pg_terminate_backend`), `57P02` crash shutdown, `57P03` cannot
 * connect now (starting up or shutting down), `25P03` idle-in-transaction timeout, `57P05` idle-session timeout. A
 * refused login (`28000`, `28P01`), a dropped database (`57P04`) or too many connections (`53300`) is not a lost
 * connection, and is not retryable.
 */
const LOST_SQLSTATES: ReadonlySet<string> = new Set([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "08P01",
  "57P01",
  "57P02",
  "57P03",
  "25P03",
  "57P05",
]);

interface DriverError {
  readonly message?: unknown;
  readonly code?: unknown;
  readonly severity?: unknown;
  readonly constraint_name?: unknown;
  readonly table_name?: unknown;
  readonly schema_name?: unknown;
  readonly column_name?: unknown;
}

/**
 * An error the driver threw for a statement on the `connection` session, as an {@link UmbraError}. A lost connection
 * is `connection-lost` (retryable); anything else is `database-error` (not retryable), or `truncate-not-allowed` for
 * the component's `TRUNCATE` refusal. An error the server sent (it has a `severity`) is told by its SQLSTATE; any other
 * by the driver's code.
 */
export function classifyDriverError(error: unknown, connection: Role): UmbraError {
  const fields: DriverError = typeof error === "object" && error !== null ? (error as DriverError) : {};
  const code = typeof fields.code === "string" ? fields.code : undefined;
  const fromServer = typeof fields.severity === "string";
  const message = typeof fields.message === "string" ? fields.message : String(error);
  if (code !== undefined && (fromServer ? LOST_SQLSTATES : LOST_DRIVER_CODES).has(code)) {
    return new UmbraError(
      "connection-lost",
      `the ${connection} connection to PostgreSQL was lost (${code}): ${message}`,
      { connection, cause: code },
      { cause: error },
    );
  }
  const details: Record<string, unknown> = {};
  if (fromServer && code !== undefined) {
    details.sqlstate = code;
    for (const [field, name] of [
      ["constraint_name", "constraint"],
      ["table_name", "table"],
      ["schema_name", "schema"],
      ["column_name", "column"],
    ] as const) {
      if (typeof fields[field] === "string") details[name] = fields[field];
    }
  } else if (code !== undefined) {
    details.cause = code;
  }
  return statementRefused(message, details, error);
}

/** The value OIDs whose default driver serializer would rewrite a parameter's text (`postgres` 3.4.9 `types.js`). */
const TEXT_SERIALIZED_OIDS = [16, 17, 114, 1082, 1114, 1184, 3802];

/** What a statement gave back. */
interface Outcome {
  readonly rows: Row[];
  readonly count: number;
  readonly command: string;
}

/** The most statement texts a session prepares in its life (see `Session.prepares`): above the build's own, a fixed bound. */
const PREPARED_TEXTS = 256;

/**
 * Which texts a session prepares: every statement with parameters, and the statements without parameters that UmbraDB's
 * own code repeats at every block and hands over marked as such (a `RepeatedStatement`, `./repeated-statements.ts`: the
 * head read, the queue read of a run that sweeps, the digest read, the shadow tables' probe and drains), up to
 * {@link PREPARED_TEXTS} in the session's life, none it retired (below). Sent unprepared, each of those is parsed and
 * planned again at every execution. Every text without parameters handed over as a string, a module's among them and
 * one equal to a marked text, runs unnamed as it always did. A text retired on a session runs unnamed there for the
 * rest of the session's life.
 *
 * Counts the statements that may change a table's columns (DDL) on any session this process opened to one database,
 * through any pool: a session reuses only the texts it prepared since the last one. PostgreSQL re-plans a prepared
 * statement after DDL, but refuses one whose result columns changed (`cached plan must not change result type`), which
 * aborts the transaction it runs in; the driver's retry cannot recover that. A text a session holds prepared when such
 * DDL is counted is never prepared again on that session, since the driver would reuse its stale entry: it runs
 * unprepared, as without preparing. A text the session never prepared before the DDL (one it ran only unnamed) has no
 * statement to go stale, and may be prepared after it. A writer's `ROLLBACK` counts too, since the DDL it undoes
 * changes the columns back. Schema changes come from the writer's migrations at startup, under the writer lock. A pool
 * opened with `preparedStatements: false` prepares nothing.
 */
interface SchemaChanges {
  count: number;
}

/** A command tag of a statement that may change a table's or a view's columns. */
const SCHEMA_CHANGE = /^(CREATE|ALTER|DROP|DO|CALL)\b/;

/** The schema-change count of each database this process opened, by server and database name. */
const SCHEMA_CHANGES = new Map<string, SchemaChanges>();

function schemaChangesOf(connection: DriverConnectionOptions): SchemaChanges {
  const key = JSON.stringify([connection.host, connection.port, connection.path ?? null, connection.database]);
  let changes = SCHEMA_CHANGES.get(key);
  if (changes === undefined) {
    changes = { count: 0 };
    SCHEMA_CHANGES.set(key, changes);
  }
  return changes;
}

/** The `COPY` command of `text`, without the comments `pg_dump` writes before it. */
function copyCommand(text: string): string {
  return text.replace(/^--.*$/gm, "").trim().slice(0, 200).replace(/;$/, "");
}

/** How long a session's end waits for its statement in flight and the server's close before closing the socket. */
const END_GRACE_SECONDS = 5;

/** One connection, used until it is lost or ended (see the module comment). */
class Session {
  private readonly sql: Sql;
  private state: "open" | "lost" | "ended" = "open";

  constructor(
    connection: DriverConnectionOptions,
    private readonly role: Role,
    connectTimeoutSeconds: number | undefined,
    private readonly schemaChanges: SchemaChanges = { count: 0 },
    private readonly preparedLimit: number = PREPARED_TEXTS,
  ) {
    // The driver's types take one host as text; it takes the lists `driverConnectionOptions` gives as they are.
    this.sql = (postgres as unknown as (options: object) => Sql)({
      ...connection,
      max: 1,
      fetch_types: false,
      // A statement is prepared once per session, by name, and reused. Without it the driver describes every statement
      // with parameters before running it, a second round trip each time, and the server parses and plans every
      // statement again. The sessions are UmbraDB's own, pinned for their life with no pooler between, so a named
      // statement stays theirs; `send` decides which texts (a marked statement, `prepares`).
      prepare: true,
      // Never recycled: the writer's connection holds the writer lock for as long as it lives (./writer-lock.ts).
      max_lifetime: null,
      onnotice: () => undefined,
      onclose: () => {
        if (this.state === "open") this.state = "lost";
      },
      connection: { application_name: "umbradb", ...Object.fromEntries(SESSION_SETTINGS) },
      // Parameters arrive as text (the component's `parameterText`); these types' default serializers would rewrite it.
      types: {
        umbradbText: {
          to: 25,
          from: TEXT_SERIALIZED_OIDS,
          serialize: (text: string) => text,
          parse: (text: string) => text,
        },
      },
      ...(connectTimeoutSeconds === undefined ? {} : { connect_timeout: connectTimeoutSeconds }),
    }) as unknown as Sql;
  }

  /** The texts this session prepared since the last schema change it knows of ({@link SchemaChanges}). */
  private readonly preparedTexts = new Set<string>();
  /** The texts it prepared before a schema change, or whose named execution without parameters failed: never again. */
  private readonly retiredTexts = new Set<string>();
  /** The statements asked of this session and not yet settled (answered or failed, the schema-change count updated). */
  private unsettled = 0;
  /**
   * Settles when the named execution of a marked statement without parameters has: every statement asked of the
   * session after that one waits for it before it is sent (`send`). Kept, settled, until no statement of the session
   * is unsettled, so that a statement asked for while others still wait is sent after them.
   */
  private named: Promise<void> | undefined;
  private seenSchemaChanges = 0;

  /**
   * Whether `text` runs as a named prepared statement: one prepared since the last schema change, or a new one while
   * this session has prepared fewer than {@link PREPARED_TEXTS} in its life. The driver keeps each without limit for
   * the session's life (it keys them by text, every parameter typed alike). A caller sending ever new texts, such as a
   * module's built SQL, so costs the server at most that many; the rest run as now, described first.
   */
  private prepares(text: string): boolean {
    if (this.seenSchemaChanges !== this.schemaChanges.count) {
      this.seenSchemaChanges = this.schemaChanges.count;
      for (const known of this.preparedTexts) this.retiredTexts.add(known);
      this.preparedTexts.clear();
    }
    if (this.preparedTexts.has(text)) return true;
    if (this.retiredTexts.has(text) || this.preparedTexts.size + this.retiredTexts.size >= this.preparedLimit) return false;
    this.preparedTexts.add(text);
    return true;
  }

  /** True until the connection is lost or ended. */
  get usable(): boolean {
    return this.state === "open";
  }

  /** True once {@link end} ran (read through a getter: the state changes while a statement is awaited). */
  private get ended(): boolean {
    return this.state === "ended";
  }

  /**
   * Runs one statement: on the extended protocol (one statement, parameters as text), or, for transaction control, on
   * the simple protocol. Its parameters are checked before anything is sent.
   */
  async run(statement: Statement, params: readonly unknown[] = [], simple = false): Promise<Outcome> {
    const encodeFrom = performance.now();
    const args = params.map((value, index) => parameterText(value, index));
    traceAdd("encMs", performance.now() - encodeFrom);
    type Raw = Buffer[][] & {
      columns?: { name: string; type: number }[] | null;
      count: number | null;
      command: string;
    };
    const marked = statement instanceof RepeatedStatement;
    const result = (await this.send(statementText(statement), args, simple, false, marked)) as Raw;
    const decodeFrom = performance.now();
    const columns = (result.columns ?? []).map((column) => ({ name: column.name, type: column.type }));
    const rows = mapRows(
      columns,
      [...result].map((values) => values.map((value) => (value === null ? null : value.toString("utf8")))),
    );
    traceAdd("decMs", performance.now() - decodeFrom);
    return { rows, count: result.count ?? 0, command: result.command };
  }

  /**
   * Runs a text of several statements on the simple protocol, inside whatever transaction the session has open (a
   * migration's, `./multi-statement.ts`); its results are not read (the driver gives one per statement).
   */
  async script(text: string): Promise<void> {
    await this.send(text, [], true, true);
  }

  /**
   * Runs a `COPY … FROM stdin` with its data (`./copy-in.ts`), inside the session's transaction. When the server
   * refuses the data, `postgres` 3.4.9 neither finishes the copy stream nor reports the error (`connection.js`:
   * `ReadyForQuery` rejects a query already resolved with the stream). So a statement sent after the copy tells: the
   * aborted transaction refuses it (`25P02`).
   */
  async copyIn(text: string, chunks: AsyncIterable<string>): Promise<void> {
    const options = { simple: true } as unknown as postgres.UnsafeQueryOptions;
    if (this.named !== undefined) await this.named;
    this.checkUsable();
    let stream: Writable;
    try {
      stream = await this.sql.unsafe(text, [], options).writable();
    } catch (error) {
      throw this.classified(error);
    }
    let lost: unknown;
    stream.on("error", (error) => void (lost ??= error));
    try {
      for await (const chunk of chunks) {
        // Each chunk flushed before the next, so the stream holds nothing when it ends and the driver closes it at once.
        await new Promise<void>((resolve, reject) => stream.write(chunk, (error) => (error ? reject(error) : resolve())));
      }
    } catch (error) {
      stream.destroy(error as Error);
      throw lost === undefined ? error : this.classified(lost);
    }
    stream.end();
    // The driver refuses any statement until it has closed the stream, which it does in `end`'s own turn.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (lost !== undefined) throw this.classified(lost);
    try {
      await this.sql.unsafe("SELECT 1", [], options);
    } catch (error) {
      const classified = this.classified(error);
      if (classified.details.sqlstate !== "25P02") throw classified;
      throw new UmbraError(
        "database-error",
        `PostgreSQL refused the data of ${copyCommand(text)}; the server's log names why`,
        { sqlstate: "25P02", reason: "copy-refused" },
        { cause: error },
      );
    }
  }

  /** Refuses a statement once the session ended or was lost: the driver would open a new connection for it. */
  private checkUsable(): void {
    if (this.state === "ended") throw handleClosed("database");
    if (this.state === "lost") {
      throw new UmbraError("connection-lost", `the ${this.role} connection to PostgreSQL was lost`, {
        connection: this.role,
        cause: "lost-earlier",
      });
    }
  }

  /** A driver error as an {@link UmbraError}; a lost connection marks the session lost. */
  private classified(error: unknown): UmbraError {
    if (this.ended) return handleClosed("database");
    if (error instanceof UmbraError) return error;
    const classified = classifyDriverError(error, this.role);
    if (classified.code === "connection-lost") this.state = "lost";
    return classified;
  }

  /**
   * Sends a text to the server unless the session ended or was lost; a driver error as an {@link UmbraError}. A
   * statement that may change a table's columns counts as a schema change ({@link SchemaChanges}) once it settled: one
   * whose command tag says so, a writer's `ROLLBACK`, and a migration's `script` whatever it ran.
   *
   * A marked statement without parameters (`marked`: handed over as a `RepeatedStatement`) is named only when no other
   * statement of this session is unsettled. Every statement sent before it then settled, so a schema change among them
   * is counted before `prepares` looks, and no named execution of the text is unanswered: the driver learns a prepared
   * statement only from the server's answer, and would give a second execution sent before it a new name, which the
   * server keeps for the session's life. Asked for beside others (a caller sending several at once on one handle), it
   * runs unnamed, in its place in the order. UmbraDB's own code awaits each statement on a handle before the next, so
   * its marked statements run named.
   *
   * While such a named execution is unanswered, nothing else is sent on the session: a statement asked for meanwhile
   * waits for it, and the waiting ones are then sent in the order they were asked for. The driver answers some
   * failures of a statement it holds prepared by sending it again under a new name, behind whatever was sent meanwhile
   * (`retry`, `postgres` 3.4.9 `connection.js`: `cached plan must not change result type`, a statement the server no
   * longer has). With nothing sent behind the first sending, the second follows the failure at once, inside the
   * transaction the failure aborted (every statement of a handle runs inside a read's or the writer's transaction):
   * the server refuses it and keeps no statement of it, and the driver reports the first failure, which retires the
   * text here. A statement sent behind the first sending could end the aborted state (`ROLLBACK TO SAVEPOINT`); the
   * second sending would then be answered after it, as a success, with rows the first never saw, and with a second
   * statement kept on the server. A statement that waited is refused, not sent, when the session ended or was lost
   * meanwhile: the driver would open a new connection for it, outside the transaction. Nothing waits behind a text
   * with parameters: that path is as it was.
   */
  private async send(
    text: string,
    args: readonly (string | null)[],
    simple: boolean,
    script = false,
    marked = false,
  ): Promise<unknown> {
    const alone = this.unsettled === 0;
    this.unsettled += 1;
    let schemaChange = false;
    let answered: (() => void) | undefined;
    try {
      if (this.named !== undefined) await this.named;
      this.checkUsable();
      schemaChange = script;
      try {
        const prepare = !simple && (args.length > 0 || (alone && marked)) && this.prepares(text);
        const namedAlone = prepare && args.length === 0;
        if (namedAlone) this.named = new Promise((resolve) => void (answered = resolve));
        // `simple` is a runtime option of `unsafe` the driver's types do not declare (`postgres` 3.4.9 `index.js`).
        const options = { simple, prepare } as unknown as postgres.UnsafeQueryOptions;
        const sent = performance.now();
        try {
          const result = await this.sql.unsafe(text, args as string[], options).raw();
          const command = (result as { command?: string }).command ?? "";
          schemaChange ||= SCHEMA_CHANGE.test(command) || (this.role === "writer" && command === "ROLLBACK");
          return result;
        } catch (error) {
          // A marked statement whose named execution failed is retired. The server may keep the statement that
          // failed, and after some failures the driver forgets it (`retry`), so a later named execution would get a
          // new name. Retired, the text is never named again on this session, and leaves at most one statement on
          // the server.
          if (namedAlone) {
            this.preparedTexts.delete(text);
            this.retiredTexts.add(text);
          }
          throw error;
        } finally {
          // Answered or failed (a timeout, a lost connection), the statement took this time of the session.
          traceStatement(text, performance.now() - sent);
        }
      } catch (error) {
        if (this.ended) throw handleClosed("database");
        const classified = classifyDriverError(error, this.role);
        if (classified.code === "connection-lost") this.state = "lost";
        throw classified;
      }
    } finally {
      if (schemaChange) this.schemaChanges.count += 1;
      this.unsettled -= 1;
      answered?.();
      if (this.unsettled === 0) this.named = undefined;
    }
  }

  /**
   * Ends the session's connection; later statements fail with `handle-closed`. The driver sends `Terminate` once the
   * statement in flight, if any, has answered, and closes the socket outright only after {@link END_GRACE_SECONDS}:
   * a socket it closes outright, before the server read `Terminate`, is a session PostgreSQL counts as abandoned.
   */
  async end(): Promise<void> {
    this.state = "ended";
    await this.sql.end({ timeout: END_GRACE_SECONDS }).catch(() => undefined);
  }
}

/** How every read's transaction starts. */
const READ_BEGIN = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

/**
 * Sets a bounded read's two timeouts for its transaction only (`set_config(…, true)`), the timeout in milliseconds as
 * its one bound parameter, so they end with the read's `ROLLBACK`.
 */
const READ_TIMEOUTS =
  "SELECT set_config('statement_timeout', $1, true), set_config('idle_in_transaction_session_timeout', $1, true)";

/** Sets a bounded transaction's statement timeout, for it only. */
const WRITE_TIMEOUT = "SELECT set_config('statement_timeout', $1, true)";

/**
 * A read bounded by the read option, on its session. Its transaction starts with `statement_timeout` and
 * `idle_in_transaction_session_timeout` set to the timeout (right after its `BEGIN`, for that transaction only, so they
 * end with the read's `ROLLBACK` and the session returns to the pool with its zeros). The server cancels a statement that runs that
 * long (`57014`; the session stays usable), and ends the session once the read has been idle in its transaction that
 * long — which never reaches the caller as an error: `postgres` 3.4.9 drops a server error that arrives while no
 * statement is pending (`connection.js`, `ErrorResponse`), and the session is merely lost (`onclose`). So the read tells
 * that one by its own clock: once it has been idle since its last statement settled for its timeout, the server has
 * ended its session (its idle time started first, when it sent the last answer), and the read is over: its next
 * statement, and the read itself when the body settles, fail with `query-timeout` (its `ROLLBACK` then finds the
 * session lost, and the pool drops it). Once a timeout ended the read, every later statement — and one still running
 * with the cancelled one — and the read itself fail with that error, also when the body caught it. A statement cannot
 * stay in flight for the timeout (`statement_timeout` cancels it first), so the clock never counts one as idle time.
 *
 * In a bounded read every `57014` is taken for its timeout (a `pg_cancel_backend` too: the server's message is the only
 * difference, and it is translated). A statement sent in the instant between the server ending an idle session and the
 * read's own clock reaching the timeout can find the session lost first: `connection-lost`.
 */
class BoundedRead {
  /** When the read's last statement settled (its `BEGIN` first); undefined while a statement of it is in flight. */
  private idleSince: number | undefined;
  /** The timeout that ended the read, once one did. */
  private ended: UmbraError | undefined;

  constructor(
    private readonly session: Session,
    private readonly timeoutMs: number,
  ) {}

  /** Starts the read's transaction with its two timeouts. */
  async begin(): Promise<void> {
    await this.session.run(READ_BEGIN, [], true);
    await this.session.run(READ_TIMEOUTS, [String(this.timeoutMs)]);
    this.idleSince = performance.now();
  }

  /** Runs one statement of the read, unless a timeout ended the read. */
  async run(text: Statement, params?: readonly unknown[]): Promise<Outcome> {
    this.check();
    this.idleSince = undefined;
    try {
      return await this.session.run(text, params);
    } catch (error) {
      // A cancel by the read's statement_timeout ends the read; an error after that is the timeout's; any other passes.
      if (this.ended === undefined && error instanceof UmbraError && error.details.sqlstate === "57014") {
        this.ended = queryTimeout(this.timeoutMs, "statement_timeout", error);
      }
      throw this.ended ?? error;
    } finally {
      this.idleSince = performance.now();
    }
  }

  /** Throws the timeout that ended the read, if one did — also by the read having been idle for it until now. */
  check(): void {
    if (this.ended === undefined && this.idleSince !== undefined && performance.now() - this.idleSince >= this.timeoutMs) {
      this.ended = queryTimeout(this.timeoutMs, "idle_in_transaction_session_timeout");
    }
    if (this.ended !== undefined) throw this.ended;
  }
}

/** The read pool: up to `size` sessions, reused while usable. */
class ReadPool {
  private readonly idle: Session[] = [];
  private readonly all = new Set<Session>();
  private readonly waiting: { resolve: (session: Session) => void; reject: (error: unknown) => void }[] = [];
  private closed = false;

  constructor(
    private readonly size: number,
    private readonly open: () => Session,
  ) {}

  async acquire(): Promise<Session> {
    if (this.closed) throw handleClosed("database");
    for (let session = this.idle.pop(); session !== undefined; session = this.idle.pop()) {
      if (session.usable) return session;
      this.drop(session);
    }
    if (this.all.size < this.size) return this.add();
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  release(session: Session): void {
    const usable = session.usable && !this.closed;
    if (!usable) this.drop(session);
    const waiter = this.waiting.shift();
    if (waiter === undefined) {
      if (usable) this.idle.push(session);
    } else {
      waiter.resolve(usable ? session : this.add());
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const waiter of this.waiting.splice(0)) waiter.reject(handleClosed("database"));
    this.idle.length = 0;
    await Promise.all([...this.all].map((session) => session.end()));
    this.all.clear();
  }

  private add(): Session {
    const session = this.open();
    this.all.add(session);
    return session;
  }

  private drop(session: Session): void {
    this.all.delete(session);
    void session.end();
  }
}

/**
 * The writer: one session, transactions one at a time. Each session takes the writer lock when it opens; the first also
 * runs the durability probe (see the module comment).
 */
class Writer {
  private session: Session | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** The first probe's warnings, once a session held the lock and passed the probe. */
  private started: readonly DurabilityWarning[] | undefined;
  /** Set when a new session found the lock taken: this writer never writes again. */
  private lost: UmbraError | undefined;
  /** How many sessions took the writer lock: the number of the last one ({@link writerSession}). */
  private sessions = 0;
  /** The session that took the writer lock last. */
  private held: Session | undefined;

  constructor(
    private readonly open: () => Session,
    private readonly fullPageWritesOffAllowed: boolean,
  ) {}

  transaction<T>(body: (tx: Transaction) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    return this.enqueue(() => this.run(body, options.statementTimeoutMs));
  }

  /** Opens the writer's session now, if it has none: the lock, and the first time the probe. */
  start(): Promise<readonly DurabilityWarning[]> {
    return this.enqueue(async () => {
      await this.ready();
      return this.started!;
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.session?.end();
  }

  /** The number of the session holding the writer lock while it is usable; null otherwise (see `Database`). */
  writerSession(): number | null {
    const usable = !this.closed && this.session !== undefined && this.session.usable;
    return usable && this.held === this.session ? this.sessions : null;
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The writer's session, holding the writer lock: the current one while usable, else a new one. */
  private async ready(): Promise<Session> {
    if (this.closed) throw handleClosed("database");
    if (this.lost !== undefined) throw this.lost;
    if (this.session !== undefined && this.session.usable) return this.session;
    void this.session?.end();
    const session = this.open();
    this.session = session;
    const statements: WriterSession = { query: async (sql, params) => (await session.run(sql, params)).rows };
    try {
      if (this.started === undefined) {
        await takeWriterLock(statements, "first");
        this.started = await probeDurability(statements, { fullPageWritesOffAllowed: this.fullPageWritesOffAllowed });
      } else {
        await takeWriterLock(statements, "again");
      }
      this.sessions += 1;
      this.held = session;
    } catch (error) {
      // A session without the lock, or whose server the probe refused, is never used: ending it releases what it took.
      this.session = undefined;
      await session.end();
      if (error instanceof UmbraError && error.code === "writer-lock-lost") this.lost = error;
      throw error;
    }
    return session;
  }

  private async run<T>(body: (tx: Transaction) => Promise<T>, timeoutMs: number | undefined): Promise<T> {
    const session = await this.ready();
    await session.run("BEGIN", [], true);
    let ended = false;
    const statement = async (sql: Statement, params: unknown[] | undefined) => {
      if (ended) throw handleClosed("transaction");
      try {
        return await session.run(sql, params);
      } catch (error) {
        if (timeoutMs === undefined || !(error instanceof UmbraError) || error.details.sqlstate !== "57014") throw error;
        throw writeTimeout(timeoutMs, "statement_timeout", error);
      }
    };
    const tx: Transaction = {
      query: async (sql, params) => (await statement(sql, params)).rows,
      execute: async (sql, params) => (await statement(sql, params)).count,
    };
    allowMultiStatement(tx, async (sql) => {
      if (ended) throw handleClosed("transaction");
      await session.script(sql);
    });
    allowCopyIn(tx, async (sql, chunks) => {
      if (ended) throw handleClosed("transaction");
      await session.copyIn(sql, chunks);
    });
    let result: T;
    try {
      if (timeoutMs !== undefined) await session.run(WRITE_TIMEOUT, [String(timeoutMs)]);
      result = await body(tx);
    } catch (error) {
      ended = true;
      await rollBack(session);
      throw error;
    }
    ended = true;
    const commit = await session.run("COMMIT", [], true);
    // PostgreSQL answers COMMIT with ROLLBACK when a failed statement aborted the transaction.
    if (commit.command !== "COMMIT") throw commitRolledBack();
    return result;
  }
}

/** Rolls back a session's open transaction; a session that cannot is ended, never reused in an unknown state. */
async function rollBack(session: Session): Promise<void> {
  if (!session.usable) return;
  try {
    await session.run("ROLLBACK", [], true);
  } catch {
    await session.end();
  }
}

/** Opens the PostgreSQL backend on the database `options.connection` names. No connection is made until it is needed. */
export function openPostgres(options: PostgresOptions): Database {
  const readConnections = options.readConnections ?? 10;
  if (!Number.isSafeInteger(readConnections) || readConnections < 1) {
    const message = `readConnections must be a positive integer, not ${readConnections}`;
    throw new UmbraError("invalid-configuration", message, { parameter: "readConnections" });
  }
  const connection = (options.driverOptions ?? driverConnectionOptions)(options.connection);
  const schemaChanges = schemaChangesOf(connection);
  const preparedLimit = options.preparedStatements === false ? 0 : PREPARED_TEXTS;
  const session = (role: Role) => () =>
    new Session(connection, role, options.connectTimeoutSeconds, schemaChanges, preparedLimit);
  const writer = new Writer(session("writer"), options.fullPageWritesOffAllowed ?? false);
  const pool = new ReadPool(readConnections, session("reader"));
  let closed = false;

  const database: Database = {
    async read<T>(body: (read: ReadHandle) => Promise<T>, readOptions?: ReadOptions): Promise<T> {
      const timeoutMs = readTimeoutMs(readOptions);
      if (closed) throw handleClosed("database");
      const reader = await pool.acquire();
      const bound = timeoutMs === undefined ? undefined : new BoundedRead(reader, timeoutMs);
      let open = true;
      try {
        if (bound === undefined) await reader.run(READ_BEGIN, [], true);
        else await bound.begin();
        const query = async (sql: Statement, params?: unknown[]): Promise<Row[]> => {
          if (!open) throw handleClosed("read");
          return (await (bound ?? reader).run(sql, params)).rows;
        };
        let result: T;
        try {
          const height = await options.committedHeight({ query });
          result = await body({ height, query });
        } catch (error) {
          bound?.check();
          throw error;
        }
        bound?.check();
        return result;
      } finally {
        open = false;
        await rollBack(reader);
        pool.release(reader);
      }
    },
    transaction<T>(body: (tx: Transaction) => Promise<T>, transactionOptions?: TransactionOptions): Promise<T> {
      if (closed) return Promise.reject(handleClosed("database"));
      return writer.transaction(body, transactionOptions);
    },
    writerSession: () => (closed ? null : writer.writerSession()),
    async close(): Promise<void> {
      closed = true;
      await Promise.all([writer.close(), pool.close()]);
    },
  };
  // A closed database's writer refuses with `handle-closed` itself (`close` closes it first).
  allowWriterStart(database, async () => ({ durabilityWarnings: await writer.start() }));
  return database;
}
