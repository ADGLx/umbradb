/**
 * The SQL of `core-ledger-state` (`./core-ledger-state.ts`, `./run-reclaim.ts`): its tables, its migration, the
 * statements it writes each block's rows with and a run's reclamation with, and the reads of the stored state, of the
 * trees and of reclamation's counts and queue.
 *
 * **The tables**, created by its migration `001` under the part's role:
 * - `core_ledger_state.nodes (node_key) → data, children` and `core_ledger_state.root_counts (node_key) → count`, the
 *   stored nodes and the positive root counts (keys are 32 bytes); `core_ledger_state.states (height) → state_key,
 *   state_root`, the state after each block.
 * - The three trees, each `(height) → first_free, root`: `zswap_tree`, `dust_commitment_tree` and
 *   `dust_generation_tree`. A tree has a row at the first height the module stored and at each height after which its
 *   first free index or its root differs from the height before's; a tree at a height is its last row at or below it
 *   ({@link treeAt}).
 * - `core_ledger_state.segment_results (height, tx_index, segment) → success`.
 * - The ledger events, each keyed `(height, tx_index, event_index)` with its logical and physical segment, one table
 *   per kind: `zswap_inputs` (`nullifier`, `contract_address`), `zswap_outputs` (`commitment`, `tree_index`,
 *   `contract_address`, the preimage `evidence` and, for a ciphertext, its 224 bytes), `contract_deploys`
 *   (`contract_address`, unique) and `other_events` (a known kind with no table of its own, by its `kind` alone). The
 *   Dust kinds are stored by the Dust modules, not here (`../core-dust-spends/`, `../core-dust-generations/`).
 * - `core_ledger_state.ref_counts (node_key) → count`, the number of references to each key in the stored nodes' child
 *   lists, a row only while it is above 0, and `core_ledger_state.unreferenced (node_key)`, the stored nodes with
 *   neither a reference nor a root count: reclamation's counts and queue.
 *
 * A database an earlier build wrote recorded another `001`, so startup refuses it before any migration runs
 * (`migration-checksum-changed`); it is synced again from an empty database.
 */

import { checkedPositions } from "../positions.js";
import type { BlockWriteHandle, ReadHandle } from "../../db/api.js";
import type { ConsistentRead } from "../../deterministic-postgresql/catalog.js";
import type { LedgerName, NodeBatch, ZswapEvidence } from "../../ledger/types.js";
import { ZSWAP_CIPHERTEXT_BYTES } from "../../ledger/types.js";
import { childListForm, EMBEDDED_NODE_BYTES, nodeSizeOf } from "../../ledger/node-refs.js";
import { repeatedStatement } from "../../db/repeated-statements.js";
import { BLOCKS_TABLE, RUNTIMES_TABLE } from "../core-block-commit/sql.js";

/** Its tables. */
export const NODES_TABLE = "core_ledger_state.nodes";
export const ROOT_COUNTS_TABLE = "core_ledger_state.root_counts";
export const STATES_TABLE = "core_ledger_state.states";
export const SEGMENT_RESULTS_TABLE = "core_ledger_state.segment_results";
export const ZSWAP_INPUTS_TABLE = "core_ledger_state.zswap_inputs";
export const ZSWAP_OUTPUTS_TABLE = "core_ledger_state.zswap_outputs";
export const CONTRACT_DEPLOYS_TABLE = "core_ledger_state.contract_deploys";
export const OTHER_EVENTS_TABLE = "core_ledger_state.other_events";

/** Reclamation's counts and queue. */
export const REF_COUNTS_TABLE = "core_ledger_state.ref_counts";
export const UNREFERENCED_TABLE = "core_ledger_state.unreferenced";

/** The three trees whose first free index and root the module stores where they change. */
export type LedgerTree = "zswap" | "dust-commitment" | "dust-generation";

/** Each tree's table. */
export const TREE_TABLES: Readonly<Record<LedgerTree, string>> = Object.freeze({
  zswap: "core_ledger_state.zswap_tree",
  "dust-commitment": "core_ledger_state.dust_commitment_tree",
  "dust-generation": "core_ledger_state.dust_generation_tree",
});

/** The trees, in the order a block's rows are written. */
export const LEDGER_TREES: readonly LedgerTree[] = Object.freeze(["zswap", "dust-commitment", "dust-generation"]);

/** The known ledger event kinds that have no table of their own: stored in `other_events` by place and kind. */
export const OTHER_EVENT_KINDS = Object.freeze(["param-change"] as const);

/** The unique constraint on `contract_deploys.contract_address`, whose violation is `duplicate-contract-address`. */
export const CONTRACT_DEPLOYS_ADDRESS_KEY = "contract_deploys_contract_address_key";

/** The item whose providers' configuration entries say which heights the trees are stored for. */
const TREES_ITEM = "ledger-state";

const otherKinds = OTHER_EVENT_KINDS.map((kind) => `'${kind}'`).join(", ");

const treeTableSql = (table: string): string => `CREATE TABLE ${table} (
  height bigint PRIMARY KEY CHECK (height >= 0),
  first_free bigint NOT NULL CHECK (first_free >= 0),
  root bytea NOT NULL
);`;

/** The key and segment columns every ledger event table starts with. */
const EVENT_KEY_COLUMNS = `height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  logical_segment integer NOT NULL CHECK (logical_segment >= 0),
  physical_segment integer NOT NULL CHECK (physical_segment >= 0),`;

/**
 * `core-ledger-state`'s migration `001`, which creates every table of the part. Applied once, recorded under
 * `core-ledger-state`, never changed; a later version adds its own after it.
 */
export const CORE_LEDGER_STATE_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${NODES_TABLE} (
  node_key bytea NOT NULL CHECK (octet_length(node_key) = 32),
  data bytea NOT NULL,
  children bytea NOT NULL,
  PRIMARY KEY (node_key)
);
CREATE TABLE ${ROOT_COUNTS_TABLE} (
  node_key bytea NOT NULL CHECK (octet_length(node_key) = 32),
  count integer NOT NULL CHECK (count > 0),
  PRIMARY KEY (node_key)
);
CREATE TABLE ${STATES_TABLE} (
  height bigint PRIMARY KEY CHECK (height >= 0),
  state_key bytea NOT NULL CHECK (octet_length(state_key) = 32),
  state_root bytea NOT NULL
);
${treeTableSql(TREE_TABLES.zswap)}
${treeTableSql(TREE_TABLES["dust-commitment"])}
${treeTableSql(TREE_TABLES["dust-generation"])}
CREATE TABLE ${SEGMENT_RESULTS_TABLE} (
  height bigint NOT NULL CHECK (height >= 0),
  tx_index integer NOT NULL CHECK (tx_index >= 0),
  segment integer NOT NULL CHECK (segment >= 0),
  success boolean NOT NULL,
  PRIMARY KEY (height, tx_index, segment)
);
CREATE TABLE ${ZSWAP_INPUTS_TABLE} (
  ${EVENT_KEY_COLUMNS}
  nullifier bytea NOT NULL CHECK (octet_length(nullifier) = 32),
  contract_address bytea CHECK (octet_length(contract_address) = 32),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE TABLE ${ZSWAP_OUTPUTS_TABLE} (
  ${EVENT_KEY_COLUMNS}
  commitment bytea NOT NULL CHECK (octet_length(commitment) = 32),
  tree_index bigint NOT NULL CHECK (tree_index >= 0),
  contract_address bytea CHECK (octet_length(contract_address) = 32),
  evidence text NOT NULL CHECK (evidence IN ('ciphertext', 'public', 'none')),
  ciphertext bytea CHECK (octet_length(ciphertext) = ${ZSWAP_CIPHERTEXT_BYTES}),
  CHECK ((evidence = 'ciphertext') = (ciphertext IS NOT NULL)),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE TABLE ${CONTRACT_DEPLOYS_TABLE} (
  ${EVENT_KEY_COLUMNS}
  contract_address bytea NOT NULL UNIQUE CHECK (octet_length(contract_address) = 32),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE TABLE ${OTHER_EVENTS_TABLE} (
  ${EVENT_KEY_COLUMNS}
  kind text NOT NULL CHECK (kind IN (${otherKinds})),
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE TABLE ${REF_COUNTS_TABLE} (
  node_key bytea NOT NULL CHECK (octet_length(node_key) = 32),
  count integer NOT NULL CHECK (count > 0),
  PRIMARY KEY (node_key)
);
CREATE TABLE ${UNREFERENCED_TABLE} (
  node_key bytea NOT NULL CHECK (octet_length(node_key) = 32),
  PRIMARY KEY (node_key)
);`,
  },
]);

const PARENT_TIME_SQL =
  `SELECT (extract(epoch FROM block_time) * 1000)::bigint AS ms FROM ${BLOCKS_TABLE} WHERE height = $1`;
/** The stored nodes among `$1`, each with its `data` and `children`, in no order. */
export const NODES_BY_KEY_SQL = `SELECT node_key, data, children FROM ${NODES_TABLE} WHERE node_key = ANY($1::bytea[])`;
const STATES_PRESENT_SQL = `SELECT to_regclass('${STATES_TABLE}') IS NOT NULL AS present`;
const STATE_ROOT_SQL = `SELECT state_root FROM ${STATES_TABLE} WHERE height = $1`;
/** The state stored after a block, with the block's hash and the ledger version in force there (its runtimes row). */
const STATE_AT_SQL = `SELECT s.state_key, s.state_root, b.hash,
    (SELECT r.ledger_version FROM ${RUNTIMES_TABLE} r WHERE r.height <= s.height ORDER BY r.height DESC LIMIT 1)
      AS ledger_version
  FROM ${STATES_TABLE} s JOIN ${BLOCKS_TABLE} b ON b.height = s.height WHERE s.height = $1`;
/** The states stored after the blocks `$1` to `$2`, with their blocks and whether each one's root node is stored. */
const STATES_FROM_SQL = `SELECT s.height, s.state_key, s.state_root, b.hash, (extract(epoch FROM b.block_time) * 1000)::bigint AS ms,
    (SELECT r.ledger_version FROM ${RUNTIMES_TABLE} r WHERE r.height <= s.height ORDER BY r.height DESC LIMIT 1)
      AS ledger_version,
    EXISTS (SELECT 1 FROM ${NODES_TABLE} n WHERE n.node_key = s.state_key) AS stored
  FROM ${STATES_TABLE} s JOIN ${BLOCKS_TABLE} b ON b.height = s.height WHERE s.height >= $1 AND s.height <= $2 ORDER BY s.height`;
/** The contracts deployed below height `$1`: every contract a state there holds, which all get a row at F. */
const DEPLOYED_SQL = `SELECT contract_address FROM ${CONTRACT_DEPLOYS_TABLE} WHERE height < $1`;
/** The keys of the states stored after the blocks `$1` to `$2` − 1, in height order: a block's releases. */
const KEYS_SQL =
  `SELECT height, state_key FROM ${STATES_TABLE} WHERE height >= $1 AND height < $2 ORDER BY height`;
/**
 * The node write: a new key is inserted; a stored key written with another child list takes it, as the node's own
 * storage replaces a node written again; one written with its stored child list touches no row. A row's `data` never
 * changes (a key is its node's hash). It affects exactly the new and the rewritten nodes.
 */
const NODES_SQL = `INSERT INTO ${NODES_TABLE} (node_key, data, children)
  SELECT n.node_key, n.data, n.children FROM unnest($1::bytea[], $2::bytea[], $3::bytea[]) AS n (node_key, data, children)
  ON CONFLICT (node_key) DO UPDATE SET children = EXCLUDED.children WHERE nodes.children IS DISTINCT FROM EXCLUDED.children`;
const ROOT_COUNTS_SQL = `WITH d AS (SELECT * FROM unnest($1::bytea[], $2::integer[]) AS d (node_key, delta)),
  merged AS (SELECT d.node_key, coalesce(r.count, 0) + d.delta AS count FROM d LEFT JOIN ${ROOT_COUNTS_TABLE} r USING (node_key)),
  gone AS (DELETE FROM ${ROOT_COUNTS_TABLE} r USING merged m WHERE r.node_key = m.node_key AND m.count = 0)
  INSERT INTO ${ROOT_COUNTS_TABLE} (node_key, count) SELECT node_key, count FROM merged WHERE count <> 0
  ON CONFLICT (node_key) DO UPDATE SET count = EXCLUDED.count`;
const STATES_SQL = `INSERT INTO ${STATES_TABLE} (height, state_key, state_root) VALUES ($1, $2, $3)`;
const SEGMENTS_SQL = `INSERT INTO ${SEGMENT_RESULTS_TABLE} (height, tx_index, segment, success)
  SELECT $1::bigint, s.tx_index, s.segment, s.success FROM unnest($2::integer[], $3::integer[], $4::boolean[])
    AS s (tx_index, segment, success)`;
const TREE_INSERT_SQL: Readonly<Record<LedgerTree, string>> = Object.freeze(
  Object.fromEntries(
    LEDGER_TREES.map((tree) => [tree, `INSERT INTO ${TREE_TABLES[tree]} (height, first_free, root) VALUES ($1, $2, $3)`]),
  ) as Record<LedgerTree, string>,
);
/** Each tree's last row at or below `$1`: what the tree is after that block. */
const TREES_AT_SQL = `SELECT ${LEDGER_TREES.map(
  (tree, i) =>
    `(SELECT t.first_free FROM ${TREE_TABLES[tree]} t WHERE t.height <= $1::bigint ORDER BY t.height DESC LIMIT 1) AS first_free_${i},
    (SELECT t.root FROM ${TREE_TABLES[tree]} t WHERE t.height <= $1::bigint ORDER BY t.height DESC LIMIT 1) AS root_${i}`,
).join(",\n    ")}`;
/**
 * One tree's last row at or below `$1`, and whether a configuration entry that provides the trees' item covers `$1`
 * (its start at or below it, and no stop below it).
 */
const treeAtSql = (tree: LedgerTree): string => `SELECT c.covered, t.height, t.first_free, t.root
  FROM (SELECT EXISTS (SELECT 1 FROM core_chain.config k WHERE '${TREES_ITEM}' = ANY(k.provides) AND k.start <= $1::bigint
      AND (k.stop IS NULL OR k.stop >= $1::bigint)) AS covered) c
  LEFT JOIN (SELECT height, first_free, root FROM ${TREE_TABLES[tree]} WHERE height <= $1::bigint
    ORDER BY height DESC LIMIT 1) t ON true`;
/** {@link treeAt}'s statement for each tree: `$1` the height; it gives `covered`, `height`, `first_free` and `root`. */
export const TREE_AT_SQL: Readonly<Record<LedgerTree, string>> = Object.freeze(
  Object.fromEntries(LEDGER_TREES.map((tree) => [tree, treeAtSql(tree)])) as Record<LedgerTree, string>,
);
const ZSWAP_INPUTS_SQL = `INSERT INTO ${ZSWAP_INPUTS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment,
    nullifier, contract_address)
  SELECT $1::bigint, e.tx_index, e.event_index, e.logical_segment, e.physical_segment, e.nullifier, e.contract_address
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::bytea[], $7::bytea[])
    AS e (tx_index, event_index, logical_segment, physical_segment, nullifier, contract_address)`;
const ZSWAP_OUTPUTS_SQL = `INSERT INTO ${ZSWAP_OUTPUTS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment,
    commitment, tree_index, contract_address, evidence, ciphertext)
  SELECT $1::bigint, e.tx_index, e.event_index, e.logical_segment, e.physical_segment, e.commitment, e.tree_index,
    e.contract_address, e.evidence, e.ciphertext
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::bytea[], $7::bigint[], $8::bytea[],
      $9::text[], $10::bytea[])
    AS e (tx_index, event_index, logical_segment, physical_segment, commitment, tree_index, contract_address, evidence,
      ciphertext)`;
const CONTRACT_DEPLOYS_SQL = `INSERT INTO ${CONTRACT_DEPLOYS_TABLE} (height, tx_index, event_index, logical_segment,
    physical_segment, contract_address)
  SELECT $1::bigint, e.tx_index, e.event_index, e.logical_segment, e.physical_segment, e.contract_address
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::bytea[])
    AS e (tx_index, event_index, logical_segment, physical_segment, contract_address)`;
const OTHER_EVENTS_SQL = `INSERT INTO ${OTHER_EVENTS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment,
    kind)
  SELECT $1::bigint, e.tx_index, e.event_index, e.logical_segment, e.physical_segment, e.kind
  FROM unnest($2::integer[], $3::integer[], $4::integer[], $5::integer[], $6::text[])
    AS e (tx_index, event_index, logical_segment, physical_segment, kind)`;

const bytesOf = (value: unknown, what: string): Uint8Array => {
  if (!(value instanceof Uint8Array)) throw new TypeError(`${what} is not bytes`);
  return value;
};

/** The time of the block stored at `height`, in milliseconds since 1970, or `undefined` if none is. */
export async function blockTimeMsAt(read: Pick<ReadHandle, "query">, height: bigint): Promise<bigint | undefined> {
  const [row] = await read.query(PARENT_TIME_SQL, [height]);
  return row === undefined ? undefined : BigInt(row.ms as bigint | number | string);
}

/** A state stored after a block, as {@link stateAt} reads it, with the block's hash and ledger. */
export interface StoredState {
  readonly stateKey: Uint8Array;
  readonly stateRoot: Uint8Array;
  readonly hash: Uint8Array;
  readonly ledger: LedgerName;
}

/**
 * The rows of the nodes table whose keys are among `keys` (`node_key`, `data`, `children`), in no order; a key not
 * stored has no row. Takes any handle that reads.
 */
export function nodesByKey(read: Pick<ReadHandle, "query">, keys: readonly Uint8Array[]): Promise<Record<string, unknown>[]> {
  return read.query(NODES_BY_KEY_SQL, [[...keys]]);
}

/**
 * A page of `table`, one of the tables keyed by `node_key`, in key order: the `columns` of the first `limit` rows whose
 * key is above `after`, or of the table's first rows when `after` is undefined. The limit and the key are bound
 * parameters; `table` and `columns` are the caller's own names, never input.
 */
export function nodeKeyPage(
  read: ConsistentRead,
  table: string,
  columns: string,
  limit: number,
  after?: Uint8Array,
): Promise<Record<string, unknown>[]> {
  return after === undefined
    ? read.query(`SELECT ${columns} FROM ${table} ORDER BY node_key LIMIT $1`, [limit])
    : read.query(`SELECT ${columns} FROM ${table} WHERE node_key > $1 ORDER BY node_key LIMIT $2`, [after, limit]);
}

/**
 * The ledger state root stored for `height`, or null when the states table does not exist or holds no row for it.
 * Takes any handle that reads.
 */
export async function storedStateRoot(read: Pick<ReadHandle, "query">, height: bigint): Promise<Uint8Array | null> {
  const [states] = await read.query(STATES_PRESENT_SQL);
  if (states?.present !== true) return null;
  const [row] = await read.query(STATE_ROOT_SQL, [height]);
  return row === undefined ? null : (row.state_root as Uint8Array);
}

/** The state of `row`, stored after block `height`. */
function storedStateOf(row: Record<string, unknown>, height: bigint): StoredState {
  if (row.ledger_version === null) throw new Error(`${RUNTIMES_TABLE} holds no row at or below ${height}: the ledger of block ${height} is not known`);
  return {
    stateKey: bytesOf(row.state_key, `${STATES_TABLE}.state_key`),
    stateRoot: bytesOf(row.state_root, `${STATES_TABLE}.state_root`),
    hash: bytesOf(row.hash, `${BLOCKS_TABLE}.hash`),
    ledger: row.ledger_version as LedgerName,
  };
}

/** The state stored after block `height` (see {@link STATE_AT_SQL}); throws naming the height when none is. */
export async function stateAt(read: Pick<ReadHandle, "query">, height: bigint): Promise<StoredState> {
  const [row] = await read.query(STATE_AT_SQL, [height]);
  if (row === undefined) throw new Error(`${STATES_TABLE} holds no state after block ${height}`);
  return storedStateOf(row, height);
}

/** A state stored after a block, as {@link statesFrom} reads it. */
export interface StoredBlockState extends StoredState {
  readonly height: bigint;
  /** The block's time, in milliseconds since 1970. */
  readonly timestampMs: bigint;
  /** Whether its root node is stored, and so, as every reference of a stored node is stored, the whole state. */
  readonly stored: boolean;
}

/** The states stored after the blocks `from` to `to`, in height order; a height without a row is absent. */
export async function statesFrom(read: Pick<ReadHandle, "query">, from: bigint, to: bigint): Promise<StoredBlockState[]> {
  return (await read.query(STATES_FROM_SQL, [from, to])).map((row) => {
    const height = BigInt(row.height as bigint | number | string);
    return { ...storedStateOf(row, height), height, timestampMs: BigInt(row.ms as bigint | number | string), stored: row.stored === true };
  });
}

/**
 * The keys of the states stored after the blocks `from` to `to` − 1, by height, in height order (see {@link KEYS_SQL}):
 * a height without a row is absent.
 */
export async function stateKeysByHeight(
  read: Pick<ReadHandle, "query">,
  from: bigint,
  to: bigint,
): Promise<Map<bigint, Uint8Array>> {
  const rows = await read.query(KEYS_SQL, [from, to]);
  return new Map(
    rows.map((row) => [BigInt(row.height as bigint | number | string), bytesOf(row.state_key, `${STATES_TABLE}.state_key`)]),
  );
}

/** The contracts deployed below `height` (see {@link DEPLOYED_SQL}), read at h − 1. */
export async function deployedBelow(read: Pick<ReadHandle, "query">, height: bigint): Promise<Uint8Array[]> {
  const rows = await read.query(DEPLOYED_SQL, [height]);
  return rows.map((row) => bytesOf(row.contract_address, `${CONTRACT_DEPLOYS_TABLE}.contract_address`));
}

/** A tree after a block: its first free index and its root, in the ledger's untagged serialization. */
export interface TreeValue {
  readonly firstFree: bigint;
  readonly root: Uint8Array;
}

/** The three trees after a block. */
export type TreeValues = Readonly<Record<LedgerTree, TreeValue>>;

/** Whether two tree values are the same. */
export function sameTree(a: TreeValue, b: TreeValue): boolean {
  return a.firstFree === b.firstFree && a.root.length === b.root.length && a.root.every((byte, i) => byte === b.root[i]);
}

/**
 * Each tree's last row at or below `height`: the trees after that block, as the change rows give them; null when a
 * tree has no row at or below it.
 */
export async function treesAtOrBelow(read: Pick<ReadHandle, "query">, height: bigint): Promise<TreeValues | null> {
  const [row] = await read.query(TREES_AT_SQL, [height]);
  const values: Partial<Record<LedgerTree, TreeValue>> = {};
  for (const [i, tree] of LEDGER_TREES.entries()) {
    const firstFree = row?.[`first_free_${i}`];
    const root = row?.[`root_${i}`];
    if (firstFree === null || firstFree === undefined || root === null || root === undefined) return null;
    values[tree] = { firstFree: BigInt(firstFree as bigint | number | string), root: bytesOf(root, `${TREE_TABLES[tree]}.root`) };
  }
  return values as TreeValues;
}

/** Inserts tree `tree`'s change row at `height`. */
export async function insertTreeRow(
  w: Pick<BlockWriteHandle, "execute">,
  tree: LedgerTree,
  height: bigint,
  value: TreeValue,
): Promise<void> {
  await w.execute(TREE_INSERT_SQL[tree], [height, value.firstFree, value.root]);
}

/** A tree at a height, as {@link treeAt} reads it: the change row that gives it, and its values. */
export interface StoredTreeRow extends TreeValue {
  /** The height of the change row: the tree has had these values from it up to the height asked. */
  readonly since: bigint;
}

/**
 * Tree `tree` after block `height`: its last row at or below the height. Refused (thrown, naming the tree and the
 * height) for a height above the committed height `read` sees, for one no configuration entry that provides the
 * trees' item covers (below the first stored height, after its stop), and where no row is at or below it.
 */
export async function treeAt(
  read: Pick<ReadHandle, "query" | "height">,
  tree: LedgerTree,
  height: bigint,
): Promise<StoredTreeRow> {
  const table = TREE_TABLES[tree];
  if (read.height === null || height > read.height) {
    throw new Error(`${table} at height ${height}: above the committed height, ${read.height ?? "none yet"}`);
  }
  const [row] = await read.query(TREE_AT_SQL[tree], [height]);
  if (row?.covered !== true) {
    throw new Error(`${table} at height ${height}: no configuration entry that provides ${TREES_ITEM} covers the height`);
  }
  if (row.height === null || row.height === undefined) throw new Error(`${table} holds no row at or below ${height}`);
  return {
    since: BigInt(row.height as bigint | number | string),
    firstFree: BigInt(row.first_free as bigint | number | string),
    root: bytesOf(row.root, `${table}.root`),
  };
}

/**
 * Writes `nodes` into the nodes table in one statement (see {@link NODES_SQL}): a stored key written with another child
 * list takes it, one written with its stored child list is left untouched. Resolves with the rows written: the new
 * and the rewritten nodes.
 */
export async function insertNodes(w: Pick<BlockWriteHandle, "execute">, nodes: NodeBatch["inserts"]): Promise<number> {
  return w.execute(NODES_SQL, [nodes.map((n) => n.key), nodes.map((n) => n.data), nodes.map((n) => n.children)]);
}

/** Adds each signed change of `counts` to the stored root count, deleting a count that reaches 0. */
export async function addRootCounts(
  w: Pick<BlockWriteHandle, "execute">,
  counts: NodeBatch["rootCounts"],
): Promise<void> {
  await w.execute(ROOT_COUNTS_SQL, [counts.map((c) => c.key), counts.map((c) => c.delta)]);
}

/** One row of the states table, as {@link insertStateRow} writes it. */
export interface StateRow {
  readonly height: bigint;
  readonly stateKey: Uint8Array;
  readonly stateRoot: Uint8Array;
}

/** Inserts one row of the states table. */
export async function insertStateRow(w: Pick<BlockWriteHandle, "execute">, row: StateRow): Promise<void> {
  await w.execute(STATES_SQL, [row.height, row.stateKey, row.stateRoot]);
}

/** Inserts block `height`'s segment results, each with the index of its transaction `tx`. */
export async function insertSegmentResults(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  segments: readonly { readonly tx: number; readonly segment: number; readonly success: boolean }[],
): Promise<void> {
  await w.execute(SEGMENTS_SQL, [
    height,
    checkedPositions(`${SEGMENT_RESULTS_TABLE}.tx_index`, segments.map((s) => s.tx)),
    segments.map((s) => s.segment),
    segments.map((s) => s.success),
  ]);
}

/** Where a ledger event is: its transaction, its number in it, and its segments. */
export interface EventPlace {
  readonly transaction: number;
  readonly eventIndex: number;
  readonly logicalSegment: number;
  readonly physicalSegment: number;
}

/** A zswap input as {@link insertZswapInputs} stores it. */
export interface ZswapInputRow extends EventPlace {
  readonly nullifier: Uint8Array;
  readonly contractAddress: Uint8Array | null;
}

/** A zswap output as {@link insertZswapOutputs} stores it. */
export interface ZswapOutputRow extends EventPlace {
  readonly commitment: Uint8Array;
  readonly treeIndex: bigint;
  readonly contractAddress: Uint8Array | null;
  readonly evidence: ZswapEvidence;
  readonly ciphertext: Uint8Array | null;
}

/** A contract deploy as {@link insertContractDeploys} stores it. */
export interface ContractDeployRow extends EventPlace {
  readonly contractAddress: Uint8Array;
}

/** A known kind with no table of its own, as {@link insertOtherEvents} stores it. */
export interface OtherEventRow extends EventPlace {
  readonly kind: (typeof OTHER_EVENT_KINDS)[number];
}

/** The place columns of `rows` for `table`, the positions checked. */
function placeParams(table: string, rows: readonly EventPlace[]): unknown[] {
  return [
    checkedPositions(`${table}.tx_index`, rows.map((row) => row.transaction)),
    checkedPositions(`${table}.event_index`, rows.map((row) => row.eventIndex)),
    rows.map((row) => row.logicalSegment),
    rows.map((row) => row.physicalSegment),
  ];
}

/** Inserts block `height`'s zswap inputs in one statement. */
export async function insertZswapInputs(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly ZswapInputRow[]): Promise<void> {
  await w.execute(ZSWAP_INPUTS_SQL, [
    height,
    ...placeParams(ZSWAP_INPUTS_TABLE, rows),
    rows.map((row) => row.nullifier),
    rows.map((row) => row.contractAddress),
  ]);
}

/** Inserts block `height`'s zswap outputs in one statement. */
export async function insertZswapOutputs(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly ZswapOutputRow[]): Promise<void> {
  await w.execute(ZSWAP_OUTPUTS_SQL, [
    height,
    ...placeParams(ZSWAP_OUTPUTS_TABLE, rows),
    rows.map((row) => row.commitment),
    rows.map((row) => row.treeIndex),
    rows.map((row) => row.contractAddress),
    rows.map((row) => row.evidence),
    rows.map((row) => row.ciphertext),
  ]);
}

/**
 * Inserts block `height`'s contract deploys in one statement; an address `contract_deploys` already holds violates
 * {@link CONTRACT_DEPLOYS_ADDRESS_KEY}.
 */
export async function insertContractDeploys(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly ContractDeployRow[]): Promise<void> {
  await w.execute(CONTRACT_DEPLOYS_SQL, [height, ...placeParams(CONTRACT_DEPLOYS_TABLE, rows), rows.map((row) => row.contractAddress)]);
}

/** Inserts block `height`'s events of the known kinds with no table of their own, in one statement. */
export async function insertOtherEvents(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly OtherEventRow[]): Promise<void> {
  await w.execute(OTHER_EVENTS_SQL, [height, ...placeParams(OTHER_EVENTS_TABLE, rows), rows.map((row) => row.kind)]);
}

/**
 * Reclamation's reads of the node tables, inside the transaction that holds a run's last block, and its writes
 * (`./run-reclaim.ts`). Each is one statement over a key list, which the caller sends in parts.
 */
const STORED_KEYS_SQL = `SELECT node_key FROM ${NODES_TABLE} WHERE node_key = ANY($1::bytea[])`;
const CHILDREN_SQL = `SELECT node_key, children FROM ${NODES_TABLE} WHERE node_key = ANY($1::bytea[])`;
/** The given nodes stored with another child list, with the stored one: the database compares the bytes. */
const CHANGED_SQL = `SELECT b.node_key, n.children FROM unnest($1::bytea[], $2::bytea[]) AS b (node_key, children)
  JOIN ${NODES_TABLE} n USING (node_key) WHERE n.children IS DISTINCT FROM b.children`;
/**
 * Those of the given keys that no child list may reference: the ones `nodes` does not hold, and its rows of `$2` bytes
 * at most, payload and child list together, which may be small enough to be embedded. For keys nearly all stored, the
 * answer is nearly empty.
 */
const MISSING_KEYS_SQL = `SELECT k.node_key, octet_length(n.data) AS payload, n.children FROM unnest($1::bytea[]) AS k (node_key)
  LEFT JOIN ${NODES_TABLE} n ON n.node_key = k.node_key
  WHERE n.node_key IS NULL OR octet_length(n.data) + octet_length(n.children) <= $2::integer`;
/** The queue read of a run that sweeps, at every block: prepared on PostgreSQL (`../../db/repeated-statements.ts`). */
const UNREFERENCED_KEYS_SQL = repeatedStatement(`SELECT node_key FROM ${UNREFERENCED_TABLE}`);
/** Those of the given keys that `unreferenced` holds: the read of a run that does not sweep, which reads no queue whole. */
const QUEUED_KEYS_SQL = `SELECT node_key FROM ${UNREFERENCED_TABLE} WHERE node_key = ANY($1::bytea[])`;
const KEY_COUNTS_SQL = `SELECT k.node_key,
    EXISTS (SELECT 1 FROM ${NODES_TABLE} n WHERE n.node_key = k.node_key) AS stored,
    coalesce(r.count, 0) AS refs, coalesce(c.count, 0) AS roots
  FROM unnest($1::bytea[]) AS k (node_key)
  LEFT JOIN ${REF_COUNTS_TABLE} r ON r.node_key = k.node_key
  LEFT JOIN ${ROOT_COUNTS_TABLE} c ON c.node_key = k.node_key`;
/** The shape of the root counts' merge: it reports the keys whose count stays above 0 (its `WITH` delete is not). */
const REF_COUNTS_SQL = `WITH d AS (SELECT * FROM unnest($1::bytea[], $2::integer[]) AS d (node_key, delta)),
  merged AS (SELECT d.node_key, coalesce(r.count, 0) + d.delta AS count FROM d LEFT JOIN ${REF_COUNTS_TABLE} r USING (node_key)),
  gone AS (DELETE FROM ${REF_COUNTS_TABLE} r USING merged m WHERE r.node_key = m.node_key AND m.count = 0)
  INSERT INTO ${REF_COUNTS_TABLE} (node_key, count) SELECT node_key, count FROM merged WHERE count <> 0
  ON CONFLICT (node_key) DO UPDATE SET count = EXCLUDED.count`;
const DELETE_NODES_SQL = `DELETE FROM ${NODES_TABLE} WHERE node_key = ANY($1::bytea[])`;
const DELETE_UNREFERENCED_SQL = `DELETE FROM ${UNREFERENCED_TABLE} WHERE node_key = ANY($1::bytea[])`;
/** A key already queued is not inserted again, and not counted. */
const INSERT_UNREFERENCED_SQL =
  `INSERT INTO ${UNREFERENCED_TABLE} (node_key) SELECT unnest($1::bytea[]) ON CONFLICT (node_key) DO NOTHING`;

const keysOf = (rows: Record<string, unknown>[], table: string): Uint8Array[] =>
  rows.map((row) => bytesOf(row.node_key, `${table}.node_key`));

/** Those of `keys` that `nodes` holds. */
export async function storedKeys(read: Pick<ReadHandle, "query">, keys: readonly Uint8Array[]): Promise<Uint8Array[]> {
  return keysOf(await read.query(STORED_KEYS_SQL, [[...keys]]), NODES_TABLE);
}

/** A key no child list may reference: one that is no row, or, where `small`, a row small enough to be embedded. */
export interface MissingKey {
  readonly key: Uint8Array;
  readonly small: boolean;
}

/**
 * Those of `keys` that `nodes` does not hold, and those whose row the ledger would embed in its parent
 * (`../../ledger/node-refs.ts`, **A node's stored form**), unless `forms` is false; a key given twice is answered twice.
 */
export async function missingKeys(read: Pick<ReadHandle, "query">, keys: readonly Uint8Array[], forms = true): Promise<MissingKey[]> {
  // The list's own length takes 1 byte at least, and a size has 2 bytes besides the payload and the children: rows
  // with more bytes than this, up to the 4 a length may take, are above the limit.
  const rows = await read.query(MISSING_KEYS_SQL, [[...keys], forms ? EMBEDDED_NODE_BYTES + 2 : -1]);
  return rows.flatMap((row): MissingKey[] => {
    const key = bytesOf(row.node_key, `${NODES_TABLE}.node_key`);
    if (row.children === null) return [{ key, small: false }];
    const { childBytes } = childListForm(bytesOf(row.children, `${NODES_TABLE}.children`));
    return nodeSizeOf(Number(row.payload), childBytes) <= EMBEDDED_NODE_BYTES ? [{ key, small: true }] : [];
  });
}

/** Those of `nodes` that `nodes` holds with another child list, each with its stored one (see {@link CHANGED_SQL}). */
export async function changedNodes(
  read: Pick<ReadHandle, "query">,
  nodes: readonly { readonly key: Uint8Array; readonly children: Uint8Array }[],
): Promise<{ readonly key: Uint8Array; readonly children: Uint8Array }[]> {
  const rows = await read.query(CHANGED_SQL, [nodes.map((n) => n.key), nodes.map((n) => n.children)]);
  return rows.map((row) => ({
    key: bytesOf(row.node_key, `${NODES_TABLE}.node_key`),
    children: bytesOf(row.children, `${NODES_TABLE}.children`),
  }));
}

/** The child lists of those of `keys` that `nodes` holds. */
export async function nodeChildren(
  read: Pick<ReadHandle, "query">,
  keys: readonly Uint8Array[],
): Promise<{ readonly key: Uint8Array; readonly children: Uint8Array }[]> {
  const rows = await read.query(CHILDREN_SQL, [[...keys]]);
  return rows.map((row) => ({
    key: bytesOf(row.node_key, `${NODES_TABLE}.node_key`),
    children: bytesOf(row.children, `${NODES_TABLE}.children`),
  }));
}

/** Every key of `unreferenced`. */
export async function unreferencedKeys(read: Pick<ReadHandle, "query">): Promise<Uint8Array[]> {
  return keysOf(await read.query(UNREFERENCED_KEYS_SQL), UNREFERENCED_TABLE);
}

/** Those of `keys` that `unreferenced` holds. */
export async function queuedKeys(read: Pick<ReadHandle, "query">, keys: readonly Uint8Array[]): Promise<Uint8Array[]> {
  return keysOf(await read.query(QUEUED_KEYS_SQL, [[...keys]]), UNREFERENCED_TABLE);
}

/** Each of `keys` with whether `nodes` holds it, its reference count and its root count (0 without a row). */
export async function keyCounts(
  read: Pick<ReadHandle, "query">,
  keys: readonly Uint8Array[],
): Promise<{ readonly key: Uint8Array; readonly row: boolean; readonly refs: number; readonly roots: number }[]> {
  const rows = await read.query(KEY_COUNTS_SQL, [[...keys]]);
  return rows.map((row) => ({
    key: bytesOf(row.node_key, "a key"),
    row: row.stored === true,
    refs: row.refs as number,
    roots: row.roots as number,
  }));
}

/**
 * Adds each signed change of `deltas` to the stored reference count, deleting a count that reaches 0; resolves with
 * the rows written: the keys whose count stays above 0.
 */
export async function addRefCounts(
  w: Pick<BlockWriteHandle, "execute">,
  deltas: readonly { readonly key: Uint8Array; readonly delta: number }[],
): Promise<number> {
  return w.execute(REF_COUNTS_SQL, [deltas.map((d) => d.key), deltas.map((d) => d.delta)]);
}

/** Deletes the nodes of `keys` from `nodes`; resolves with the rows deleted. */
export async function deleteNodes(w: Pick<BlockWriteHandle, "execute">, keys: readonly Uint8Array[]): Promise<number> {
  return w.execute(DELETE_NODES_SQL, [[...keys]]);
}

/** Deletes `keys` from `unreferenced`; resolves with the rows deleted. */
export async function deleteUnreferenced(
  w: Pick<BlockWriteHandle, "execute">,
  keys: readonly Uint8Array[],
): Promise<number> {
  return w.execute(DELETE_UNREFERENCED_SQL, [[...keys]]);
}

/** Inserts `keys` into `unreferenced`; resolves with the rows inserted. */
export async function insertUnreferenced(
  w: Pick<BlockWriteHandle, "execute">,
  keys: readonly Uint8Array[],
): Promise<number> {
  return w.execute(INSERT_UNREFERENCED_SQL, [[...keys]]);
}
