/**
 * The statements of `mod-chain`'s routes: reads of `core_block_parsed.transactions` (`core-block-parsed`'s table item
 * `block-parsed`), `core_block_commit.blocks` and `runtimes` (`core-block-commit`'s `blocks`), and, where a part
 * provides it, `core_ledger_state.segment_results` (`core-ledger-state`'s `segment-results`) and
 * `core_tx_identifiers.identifiers` (`core-tx-identifiers`' `tx-identifiers`).
 *
 * `getBlocks` reads a span of heights with one statement per table, on each table's primary key or an index the module
 * declares, and the configuration history (`core_chain.config`) for the heights at which the core modules of the parts
 * it serves were active. Its part `contracts` reads `core_chain_events.contract_actions` joined to the transactions and
 * `core_contract_states.states` and, where its module was active in the span, `core_contract_tx_states.states`.
 *
 * Every read takes the height it answers at and gives no row above it. A transaction's hash is looked up through the
 * index the module declares on `transactions (tx_hash)`, which is not unique: one hash may be stored at two heights.
 * A block's protocol version is the spec version of the last `runtimes` row at or below its height.
 */

import type { ReadHandle } from "../../db/api.js";
import { rootFromStored } from "../../private-sync/merkle/index.js";

type Read = Pick<ReadHandle, "query">;

/** A stored transaction, as a route reads it. */
export interface TransactionRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly txHash: Uint8Array;
  readonly kind: "regular" | "system";
  readonly size: number;
  readonly outcome: "success" | "partial" | "failure";
}

/** A transaction found by its hash, with its block's hash, time and protocol version. */
export interface LocatedTransactionRow extends TransactionRow {
  readonly blockHash: Uint8Array;
  readonly blockTimeMs: bigint;
  readonly specVersion: number | null;
}

/** A stored block, as a route reads it. */
export interface BlockRow {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly blockTimeMs: bigint;
  readonly specVersion: number | null;
}

/** One segment result of a transaction. */
export interface SegmentRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly segment: number;
  readonly success: boolean;
}

/** The spec version in force at `<alias>.height`: the last `runtimes` row at or below it. */
const specVersionAt = (alias: string): string =>
  `(SELECT r.spec_version FROM core_block_commit.runtimes r WHERE r.height <= ${alias}.height ORDER BY r.height DESC LIMIT 1) AS spec_version`;
const BLOCK_TIME_MS = "(extract(epoch FROM b.block_time) * 1000)::bigint::text AS block_time_ms";

const transactionOf = (row: Record<string, unknown>): TransactionRow => ({
  height: BigInt(row.height as string),
  txIndex: Number(row.tx_index),
  txHash: row.tx_hash as Uint8Array,
  kind: row.kind as TransactionRow["kind"],
  size: Number(row.size),
  outcome: row.outcome as TransactionRow["outcome"],
});
const specVersionOf = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** The lookup by hash, through the module's index on `tx_hash`. $1: the hash; $2: the read's height. */
export const TRANSACTIONS_BY_HASH_SQL = `SELECT t.height::text AS height, t.tx_index, t.tx_hash, t.kind, t.size, t.outcome, b.hash AS block_hash,
       ${BLOCK_TIME_MS}, ${specVersionAt("t")}
  FROM core_block_parsed.transactions t JOIN core_block_commit.blocks b ON b.height = t.height
 WHERE t.tx_hash = $1 AND t.height <= $2::bigint
 ORDER BY t.height, t.tx_index`;

/** Every stored transaction whose hash is `hash`, at or below `at`, by height then index. */
export async function transactionsByHash(read: Read, hash: Uint8Array, at: bigint): Promise<LocatedTransactionRow[]> {
  return (await read.query(TRANSACTIONS_BY_HASH_SQL, [hash, at])).map((row) => ({
    ...transactionOf(row),
    blockHash: row.block_hash as Uint8Array,
    blockTimeMs: BigInt(row.block_time_ms as string),
    specVersion: specVersionOf(row.spec_version),
  }));
}

/** The lookup by identifier, through `core_tx_identifiers.identifiers (identifier)`. $1: the identifier; $2: the read's height. */
export const TRANSACTIONS_BY_IDENTIFIER_SQL = `SELECT t.height::text AS height, t.tx_index, t.tx_hash, t.kind, t.size, t.outcome, b.hash AS block_hash,
       ${BLOCK_TIME_MS}, ${specVersionAt("t")}
  FROM core_block_parsed.transactions t JOIN core_block_commit.blocks b ON b.height = t.height
 WHERE (t.height, t.tx_index) IN (SELECT i.height, i.tx_index FROM core_tx_identifiers.identifiers i
                                   WHERE i.identifier = $1 AND i.height <= $2::bigint)
 ORDER BY t.height, t.tx_index`;

/** Every stored transaction with the identifier `identifier`, at or below `at`, by height then index. Needs `tx-identifiers`. */
export async function transactionsByIdentifier(read: Read, identifier: Uint8Array, at: bigint): Promise<LocatedTransactionRow[]> {
  return (await read.query(TRANSACTIONS_BY_IDENTIFIER_SQL, [identifier, at])).map((row) => ({
    ...transactionOf(row),
    blockHash: row.block_hash as Uint8Array,
    blockTimeMs: BigInt(row.block_time_ms as string),
    specVersion: specVersionOf(row.spec_version),
  }));
}

/** One identifier of a stored transaction. */
export interface IdentifierRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly identifier: Uint8Array;
}

// $1: the heights; $2: the indexes, pairwise.
const IDENTIFIERS_OF_SQL = `SELECT i.height::text AS height, i.tx_index, i.identifier
  FROM core_tx_identifiers.identifiers i
  JOIN unnest($1::bigint[], $2::integer[]) AS k (height, tx_index) ON i.height = k.height AND i.tx_index = k.tx_index
 ORDER BY i.height, i.tx_index, i.seq`;

/** The identifiers of the transactions at `keys`, in the ledger's order. Needs `tx-identifiers`. */
export async function identifiersOf(read: Read, keys: readonly { readonly height: bigint; readonly txIndex: number }[]): Promise<IdentifierRow[]> {
  if (keys.length === 0) return [];
  return (await read.query(IDENTIFIERS_OF_SQL, [keys.map((key) => key.height), keys.map((key) => key.txIndex)])).map(identifierOf);
}

const identifierOf = (row: Record<string, unknown>): IdentifierRow => ({
  height: BigInt(row.height as string),
  txIndex: Number(row.tx_index),
  identifier: row.identifier as Uint8Array,
});

const segmentOf = (row: Record<string, unknown>): SegmentRow => ({
  height: BigInt(row.height as string),
  txIndex: Number(row.tx_index),
  segment: Number(row.segment),
  success: row.success === true,
});

// $1: the heights; $2: the indexes, pairwise.
const SEGMENTS_OF_SQL = `SELECT s.height::text AS height, s.tx_index, s.segment, s.success
  FROM core_ledger_state.segment_results s
  JOIN unnest($1::bigint[], $2::integer[]) AS k (height, tx_index) ON s.height = k.height AND s.tx_index = k.tx_index
 ORDER BY s.height, s.tx_index, s.segment`;

/** The segment results of the transactions at `keys`. Needs `segment-results`. */
export async function segmentsOf(read: Read, keys: readonly { readonly height: bigint; readonly txIndex: number }[]): Promise<SegmentRow[]> {
  if (keys.length === 0) return [];
  return (await read.query(SEGMENTS_OF_SQL, [keys.map((key) => key.height), keys.map((key) => key.txIndex)])).map(segmentOf);
}

const blockOf = (row: Record<string, unknown>): BlockRow => ({
  height: BigInt(row.height as string),
  hash: row.hash as Uint8Array,
  blockTimeMs: BigInt(row.block_time_ms as string),
  specVersion: specVersionOf(row.spec_version),
});

const BLOCK_COLUMNS = `b.height::text AS height, b.hash, ${BLOCK_TIME_MS}, ${specVersionAt("b")}`;
// $1: the height; $2: the read's height.
const BLOCK_AT_SQL = `SELECT ${BLOCK_COLUMNS} FROM core_block_commit.blocks b WHERE b.height = $1::bigint AND b.height <= $2::bigint`;
// $1: the hash; $2: the read's height.
const BLOCK_BY_HASH_SQL = `SELECT ${BLOCK_COLUMNS} FROM core_block_commit.blocks b WHERE b.hash = $1 AND b.height <= $2::bigint`;

/** The block stored at `height`, if it is at or below `at`. */
export async function blockAt(read: Read, height: bigint, at: bigint): Promise<BlockRow | undefined> {
  const [row] = await read.query(BLOCK_AT_SQL, [height, at]);
  return row === undefined ? undefined : blockOf(row);
}

/** The stored block whose hash is `hash`, if it is at or below `at`. */
export async function blockByHash(read: Read, hash: Uint8Array, at: bigint): Promise<BlockRow | undefined> {
  const [row] = await read.query(BLOCK_BY_HASH_SQL, [hash, at]);
  return row === undefined ? undefined : blockOf(row);
}

// $1: the height.
const BLOCK_TRANSACTIONS_SQL = `SELECT t.height::text AS height, t.tx_index, t.tx_hash, t.kind, t.size, t.outcome
  FROM core_block_parsed.transactions t WHERE t.height = $1::bigint ORDER BY t.tx_index`;

/** The transactions stored at `height`, by index. */
export async function transactionsAt(read: Read, height: bigint): Promise<TransactionRow[]> {
  return (await read.query(BLOCK_TRANSACTIONS_SQL, [height])).map(transactionOf);
}

// $1: the height.
const BLOCK_SEGMENTS_SQL = `SELECT s.height::text AS height, s.tx_index, s.segment, s.success
  FROM core_ledger_state.segment_results s WHERE s.height = $1::bigint ORDER BY s.tx_index, s.segment`;

/** The segment results of the transactions stored at `height`. Needs `segment-results`. */
export async function segmentsAt(read: Read, height: bigint): Promise<SegmentRow[]> {
  return (await read.query(BLOCK_SEGMENTS_SQL, [height])).map(segmentOf);
}

// $1: the first height; $2: the last height.
const BLOCKS_IN_SQL = `SELECT ${BLOCK_COLUMNS} FROM core_block_commit.blocks b
 WHERE b.height >= $1::bigint AND b.height <= $2::bigint ORDER BY b.height`;

/** The blocks stored from `from` to `to`, both included, by height: one statement, on the blocks' primary key. */
export async function blocksIn(read: Read, from: bigint, to: bigint): Promise<BlockRow[]> {
  return (await read.query(BLOCKS_IN_SQL, [from, to])).map(blockOf);
}

// $1: the first height; $2: the last height.
const TRANSACTIONS_IN_SQL = `SELECT t.height::text AS height, t.tx_index, t.tx_hash, t.kind, t.size, t.outcome
  FROM core_block_parsed.transactions t WHERE t.height >= $1::bigint AND t.height <= $2::bigint ORDER BY t.height, t.tx_index`;

/** The transactions stored from `from` to `to`, by height then index: one statement, on the primary key. */
export async function transactionsIn(read: Read, from: bigint, to: bigint): Promise<TransactionRow[]> {
  return (await read.query(TRANSACTIONS_IN_SQL, [from, to])).map(transactionOf);
}

// $1: the first height; $2: the last height.
const SEGMENTS_IN_SQL = `SELECT s.height::text AS height, s.tx_index, s.segment, s.success
  FROM core_ledger_state.segment_results s WHERE s.height >= $1::bigint AND s.height <= $2::bigint
 ORDER BY s.height, s.tx_index, s.segment`;

/** The segment results stored from `from` to `to`: one statement, on the primary key. Needs `segment-results`. */
export async function segmentsIn(read: Read, from: bigint, to: bigint): Promise<SegmentRow[]> {
  return (await read.query(SEGMENTS_IN_SQL, [from, to])).map(segmentOf);
}

// $1: the first height; $2: the last height.
const IDENTIFIERS_IN_SQL = `SELECT i.height::text AS height, i.tx_index, i.identifier
  FROM core_tx_identifiers.identifiers i WHERE i.height >= $1::bigint AND i.height <= $2::bigint
 ORDER BY i.height, i.tx_index, i.seq`;

/** The identifiers stored from `from` to `to`, in the ledger's order: one statement, on the primary key. Needs `tx-identifiers`. */
export async function identifiersIn(read: Read, from: bigint, to: bigint): Promise<IdentifierRow[]> {
  return (await read.query(IDENTIFIERS_IN_SQL, [from, to])).map(identifierOf);
}

/** A revision of a configuration entry, as `core_chain.config` records it: its entry, start, own stop and items. */
export interface ProviderRevision {
  readonly id: string;
  readonly start: bigint;
  /** Its stop as written; null when absent. A later revision of the same entry ends it earlier. */
  readonly stop: bigint | null;
  readonly provides: readonly string[];
}

// $1: the items. Every revision of each entry that provides one of them in any revision, since a later revision of an
// entry ends the one before it, whatever it provides.
const PROVIDER_REVISIONS_SQL = `SELECT k.entry_id, k.start::text AS start, k.stop::text AS stop, k.provides
  FROM core_chain.config k
 WHERE k.entry_id IN (SELECT p.entry_id FROM core_chain.config p WHERE p.provides && $1::text[])
 ORDER BY k.entry_id, k.start`;

/**
 * Every revision of the configuration history (`core_chain.config`) of each entry that provides any of `items` in
 * some revision, by entry then start.
 */
export async function providerRevisions(read: Read, items: readonly string[]): Promise<ProviderRevision[]> {
  if (items.length === 0) return [];
  return (await read.query(PROVIDER_REVISIONS_SQL, [[...items]])).map((row) => ({
    id: row.entry_id as string,
    start: BigInt(row.start as string),
    stop: row.stop === null || row.stop === undefined ? null : BigInt(row.stop as string),
    provides: row.provides as string[],
  }));
}

/** A zswap input of a span: a nullifier with its place, and the contract that owns the coin or null. */
export interface ZswapInputRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly logicalSegment: number;
  readonly physicalSegment: number;
  readonly nullifier: Uint8Array;
  readonly contract: Uint8Array | null;
}

/** A zswap output of a span: a commitment with its place and tree index, and the contract that owns the coin or null. */
export interface ZswapOutputRow {
  readonly height: bigint;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly logicalSegment: number;
  readonly physicalSegment: number;
  readonly commitment: Uint8Array;
  readonly treeIndex: bigint;
  readonly contract: Uint8Array | null;
}

const EVENT_PLACE = "e.height::text AS height, e.tx_index, e.event_index, e.logical_segment, e.physical_segment";
// $1: the first height; $2: the last height.
const ZSWAP_INPUTS_IN_SQL = `SELECT ${EVENT_PLACE}, e.nullifier, e.contract_address
  FROM core_ledger_state.zswap_inputs e WHERE e.height >= $1::bigint AND e.height <= $2::bigint
 ORDER BY e.height, e.tx_index, e.event_index`;
// $1: the first height; $2: the last height.
const ZSWAP_OUTPUTS_IN_SQL = `SELECT ${EVENT_PLACE}, e.commitment, e.tree_index::text AS tree_index, e.contract_address
  FROM core_ledger_state.zswap_outputs e WHERE e.height >= $1::bigint AND e.height <= $2::bigint
 ORDER BY e.height, e.tx_index, e.event_index`;

const placeOf = (row: Record<string, unknown>) => ({
  height: BigInt(row.height as string),
  txIndex: Number(row.tx_index),
  eventIndex: Number(row.event_index),
  logicalSegment: Number(row.logical_segment),
  physicalSegment: Number(row.physical_segment),
  contract: (row.contract_address as Uint8Array | null) ?? null,
});

/**
 * The zswap inputs stored from `from` to `to`, by height, transaction and event: one statement, on the primary key of
 * `core_ledger_state.zswap_inputs`. Needs `ledger-events`.
 */
export async function zswapInputsIn(read: Read, from: bigint, to: bigint): Promise<ZswapInputRow[]> {
  return (await read.query(ZSWAP_INPUTS_IN_SQL, [from, to])).map((row) => ({ ...placeOf(row), nullifier: row.nullifier as Uint8Array }));
}

/**
 * The zswap outputs stored from `from` to `to`, by height, transaction and event: one statement, on the primary key of
 * `core_ledger_state.zswap_outputs`. Needs `ledger-events`.
 */
export async function zswapOutputsIn(read: Read, from: bigint, to: bigint): Promise<ZswapOutputRow[]> {
  return (await read.query(ZSWAP_OUTPUTS_IN_SQL, [from, to])).map((row) => ({
    ...placeOf(row),
    commitment: row.commitment as Uint8Array,
    treeIndex: BigInt(row.tree_index as string),
  }));
}

/** A row of `core_ledger_state.zswap_tree`: the tree after the block at `height`, where it changed. */
export interface ZswapTreeRow {
  readonly height: bigint;
  readonly firstFree: bigint;
  /** The root's 32 little-endian bytes, decoded from the stored form, whose length varies ({@link rootFromStored}). */
  readonly root: Uint8Array;
}

// $1: the first height; $2: the last height. The last row at or below $1, then every row above it up to $2.
export const ZSWAP_TREE_IN_SQL = `SELECT t.height::text AS height, t.first_free::text AS first_free, t.root FROM core_ledger_state.zswap_tree t
 WHERE t.height <= $2::bigint
   AND t.height >= COALESCE((SELECT max(p.height) FROM core_ledger_state.zswap_tree p WHERE p.height <= $1::bigint), $1::bigint)
 ORDER BY t.height`;

/**
 * The zswap tree rows that give the tree from `from` to `to`: the last row at or below `from`, and each row above it up
 * to `to`, by height. One statement, on the table's primary key. Needs `ledger-state`.
 */
export async function zswapTreeIn(read: Read, from: bigint, to: bigint): Promise<ZswapTreeRow[]> {
  return (await read.query(ZSWAP_TREE_IN_SQL, [from, to])).map((row) => ({
    height: BigInt(row.height as string),
    firstFree: BigInt(row.first_free as string),
    root: rootFromStored(row.root as Uint8Array),
  }));
}

/** An unshielded output a span created (`side` `created`) or spent (`spent`). */
export interface UnshieldedRow {
  readonly side: "created" | "spent";
  /** The block that created it, or spent it. */
  readonly height: bigint;
  /** The transaction that created it, or spent it. */
  readonly txIndex: number;
  readonly intentHash: Uint8Array;
  readonly outputNo: number;
  readonly owner: Uint8Array;
  readonly tokenType: Uint8Array;
  readonly value: bigint;
  readonly createdHeight: bigint;
  readonly createdTxIndex: number;
}

const OUTPUT_COLUMNS = `o.intent_hash, o.output_no, o.owner, o.token_type, o.value::text AS value, o.height::text AS created_height,
    o.tx_index AS created_tx_index`;
/**
 * $1: the first height; $2: the last height. The outputs created in the span, through the module's index on
 * `(height, tx_index, seq)`, and those spent in it, through its partial index on `(spent_height, spent_tx_index)`: the
 * created ones by transaction and `seq`, the spent ones by spending transaction, intent hash and output number.
 */
export const UNSHIELDED_IN_SQL = `SELECT u.side, u.at_height::text AS at_height, u.at_tx_index, u.intent_hash, u.output_no, u.owner, u.token_type,
    u.value, u.created_height, u.created_tx_index FROM (
  SELECT 'created' AS side, o.height AS at_height, o.tx_index AS at_tx_index, o.seq, ${OUTPUT_COLUMNS}
    FROM core_unshielded.outputs o WHERE o.height >= $1::bigint AND o.height <= $2::bigint
  UNION ALL
  SELECT 'spent' AS side, o.spent_height AS at_height, o.spent_tx_index AS at_tx_index, NULL AS seq, ${OUTPUT_COLUMNS}
    FROM core_unshielded.outputs o WHERE o.spent_height IS NOT NULL AND o.spent_height >= $1::bigint AND o.spent_height <= $2::bigint
) u ORDER BY u.at_height, u.side, u.at_tx_index, u.seq, u.intent_hash, u.output_no`;

/**
 * The unshielded outputs created or spent from `from` to `to` (one created and spent in the span comes twice), by
 * height, then created before spent, each side in its order. One statement. Needs `unshielded-outputs`.
 */
export async function unshieldedIn(read: Read, from: bigint, to: bigint): Promise<UnshieldedRow[]> {
  return (await read.query(UNSHIELDED_IN_SQL, [from, to])).map((row) => ({
    side: row.side as UnshieldedRow["side"],
    height: BigInt(row.at_height as string),
    txIndex: Number(row.at_tx_index),
    intentHash: row.intent_hash as Uint8Array,
    outputNo: Number(row.output_no),
    owner: row.owner as Uint8Array,
    tokenType: row.token_type as Uint8Array,
    value: BigInt(row.value as string),
    createdHeight: BigInt(row.created_height as string),
    createdTxIndex: Number(row.created_tx_index),
  }));
}

/** A contract action of a span, with the regular transaction it names. */
export interface ContractActionRow {
  readonly height: bigint;
  readonly eventIndex: number;
  readonly kind: "call" | "maintain" | "deploy";
  readonly address: Uint8Array;
  /** The index of the regular transaction at the event's height and phase; null where none is stored. */
  readonly txIndex: number | null;
  /** The event's transaction hash. */
  readonly txHash: Uint8Array;
  /** The hash of that transaction as `transactions` stores it; null where none is stored. */
  readonly storedHash: Uint8Array | null;
}

const ACTION_COLUMNS = `a.height::text AS height, a.event_index, a.kind, a.contract_address, a.tx_hash, t.tx_index, t.tx_hash AS stored_hash
  FROM core_chain_events.contract_actions a
  LEFT JOIN core_block_parsed.transactions t ON t.height = a.height AND t.phase_index = a.phase_index AND t.kind = 'regular'`;
/**
 * $1: the first height; $2: the last height. The span's contract actions on the primary key of `contract_actions`, each
 * with the regular transaction at its height and phase, by height, transaction and event.
 */
export const CONTRACT_ACTIONS_IN_SQL = `SELECT ${ACTION_COLUMNS}
 WHERE a.height >= $1::bigint AND a.height <= $2::bigint ORDER BY a.height, t.tx_index, a.event_index`;
/** As {@link CONTRACT_ACTIONS_IN_SQL}, for the contracts of $3 only. */
export const CONTRACT_ACTIONS_OF_SQL = `SELECT ${ACTION_COLUMNS}
 WHERE a.height >= $1::bigint AND a.height <= $2::bigint AND a.contract_address = ANY($3::bytea[]) ORDER BY a.height, t.tx_index, a.event_index`;

/**
 * The contract actions stored from `from` to `to` (of `addresses` only, when given), by height, transaction and event.
 * One statement. Needs `chain-events` and `block-parsed`.
 */
export async function contractActionsIn(read: Read, from: bigint, to: bigint, addresses?: readonly Uint8Array[]): Promise<ContractActionRow[]> {
  const rows = addresses === undefined ? await read.query(CONTRACT_ACTIONS_IN_SQL, [from, to]) : await read.query(CONTRACT_ACTIONS_OF_SQL, [from, to, [...addresses]]);
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    eventIndex: Number(row.event_index),
    kind: row.kind as ContractActionRow["kind"],
    address: row.contract_address as Uint8Array,
    txIndex: row.tx_index === null || row.tx_index === undefined ? null : Number(row.tx_index),
    txHash: row.tx_hash as Uint8Array,
    storedHash: (row.stored_hash as Uint8Array | null | undefined) ?? null,
  }));
}

/** A contract's state after a block of a span, as `core_contract_states.states` records it. */
export interface ContractStateRow {
  readonly height: bigint;
  readonly address: Uint8Array;
  readonly stateKey: Uint8Array;
  /** The ledger version in force at the height: the last `runtimes` row at or below it; null where none is. */
  readonly ledger: string | null;
}

const STATE_COLUMNS = `s.height::text AS height, s.contract_address, s.state_key,
    (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= s.height ORDER BY r.height DESC LIMIT 1) AS ledger_version
  FROM core_contract_states.states s`;
/**
 * $1: the first height; $2: the last height. The span's end-of-block states through the module's index on
 * `(height, contract_address)`, by height and address.
 */
export const CONTRACT_STATES_IN_SQL = `SELECT ${STATE_COLUMNS}
 WHERE s.height >= $1::bigint AND s.height <= $2::bigint ORDER BY s.height, s.contract_address`;
/** As {@link CONTRACT_STATES_IN_SQL}, for the contracts of $3 only, on the primary key `(contract_address, height)`. */
export const CONTRACT_STATES_OF_SQL = `SELECT ${STATE_COLUMNS}
 WHERE s.contract_address = ANY($3::bytea[]) AND s.height >= $1::bigint AND s.height <= $2::bigint ORDER BY s.height, s.contract_address`;

/**
 * The end-of-block contract states stored from `from` to `to` (of `addresses` only, when given), by height then
 * address, each with the ledger version in force at its height. One statement. Needs `contract-states`.
 */
export async function contractStatesIn(read: Read, from: bigint, to: bigint, addresses?: readonly Uint8Array[]): Promise<ContractStateRow[]> {
  const rows = addresses === undefined ? await read.query(CONTRACT_STATES_IN_SQL, [from, to]) : await read.query(CONTRACT_STATES_OF_SQL, [from, to, [...addresses]]);
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    address: row.contract_address as Uint8Array,
    stateKey: row.state_key as Uint8Array,
    ledger: (row.ledger_version as string | null | undefined) ?? null,
  }));
}

/** A contract's state after one transaction of a block of a span, as `core_contract_tx_states.states` records it. */
export interface ContractTxStateRow {
  readonly height: bigint;
  readonly address: Uint8Array;
  readonly txIndex: number;
  readonly stateKey: Uint8Array;
}

/**
 * $1: the first height; $2: the last height. The span's states after each transaction through the module's index on
 * `height`, by height, address and transaction.
 */
export const CONTRACT_TX_STATES_IN_SQL = `SELECT t.height::text AS height, t.contract_address, t.tx_index, t.state_key
  FROM core_contract_tx_states.states t
 WHERE t.height >= $1::bigint AND t.height <= $2::bigint ORDER BY t.height, t.contract_address, t.tx_index`;
/** As {@link CONTRACT_TX_STATES_IN_SQL}, for the contracts of $3 only. */
export const CONTRACT_TX_STATES_OF_SQL = `SELECT t.height::text AS height, t.contract_address, t.tx_index, t.state_key
  FROM core_contract_tx_states.states t
 WHERE t.height >= $1::bigint AND t.height <= $2::bigint AND t.contract_address = ANY($3::bytea[])
 ORDER BY t.height, t.contract_address, t.tx_index`;

/**
 * The states after each transaction stored from `from` to `to` (of `addresses` only, when given), by height, address
 * and transaction. One statement. Needs `contract-tx-states`.
 */
export async function contractTxStatesIn(read: Read, from: bigint, to: bigint, addresses?: readonly Uint8Array[]): Promise<ContractTxStateRow[]> {
  const rows = addresses === undefined ? await read.query(CONTRACT_TX_STATES_IN_SQL, [from, to]) : await read.query(CONTRACT_TX_STATES_OF_SQL, [from, to, [...addresses]]);
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    address: row.contract_address as Uint8Array,
    txIndex: Number(row.tx_index),
    stateKey: row.state_key as Uint8Array,
  }));
}
