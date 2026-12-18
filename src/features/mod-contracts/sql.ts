/**
 * The statements of `mod-contracts`' routes. Each reads core tables of items the module requires, at or below the
 * height it is given, which is never above the read's committed height:
 * - `core_block_commit.blocks` and `core_block_commit.runtimes` (`blocks`): a block's hash and time, and the spec
 *   version in force at a height (the runtimes row at or below it);
 * - `core_ledger_state.contract_deploys` (`ledger-events`), by its unique `contract_address`, with its transaction's
 *   hash and outcome from `core_block_parsed.transactions` (`block-parsed`);
 * - `core_contract_states.states` (`contract-states`) by contract in height order, through its primary key, each row
 *   with its block's hash;
 * - `contract_logs.logs` (`contract-logs`) by contract in position order, through the module's index on
 *   `(contract_address, height, tx_index, log_index)`, each log with its transaction's hash, its block's hash and the
 *   spec version at its height; and the count of `contract_logs.unresolved`'s sites between two positions.
 *
 * A contract's state's bytes are read by `core-contract-states`' reader (`ContractStateReader`), not here.
 */

import type { ReadHandle } from "../../db/api.js";

type Read = Pick<ReadHandle, "query">;

/** The spec version in force at `$1`: the runtimes row at or below it. */
const SPEC_VERSION_AT = `(SELECT r.spec_version FROM core_block_commit.runtimes r WHERE r.height <= $1::bigint
    ORDER BY r.height DESC LIMIT 1)`;

const BLOCK_SQL = `SELECT b.hash, ${SPEC_VERSION_AT} AS spec_version FROM core_block_commit.blocks b WHERE b.height = $1::bigint`;

/** A stored block: its hash and the spec version in force at its height (its protocol version). */
export interface BlockRow {
  readonly hash: Uint8Array;
  readonly specVersion: number;
}

/**
 * The block stored at `height`, with the spec version in force there; undefined when no block is stored there. Throws
 * when the block has no runtimes row at or below it, which `core-block-commit` writes at every stored height.
 */
export async function blockAt(read: Read, height: bigint): Promise<BlockRow | undefined> {
  const [row] = await read.query(BLOCK_SQL, [height]);
  if (row === undefined) return undefined;
  if (row.spec_version === null || row.spec_version === undefined) {
    throw new Error(`the block at height ${height} has no spec version: core_block_commit.runtimes holds no row at or below it`);
  }
  return { hash: row.hash as Uint8Array, specVersion: Number(row.spec_version) };
}

// $1: the contract's address; $2: the highest height read.
const DEPLOY_SQL = `SELECT d.height::text AS height, d.tx_index, d.logical_segment, b.hash AS block_hash,
    (extract(epoch FROM b.block_time) * 1000)::bigint::text AS block_time_ms, t.tx_hash, t.outcome
  FROM core_ledger_state.contract_deploys d
  JOIN core_block_commit.blocks b ON b.height = d.height
  JOIN core_block_parsed.transactions t ON t.height = d.height AND t.tx_index = d.tx_index
  WHERE d.contract_address = $1 AND d.height <= $2::bigint`;

/** A transaction's outcome, as `core-block-parsed` stores it. */
export type Outcome = "success" | "partial" | "failure";

/** The deploy of a contract: where its `contract-deploy` event is, with its block and transaction. */
export interface DeployRow {
  readonly height: bigint;
  readonly txIndex: number;
  /** The deploy event's logical segment. */
  readonly segment: number;
  readonly blockHash: Uint8Array;
  readonly blockTimeMs: bigint;
  readonly txHash: Uint8Array;
  readonly outcome: Outcome;
}

/**
 * The deploy that created the contract at `address` (32 bytes), at or below `at`; undefined when no applied deploy
 * at or below `at` created it. The unique index on `contract_deploys.contract_address` finds it.
 */
export async function deployOf(read: Read, address: Uint8Array, at: bigint): Promise<DeployRow | undefined> {
  const [row] = await read.query(DEPLOY_SQL, [address, at]);
  if (row === undefined) return undefined;
  return {
    height: BigInt(row.height as string),
    txIndex: Number(row.tx_index),
    segment: Number(row.logical_segment),
    blockHash: row.block_hash as Uint8Array,
    blockTimeMs: BigInt(row.block_time_ms as string),
    txHash: row.tx_hash as Uint8Array,
    outcome: row.outcome as Outcome,
  };
}

// $1: the address; $2: the height to read above; $3: the highest height read; $4: the page. The table's primary key
// `(contract_address, height)` gives the rows in order.
const STATES_SQL = `SELECT s.height::text AS height, s.state_key, b.hash AS block_hash
  FROM core_contract_states.states s
  JOIN core_block_commit.blocks b ON b.height = s.height
  WHERE s.contract_address = $1 AND s.height > $2::bigint AND s.height <= $3::bigint
  ORDER BY s.height
  LIMIT $4`;

/** A row of `core_contract_states.states` as `getStates` reads it, with its block's hash. */
export interface StateKeyRow {
  readonly height: bigint;
  readonly stateKey: Uint8Array;
  readonly blockHash: Uint8Array;
}

/**
 * Up to `limit` recorded states of the contract at `address` with a height above `after` and at or below `through`, in
 * height order, each with the hash of its block (`core-block-commit` stores a block at every height a row has).
 */
export async function statesOf(read: Read, address: Uint8Array, after: bigint, through: bigint, limit: number): Promise<StateKeyRow[]> {
  const rows = await read.query(STATES_SQL, [address, after, through, limit]);
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    stateKey: row.state_key as Uint8Array,
    blockHash: row.block_hash as Uint8Array,
  }));
}

/** A position in a contract's events: the height, the transaction's index, the log's index in the block. */
export type EventPosition = readonly [height: bigint, txIndex: number, logIndex: number];

/** Before every position. */
const BEFORE_EVENTS: EventPosition = [-1n, -1, -1];

/** The highest log index a column of type `integer` holds. */
const MAX_LOG_INDEX = 2_147_483_647;

// $1: the address; $2..$4: the position to read after; $5, $6: the heights, inclusive; $7: the types, or null for
// every type; $8: the page. The module's index `(contract_address, height, tx_index, log_index)` gives the rows in
// order, so a page reads its rows and the one after, and a `types` filter reads the contract's rows until the page is
// full.
const EVENTS_SQL = `SELECT l.height::text AS height, l.tx_index, l.log_index, l.entry_point, l.logical_segment,
    l.physical_segment,
    l.log_version::text AS log_version, l.event_type, l.data, t.tx_hash, b.hash AS block_hash,
    (SELECT r.spec_version FROM core_block_commit.runtimes r WHERE r.height <= l.height ORDER BY r.height DESC LIMIT 1)
      AS spec_version
  FROM contract_logs.logs l
  JOIN core_block_commit.blocks b ON b.height = l.height
  JOIN core_block_parsed.transactions t ON t.height = l.height AND t.tx_index = l.tx_index
  WHERE l.contract_address = $1
    AND (l.height, l.tx_index, l.log_index) > ($2::bigint, $3::integer, $4::integer)
    AND l.height >= $5::bigint AND l.height <= $6::bigint
    AND ($7::text[] IS NULL OR l.event_type = ANY($7::text[]))
  ORDER BY l.height, l.tx_index, l.log_index
  LIMIT $8`;

/** A row of `contract_logs.logs` as `getEvents` reads it, with its transaction's hash and its block's. */
export interface EventRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly logIndex: number;
  readonly entryPoint: Uint8Array;
  /** The logical segment: 0 for every contract log. */
  readonly logicalSegment: number;
  /** The physical segment; null on a row written before the column (`contract-logs`' migration `003`). */
  readonly physicalSegment: number | null;
  readonly version: number;
  readonly eventType: string;
  readonly data: Uint8Array;
  readonly txHash: Uint8Array;
  readonly blockHash: Uint8Array;
  readonly specVersion: number;
}

/**
 * Up to `limit` logs of the contract at `address` with a height from `from` to `to` (both inclusive) and a type of
 * `types` (every type when null), in `(height, tx_index, log_index)` order, after the position `after` (from the first
 * without one).
 */
export async function eventsOf(
  read: Read,
  address: Uint8Array,
  after: EventPosition | undefined,
  from: bigint,
  to: bigint,
  types: readonly string[] | null,
  limit: number,
): Promise<EventRow[]> {
  const [height, txIndex, logIndex] = after ?? BEFORE_EVENTS;
  const rows = await read.query(EVENTS_SQL, [address, height, txIndex, logIndex, from, to, types, limit]);
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    txIndex: Number(row.tx_index),
    logIndex: Number(row.log_index),
    entryPoint: row.entry_point as Uint8Array,
    logicalSegment: Number(row.logical_segment),
    physicalSegment: row.physical_segment === null ? null : Number(row.physical_segment),
    version: Number(row.log_version),
    eventType: row.event_type as string,
    data: row.data as Uint8Array,
    txHash: row.tx_hash as Uint8Array,
    blockHash: row.block_hash as Uint8Array,
    specVersion: Number(row.spec_version),
  }));
}

// $1: the address; $2, $3: the position after which to count; $4, $5: the last position counted.
const UNRESOLVED_SQL = `SELECT count(*)::integer AS n FROM contract_logs.unresolved u
  WHERE u.contract_address = $1
    AND (u.height, u.log_index) > ($2::bigint, $3::integer) AND (u.height, u.log_index) <= ($4::bigint, $5::integer)`;

/** A position in a block's log sites, logs and unresolved sites alike: the height and the log's index. */
export type SitePosition = readonly [height: bigint, logIndex: number];

/** The position before every site of `height`. */
export const beforeHeight = (height: bigint): SitePosition => [height, -1];
/** The position after every site of `height`. */
export const throughHeight = (height: bigint): SitePosition => [height, MAX_LOG_INDEX];

/**
 * The number of the contract's unresolved log sites (`contract_logs.unresolved`, written only by
 * `core-contract-logs-fast`) after the position `after` and at or before `through`. The table holds few rows, and none
 * under `core-contract-logs-full`; it has no index by contract, so the count reads the sites of the positions between.
 */
export async function unresolvedSitesBetween(read: Read, address: Uint8Array, after: SitePosition, through: SitePosition): Promise<number> {
  const [row] = await read.query(UNRESOLVED_SQL, [address, after[0], after[1], through[0], through[1]]);
  return Number(row?.n ?? 0);
}
