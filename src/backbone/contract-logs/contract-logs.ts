/**
 * The item `contract-logs`: the MIP-0002 events of a block, that is, the contract logs of the applied segments, as the
 * ledger emits them. `core-contract-logs` gives it, from `core-ledger-state`'s `vm-logs` when that module runs,
 * else from the transcripts, without state. Read from the transcripts, a log site whose log is not known from the
 * transcript and the chain alone is an **unresolved site** instead of a log.
 *
 * **Its schema.** The item is declared in its own schema, `contract_logs` (the item's name with `-` replaced by `_`),
 * with its migrations (`CONTRACT_LOGS_MIGRATIONS`, in `./sql.ts`). The database API records them under the item's name
 * and runs them once, under the item's role `umbradb_i_contract_logs`, which the module writes under.
 *
 * **The `block` item** ({@link ContractLogsBlock}) holds the block's logs and its unresolved sites, each a frozen array
 * in emission order. Both are numbered by one count in the block from 0 (`index`): every log site of an applied part
 * that gives a log or is unresolved takes the next number; a site that gives no log (a literal over the emitted-log
 * bound, or a fallible site of a partial success read from the transcripts) takes none. The module puts the item at
 * `on-compute`, so a module requiring `contract-logs` can read it from `on-compute` on: the logs with
 * {@link contractLogsItemOf}, the sites with {@link unresolvedLogSitesOf}.
 *
 * **The tables** and every statement are in `./sql.ts`: `logs`, and `unresolved`, which only the transcript reading
 * writes.
 *
 * Ledger v8 has no MIP-0002 events, so no v8 block has a row in either.
 */

import type { BlockWriteHandle } from "../../db/api.js";
import type { LogEventType } from "../../ledger/types.js";
import type { BlockContext, ItemDeclaration } from "../../modules/declaration.js";
import {
  CONTRACT_LOGS_MIGRATIONS,
  CONTRACT_LOGS_SCHEMA,
  insertLogRows,
  insertUnresolvedRows,
  type UnresolvedReason,
} from "./sql.js";

/** The item `core-contract-logs` gives. */
export const CONTRACT_LOGS_ITEM = "contract-logs";

/** A MIP-0002 event of a block: a contract log of an applied segment. */
export interface ContractLog {
  /** The index of its transaction in the block, in `block-parsed`'s order. */
  readonly transaction: number;
  /** Its number in the block, in emission order, from 0 (see the module comment). */
  readonly index: number;
  /** The contract that logged it (32 bytes). */
  readonly address: Uint8Array;
  /** The entry point of the call that logged it, as bytes. */
  readonly entryPoint: Uint8Array;
  /** The logical segment of the ledger's event source (`ledger/src/events.rs` `EventSource`): 0 for every contract log. */
  readonly logicalSegment: number;
  /** The physical segment of that source: the segment of the intent whose call logged it. */
  readonly physicalSegment: number;
  /** The MIP-0002 version (a `u32`). */
  readonly version: number;
  readonly eventType: LogEventType;
  /** The logged data in the ledger's tagged serialization. */
  readonly data: Uint8Array;
}

/**
 * A log site the transcript reading cannot read exactly (only without `core-ledger-state`): a `log` op of a call's
 * transcript whose log, if any, is not known from the transcript and the chain alone. It is never a log, and nothing is
 * guessed for it.
 */
export interface UnresolvedLogSite {
  /** The index of its transaction in the block, in `block-parsed`'s order. */
  readonly transaction: number;
  /** Its number in the block, from 0, counted with the logs (see the module comment). */
  readonly index: number;
  /** The called contract (32 bytes). */
  readonly address: Uint8Array;
  /** The call's entry point, as bytes. */
  readonly entryPoint: Uint8Array;
  readonly reason: UnresolvedReason;
  /** The segment of the call's intent. */
  readonly segment: number;
  /** True for a site of the call's fallible transcript. */
  readonly fallible: boolean;
  /** The call's place among its intent's actions. */
  readonly call: number;
  /** The `log` op's place in the transcript's program. */
  readonly op: number;
}

/** The `block` item: a block's logs and its unresolved log sites (see the module comment). */
export interface ContractLogsBlock {
  readonly logs: readonly ContractLog[];
  /** None when the logs come from `vm-logs`. */
  readonly unresolved: readonly UnresolvedLogSite[];
}

/** The `table` and `block` declaration of the item (see the module comment): append-only, in the item's schema. */
export function contractLogsItem(): ItemDeclaration {
  return {
    name: CONTRACT_LOGS_ITEM,
    lifetimes: ["block", "table"],
    table: { schema: CONTRACT_LOGS_SCHEMA, tables: ["logs", "unresolved"], kind: "append-only" },
  };
}

/** The migrations as a declaration takes them: new objects, the same ids and SQL. */
export function contractLogsMigrations(): { id: string; sql: string }[] {
  return CONTRACT_LOGS_MIGRATIONS.map(({ id, sql }) => ({ id, sql }));
}

/** The `block` item of `logs` and `unresolved`, frozen through, as the module puts it. */
export function contractLogsBlock(logs: readonly ContractLog[], unresolved: readonly UnresolvedLogSite[] = []): ContractLogsBlock {
  return Object.freeze({
    logs: Object.freeze(logs.map((log) => Object.freeze({ ...log }))),
    unresolved: Object.freeze(unresolved.map((site) => Object.freeze({ ...site }))),
  });
}

/** The `contract-logs` item of `b`; throws a `TypeError` naming `module` when it has none. */
function blockItemOf(b: BlockContext, module: string): ContractLogsBlock {
  const item = b.items.get(CONTRACT_LOGS_ITEM) as Partial<ContractLogsBlock> | undefined;
  if (item === undefined || item === null || !Array.isArray(item.logs) || !Array.isArray(item.unresolved)) {
    throw new TypeError(
      `the block at height ${b.height} has no contract-logs item ${module} can read: its provider puts it before ` +
        "on-db-write (core-contract-logs at on-compute)",
    );
  }
  return item as ContractLogsBlock;
}

/** The logs of `b`'s `contract-logs` item; throws a `TypeError` naming `module` when it has none. */
export function contractLogsItemOf(b: BlockContext, module: string): readonly ContractLog[] {
  return blockItemOf(b, module).logs;
}

/**
 * The unresolved log sites of `b`'s `contract-logs` item; throws a `TypeError` naming `module` when it has none.
 */
export function unresolvedLogSitesOf(b: BlockContext, module: string): readonly UnresolvedLogSite[] {
  return blockItemOf(b, module).unresolved;
}

/** Writes `logs`, block `height`'s, as rows of `contract_logs.logs`, in one statement; none for no logs. */
export async function writeLogRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  logs: readonly ContractLog[],
): Promise<void> {
  if (logs.length === 0) return;
  await insertLogRows(w, height, logs);
}

/**
 * Writes `sites`, block `height`'s unresolved log sites, as rows of `contract_logs.unresolved`, in one statement; none
 * for no sites.
 */
export async function writeUnresolvedRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  sites: readonly UnresolvedLogSite[],
): Promise<void> {
  if (sites.length === 0) return;
  await insertUnresolvedRows(w, height, sites);
}
