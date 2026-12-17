/**
 * The SQL of the shared item `contract-logs` (`./contract-logs.ts`): its schema and tables, its migrations, and the
 * statements its providers write each block's logs and unresolved log sites with.
 *
 * **The tables**, both append-only, are keyed by `(height, tx_index, log_index)`, where
 * `log_index` is the number of the log site in the block (`./contract-logs.ts`):
 * - `contract_logs.logs` (migration `001`): one row per log. Each row holds the contract's address, the entry point,
 *   the logical segment, the log's version and event type, and its data in the ledger's tagged serialization.
 *   Migration `003` adds the physical segment, the segment of the intent whose call logged it: null on a row written
 *   before the migration, which nothing stored gives it to.
 * - `contract_logs.unresolved` (migration `002`): one row per unresolved log site, which only `core-contract-logs-fast`
 *   writes. Each row holds the contract's address, the entry point, the reason, and where the site is in its
 *   transaction: its intent's segment, whether it is in the fallible section, the call's place among the intent's
 *   actions and the `log` op's place in the transcript's program.
 */

import { checkedPositions } from "../positions.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { LogEventType } from "../../ledger/types.js";
import type { ContractLog, UnresolvedLogSite } from "./contract-logs.js";

/** Its schema: the item's name with `-` replaced by `_`, as for every shared item. */
export const CONTRACT_LOGS_SCHEMA = "contract_logs";

/** Its table: one row per log. */
export const LOGS_TABLE = "contract_logs.logs";

/**
 * This is only for core-contract-logs-fast.
 *
 * Its table of unresolved log sites: one row per site `core-contract-logs-fast` cannot read exactly.
 */
export const UNRESOLVED_TABLE = "contract_logs.unresolved";

/** The event types of a MIP-0002 log, as the ledger names them. */
export const LOG_EVENT_TYPES: readonly LogEventType[] = Object.freeze([
  "ShieldedSpend",
  "ShieldedReceive",
  "ShieldedMint",
  "ShieldedBurn",
  "UnshieldedSpend",
  "UnshieldedReceive",
  "UnshieldedMint",
  "UnshieldedBurn",
  "Paused",
  "Unpaused",
  "Misc",
] as const);

/**
 * This is only for core-contract-logs-fast.
 *
 * Why a log site is unresolved (`./contract-logs.ts`):
 * - `not-a-literal`: the value it logs is not a literal the transcript pushes right before it (read from the
 *   contract's state, or computed);
 * - `conditional`: a branch or jump before it may skip it or its push;
 * - `partial-transaction`: it is in a fallible segment of a partially successful transaction, and the chain does not
 *   say which fallible segments failed.
 */
export const UNRESOLVED_REASONS = Object.freeze(["not-a-literal", "conditional", "partial-transaction"] as const);

/**
 * This is only for core-contract-logs-fast.
 *
 * One of {@link UNRESOLVED_REASONS}.
 */
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number];

const types = LOG_EVENT_TYPES.map((type) => `'${type}'`).join(", ");
const reasons = UNRESOLVED_REASONS.map((reason) => `'${reason}'`).join(", ");

/**
 * The item's migrations, the same for both providers. They are recorded under the item's name, applied once and never
 * changed; `002` and `003` are applied at the next start of a database that has the earlier ones only.
 */
export const CONTRACT_LOGS_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${LOGS_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  log_index integer NOT NULL CHECK (log_index >= 0),
  contract_address bytea NOT NULL CHECK (octet_length(contract_address) = 32),
  entry_point bytea NOT NULL,
  logical_segment integer NOT NULL CHECK (logical_segment >= 0),
  log_version bigint NOT NULL CHECK (log_version >= 0 AND log_version <= 4294967295),
  event_type text NOT NULL CHECK (event_type IN (${types})),
  data bytea NOT NULL,
  PRIMARY KEY (height, tx_index, log_index)
);`,
  },
  /** This is only for core-contract-logs-fast */
  {
    id: "002",
    sql: `CREATE TABLE ${UNRESOLVED_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  log_index integer NOT NULL CHECK (log_index >= 0),
  contract_address bytea NOT NULL CHECK (octet_length(contract_address) = 32),
  entry_point bytea NOT NULL,
  reason text NOT NULL CHECK (reason IN (${reasons})),
  segment integer NOT NULL CHECK (segment >= 0 AND segment <= 65535),
  fallible boolean NOT NULL,
  call_index bigint NOT NULL CHECK (call_index >= 0),
  op_index bigint NOT NULL CHECK (op_index >= 0),
  PRIMARY KEY (height, tx_index, log_index)
);`,
  },
  {
    id: "003",
    sql: `ALTER TABLE ${LOGS_TABLE}
  ADD COLUMN physical_segment integer CHECK (physical_segment >= 0 AND physical_segment <= 65535);`,
  },
]);

const INSERT_SQL = `INSERT INTO ${LOGS_TABLE} (height, tx_index, log_index, contract_address, entry_point, logical_segment,
  log_version, event_type, data, physical_segment)
  SELECT $1::bigint, l.tx_index, l.log_index, l.contract_address, l.entry_point, l.logical_segment, l.log_version,
    l.event_type, l.data, l.physical_segment
  FROM unnest($2::integer[], $3::integer[], $4::bytea[], $5::bytea[], $6::integer[], $7::bigint[], $8::text[], $9::bytea[],
    $10::integer[])
    AS l (tx_index, log_index, contract_address, entry_point, logical_segment, log_version, event_type, data,
      physical_segment)`;

/** Inserts `logs`, block `height`'s, as rows of the logs table, in one statement. */
export async function insertLogRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  logs: readonly ContractLog[],
): Promise<void> {
  await w.execute(INSERT_SQL, [
    height,
    checkedPositions(`${LOGS_TABLE}.tx_index`, logs.map((log) => log.transaction)),
    checkedPositions(`${LOGS_TABLE}.log_index`, logs.map((log) => log.index)),
    logs.map((log) => log.address),
    logs.map((log) => log.entryPoint),
    logs.map((log) => log.logicalSegment),
    logs.map((log) => BigInt(log.version)),
    logs.map((log) => log.eventType),
    logs.map((log) => log.data),
    logs.map((log) => log.physicalSegment),
  ]);
}

/** This is only for core-contract-logs-fast */
const INSERT_UNRESOLVED_SQL = `INSERT INTO ${UNRESOLVED_TABLE} (height, tx_index, log_index, contract_address, entry_point,
  reason, segment, fallible, call_index, op_index)
  SELECT $1::bigint, u.tx_index, u.log_index, u.contract_address, u.entry_point, u.reason, u.segment, u.fallible,
    u.call_index, u.op_index
  FROM unnest($2::integer[], $3::integer[], $4::bytea[], $5::bytea[], $6::text[], $7::integer[], $8::boolean[],
    $9::bigint[], $10::bigint[])
    AS u (tx_index, log_index, contract_address, entry_point, reason, segment, fallible, call_index, op_index)`;

/**
 * This is only for core-contract-logs-fast.
 *
 * Inserts `sites`, block `height`'s unresolved log sites, as rows of the unresolved table, in one statement.
 */
export async function insertUnresolvedRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  sites: readonly UnresolvedLogSite[],
): Promise<void> {
  await w.execute(INSERT_UNRESOLVED_SQL, [
    height,
    checkedPositions(`${UNRESOLVED_TABLE}.tx_index`, sites.map((site) => site.transaction)),
    checkedPositions(`${UNRESOLVED_TABLE}.log_index`, sites.map((site) => site.index)),
    sites.map((site) => site.address),
    sites.map((site) => site.entryPoint),
    sites.map((site) => site.reason),
    sites.map((site) => site.segment),
    sites.map((site) => site.fallible),
    sites.map((site) => BigInt(site.call)),
    sites.map((site) => BigInt(site.op)),
  ]);
}
