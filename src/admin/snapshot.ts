/**
 * The snapshot the runner publishes to the admin worker. On the main thread, {@link snapshotOf} encodes for JSON the
 * runner's `status()` (its states, readiness, conditions and reason, of which it is the one source) and what else the
 * runner knows for `/status`:
 * - heights as decimal text, since JSON has no `bigint`;
 * - the conditions as the runner raised them;
 * - the reason as a sanitized error (`./errors.ts`), never `ended`, which holds the raw error;
 * - the wall-clock time of the last commit as RFC 3339 UTC text ({@link utcText});
 * - the node as the core sees it: its best head, connection state and queue depth, as the process reports them
 *   ({@link NodeFacts});
 * - every part of the database, with its tables' digest rows.
 *
 * A field that nothing reports a value for yet is null. The configuration's part is already redacted
 * (`./redaction.ts`).
 *
 * The result is plain, frozen, structured-clone data: it crosses to the worker as one message, and the worker answers
 * each request from one snapshot. The uptime is not in it: `/status` computes it at each request from
 * {@link AdminSnapshot.startedNs}.
 */

import type { PlainData, PlainObject } from "../config/plain-data.js";
import { CORE_SCHEMA } from "../config/core-settings.js";
import type { Redactor } from "../config/redact.js";
import type { NodeConnection } from "../node/client.js";
import type { NodeCallCounts } from "../node/counts.js";
import type { ProcessStatus } from "../runner/process.js";
import { sanitizedError } from "./errors.js";
import type {
  AdminSnapshot,
  ConfigSnapshot,
  LedgerStatus,
  ModuleStatus,
  NodeBatches,
  NodeStatus,
  StatusSnapshot,
} from "./types.js";

/**
 * The default liveness timeout (30 s), read from the `core` schema: the snapshot's before the configuration's.
 */
export const DEFAULT_LIVENESS_TIMEOUT_MS: number = CORE_SCHEMA.shape.livenessTimeoutMs.parse(undefined);

/** The default `tipCap` (600), read from the `core` schema: the snapshot's before the configuration's. */
export const DEFAULT_TIP_CAP: number = CORE_SCHEMA.shape.tipCap.parse(undefined);

/** `value` for JSON: every `bigint` as decimal text, at any depth; `undefined` as null; frozen. */
export function jsonReady(value: unknown): PlainData {
  if (typeof value === "bigint") return value.toString();
  if (value === undefined) return null;
  if (Array.isArray(value)) return Object.freeze(value.map(jsonReady));
  if (typeof value === "object" && value !== null) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, jsonReady(inner)])));
  }
  return value as PlainData;
}

/**
 * A wall-clock time (milliseconds since the epoch) as RFC 3339 UTC text, the form UmbraDB writes every time it
 * represents: `2025-05-21T14:30:00Z`, with the fraction only when it has one and without its trailing zeros
 * (`…:00.12Z`), as a `timestamptz` reads back.
 */
export function utcText(ms: number): string {
  return new Date(ms).toISOString().replace(/\.?0*Z$/, "Z");
}

/** A height as decimal text, or null. */
const height = (value: bigint | null): string | null => (value === null ? null : value.toString());

/** Bytes as `0x`-prefixed lowercase hex. */
const hex = (bytes: Uint8Array): string => `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/**
 * One table of a part, by schema and name. It is named apart from the `deterministic_postgresql` component's
 * `TableName`, since no name of the component is declared elsewhere in `src/`.
 */
export interface PartTable {
  readonly schema: string;
  readonly table: string;
}

/** What the snapshot shows of one part of the database besides its digests (see {@link ModuleStatus}). */
export interface ModuleFacts {
  readonly id: string;
  readonly version: string;
  readonly origin: ModuleStatus["origin"];
  readonly start: bigint | null;
  readonly stop: bigint | null;
  readonly tables: readonly PartTable[];
}

/** One row of `core_digest.tables`. */
export interface DigestRow extends PartTable {
  readonly height: bigint;
  readonly digest: Uint8Array;
}

/** The key of a table in a digest map. */
export const tableKey = ({ schema, table }: PartTable): string => JSON.stringify([schema, table]);

/**
 * What the process knows of its node besides `status()`: the best head the node announced last and the best-block
 * queue's length, as its block source reports them (`BlockSource.nodeView`), and its node client's connection state.
 * Each is null when the process cannot tell (no node source, no client yet).
 */
export interface NodeFacts {
  readonly bestHead: bigint | null;
  readonly connection: NodeConnection | null;
  readonly queueDepth: number | null;
  /** The node client's counts per method (`src/node/counts.ts`). */
  readonly calls: NodeCallCounts | null;
  /** The last height whose ledger root matched the node's (`SourceNodeView.lastRootMatch`); null before any. */
  readonly lastRootMatch?: bigint | null;
  /** The node client's frames sent and whether the current connection refused batches; null (or absent) before it. */
  readonly batches?: NodeBatches | null;
}

/** What a snapshot holds besides `status()`. */
export interface SnapshotFacts {
  /** The process's liveness timeout (`livenessTimeoutMs`). */
  readonly livenessTimeoutMs: number;
  /** The process's readiness lag (`readinessLag`), null when none is set. */
  readonly readinessLag: number | null;
  /** The configuration's redaction, for the reason's details; null shows none. */
  readonly redactor: Redactor | null;
  /** The configuration as it may be shown. */
  readonly config: ConfigSnapshot;
  /** When the process started: `process.hrtime.bigint()`. */
  readonly startedNs: bigint;
  /** Whether the configuration is validated: the node is shown from then on. */
  readonly configured: boolean;
  /** The process revision's `tipCap`. */
  readonly tipCap: number;
  /** When the last height committed, wall-clock milliseconds; null before any commit. */
  readonly lastCommitMs: number | null;
  /** Every part of the database, in startup order; null until startup resolved them. */
  readonly modules: readonly ModuleFacts[] | null;
  /** `core_digest.tables` as last read, by {@link tableKey}. */
  readonly digests: ReadonlyMap<string, DigestRow>;
  /** The node besides `status()`; the four null unless given. */
  readonly node?: NodeFacts;
}

/** The ledger as the core sees it: its last matched root check, or null before any (and without `core-ledger-state`). */
function ledgerOf(node: NodeFacts | undefined): LedgerStatus | null {
  const last = node?.lastRootMatch ?? null;
  return last === null ? null : Object.freeze({ lastRootMatch: last.toString() });
}

/** The node as the core sees it (see {@link NodeStatus}): `status()`'s, and `node`'s four facts. */
function nodeOf(status: ProcessStatus, tipCap: number, node: NodeFacts | undefined): NodeStatus {
  const retrying = status.conditions.find((condition) => condition.code === "node-retrying") as
    | { readonly attempts: number }
    | undefined;
  return Object.freeze({
    finalizedHead: height(status.head),
    bestHead: height(node?.bestHead ?? null),
    connection: node?.connection ?? null,
    retries: retrying?.attempts ?? 0,
    queueDepth: node?.queueDepth ?? null,
    tipCap,
    finalityStall: status.conditions.some((condition) => (condition.code as string) === "finality-stall"),
    calls: node?.calls ?? null,
    batches: node?.batches ?? null,
  });
}

/** The parts of the database with their digests and whether the cursor reached their stop. */
function modulesOf(modules: readonly ModuleFacts[], digests: ReadonlyMap<string, DigestRow>, cursor: bigint | null): ModuleStatus[] {
  return modules.map((part) =>
    Object.freeze({
      id: part.id,
      version: part.version,
      origin: part.origin,
      start: height(part.start),
      stop: height(part.stop),
      stopped: part.stop !== null && cursor !== null && cursor >= part.stop,
      tables: Object.freeze(
        part.tables.map((table) => {
          const row = digests.get(tableKey(table));
          return Object.freeze({
            schema: table.schema,
            table: table.table,
            height: row === undefined ? null : row.height.toString(),
            digest: row === undefined ? null : hex(row.digest),
          });
        }),
      ),
    }),
  );
}

/** The snapshot of `status` (see the module comment). */
export function snapshotOf(status: ProcessStatus, facts: SnapshotFacts): AdminSnapshot {
  const { ended, reason } = status;
  const error = ended !== null && (ended.kind === "refused" || ended.kind === "failed") ? ended.error : undefined;
  // Until the configuration is validated, the node is not shown.
  const core = facts.configured;
  const shown: StatusSnapshot = {
    state: status.state,
    ready: status.ready,
    conditions: Object.freeze(status.conditions.map((condition) => jsonReady(condition) as PlainObject)),
    cursor: height(status.cursor),
    head: height(status.head),
    lag: height(status.lag),
    reason: reason === null ? null : sanitizedError(reason, error, facts.redactor),
    lastCommitAt: facts.lastCommitMs === null ? null : utcText(facts.lastCommitMs),
    node: core ? nodeOf(status, facts.tipCap, facts.node) : null,
    modules: facts.modules === null ? null : Object.freeze(modulesOf(facts.modules, facts.digests, status.cursor)),
    ledger: core ? ledgerOf(facts.node) : null,
  };
  return Object.freeze({
    livenessTimeoutMs: facts.livenessTimeoutMs,
    readinessLag: facts.readinessLag,
    startedNs: facts.startedNs.toString(),
    status: Object.freeze(shown),
    config: facts.config,
  });
}
