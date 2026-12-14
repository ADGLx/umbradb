/**
 * The SQL of `core-chain-events` (`./core-chain-events.ts`): its tables, its migration, and the statements it writes
 * each block's events with.
 *
 * **The tables** hold each event once, keyed `(height, event_index)` with `event_index` its place in the block's
 * `System::Events`, as its parsed fields, never as the record's bytes:
 * - seven typed tables, one per event name or names with the same fields, with one column per field
 *   (`./shapes.ts` gives each table's shape and the row an event of that shape has);
 * - `other_events`, every other event with its phase, its phase index, its pallet and name, its fields as canonical
 *   JSON (`./scale-value.ts`) and its topics: an event of a name no typed table takes, of a typed table's name in
 *   another shape, with topics, or `TxApplied`, `TxPartialSuccess` or `UnshieldedTokens` in another shape.
 *
 * `Midnight::TxApplied`, `TxPartialSuccess` and `UnshieldedTokens` of the protocol's shape have no row: the
 * transaction's row holds its outcome (`core-block-parsed`), and `core-unshielded` holds the outputs.
 *
 * A typed table of apply-extrinsic events stores the phase index as the chain stamped it, `ApplyExtrinsic(i)`; only
 * `extrinsics.extrinsic_index` names an extrinsic, since `frame_system` emits `ExtrinsicSuccess` and `ExtrinsicFailed`
 * for exactly the extrinsic it applied. Every position goes through `checkedPosition`, so one above 2^31 − 1 stops the
 * block naming its column. The tables are append-only.
 */

import type { BlockWriteHandle } from "../../db/api.js";
import { checkedPosition } from "../positions.js";
import type { ChainEvent } from "./events.js";
import { canonicalJson } from "./scale-value.js";
import {
  type AuthoritySetRow,
  type CnightObservationRow,
  type CnightTransactionRow,
  type ContractActionRow,
  type ExtrinsicRow,
  routeChainEvent,
  type SessionRow,
  type SystemTransactionRow,
} from "./shapes.js";

/** The module's schema. */
export const CHAIN_EVENTS_SCHEMA = "core_chain_events";

/** Its eight tables, in the order the migration creates them. */
export const CHAIN_EVENTS_TABLES = Object.freeze([
  "extrinsics",
  "contract_actions",
  "system_transactions",
  "cnight_transactions",
  "cnight_observations",
  "authority_sets",
  "sessions",
  "other_events",
] as const);

const U32_LIMIT = 2n ** 32n;
const U64_LIMIT = 2n ** 64n;

const table = (name: (typeof CHAIN_EVENTS_TABLES)[number]): string => `${CHAIN_EVENTS_SCHEMA}.${name}`;

/**
 * `cnight_transactions.utxo_offset`, a `u32` the node gives, and how it is stored: the column's type and the range a
 * value must be in, kept together so the two never disagree. As `integer` its largest value is 2^31 − 1, and a larger
 * offset stops the block naming the column (`position-out-of-range`), never a database error.
 */
const UTXO_OFFSET = Object.freeze({
  column: "integer CHECK (utxo_offset >= 0)",
  value: (offset: number): number => checkedPosition(`${table("cnight_transactions")}.utxo_offset`, offset),
});

/** `core-chain-events`' migrations: applied once, recorded under `core-chain-events`, never changed. */
export const CORE_CHAIN_EVENTS_MIGRATIONS: readonly { readonly id: string; readonly sql: string }[] = Object.freeze([
  {
    id: "001",
    sql: `CREATE TABLE ${table("extrinsics")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  extrinsic_index integer NOT NULL CHECK (extrinsic_index >= 0),
  class text NOT NULL CHECK (class IN ('normal', 'operational', 'mandatory')),
  pays_fee boolean NOT NULL,
  ref_time numeric NOT NULL CHECK (ref_time >= 0 AND ref_time < ${U64_LIMIT}),
  proof_size numeric NOT NULL CHECK (proof_size >= 0 AND proof_size < ${U64_LIMIT}),
  error jsonb,
  PRIMARY KEY (height, event_index)
);
CREATE TABLE ${table("contract_actions")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  phase_index integer NOT NULL CHECK (phase_index >= 0),
  tx_hash bytea NOT NULL CHECK (octet_length(tx_hash) = 32),
  kind text NOT NULL CHECK (kind IN ('call', 'maintain', 'deploy')),
  contract_address bytea NOT NULL CHECK (octet_length(contract_address) = 32),
  PRIMARY KEY (height, event_index)
);
CREATE TABLE ${table("system_transactions")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  phase_index integer NOT NULL CHECK (phase_index >= 0),
  tx_hash bytea NOT NULL CHECK (octet_length(tx_hash) = 32),
  body bytea NOT NULL,
  PRIMARY KEY (height, event_index)
);
CREATE TABLE ${table("cnight_transactions")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  phase_index integer NOT NULL CHECK (phase_index >= 0),
  tx_hash bytea NOT NULL CHECK (octet_length(tx_hash) = 32),
  cardano_block_hash bytea NOT NULL CHECK (octet_length(cardano_block_hash) = 32),
  cardano_tx_index bigint NOT NULL CHECK (cardano_tx_index >= 0 AND cardano_tx_index < ${U32_LIMIT}),
  utxo_offset ${UTXO_OFFSET.column},
  PRIMARY KEY (height, event_index)
);
CREATE TABLE ${table("cnight_observations")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  phase_index integer NOT NULL CHECK (phase_index >= 0),
  kind text NOT NULL CHECK (kind IN ('registration', 'deregistration', 'mapping-added', 'mapping-removed')),
  dust_public_key bytea NOT NULL,
  cardano_reward_address bytea NOT NULL,
  utxo_tx_hash bytea CHECK (octet_length(utxo_tx_hash) = 32),
  utxo_index integer CHECK (utxo_index >= 0),
  CHECK ((kind IN ('mapping-added', 'mapping-removed')) = (utxo_tx_hash IS NOT NULL)),
  CHECK ((utxo_tx_hash IS NULL) = (utxo_index IS NULL)),
  PRIMARY KEY (height, event_index)
);
CREATE TABLE ${table("authority_sets")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  authorities bytea[] NOT NULL,
  weights numeric[] NOT NULL,
  CHECK (cardinality(authorities) = cardinality(weights)),
  PRIMARY KEY (height, event_index)
);
CREATE TABLE ${table("sessions")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  session_index bigint NOT NULL CHECK (session_index >= 0),
  PRIMARY KEY (height, event_index)
);
CREATE TABLE ${table("other_events")} (
  height bigint NOT NULL CHECK (height >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  phase text NOT NULL CHECK (phase IN ('initialization', 'apply-extrinsic', 'finalization')),
  phase_index integer CHECK (phase_index >= 0),
  pallet text NOT NULL CHECK (pallet <> ''),
  name text NOT NULL CHECK (name <> ''),
  fields jsonb NOT NULL,
  topics bytea[] NOT NULL,
  CHECK ((phase = 'apply-extrinsic') = (phase_index IS NOT NULL)),
  PRIMARY KEY (height, event_index)
);`,
  },
]);

/** A block's events, routed: each typed table's rows, and the events the generic table takes. */
export interface RoutedEvents {
  readonly extrinsics: ExtrinsicRow[];
  readonly contract_actions: ContractActionRow[];
  readonly system_transactions: SystemTransactionRow[];
  readonly cnight_transactions: CnightTransactionRow[];
  readonly cnight_observations: CnightObservationRow[];
  readonly authority_sets: AuthoritySetRow[];
  readonly sessions: SessionRow[];
  readonly other_events: ChainEvent[];
}

/** `events`, routed by their shapes (`./shapes.ts`, `routeChainEvent`); an event not stored is in none. */
export function routeChainEvents(events: readonly ChainEvent[]): RoutedEvents {
  const routed: RoutedEvents = {
    extrinsics: [],
    contract_actions: [],
    system_transactions: [],
    cnight_transactions: [],
    cnight_observations: [],
    authority_sets: [],
    sessions: [],
    other_events: [],
  };
  for (const event of events) {
    const route = routeChainEvent(event);
    if (route.table === null) continue;
    if (route.table === "other_events") routed.other_events.push(event);
    else (routed[route.table] as object[]).push(route.row);
  }
  return routed;
}

/** `column`'s positions, each through `checkedPosition` (`schema.table.column` names it). */
const positions = (name: (typeof CHAIN_EVENTS_TABLES)[number], column: string, values: readonly number[]): number[] =>
  values.map((value) => checkedPosition(`${table(name)}.${column}`, value));

/**
 * Lists of per-row arrays as one flat array and each row's bounds in it (1-based, inclusive): `unnest` flattens an
 * array of arrays, so each row takes its slice `flat[lo:hi]` instead; an empty list is `lo = hi + 1`, whose slice is
 * empty.
 */
function flattened<T>(lists: readonly (readonly T[])[]): { flat: T[]; lo: number[]; hi: number[] } {
  const flat: T[] = [];
  const lo: number[] = [];
  const hi: number[] = [];
  for (const items of lists) {
    lo.push(flat.length + 1);
    flat.push(...items);
    hi.push(flat.length);
  }
  return { flat, lo, hi };
}

const INSERT_EXTRINSICS = `INSERT INTO ${table("extrinsics")}
  (height, event_index, extrinsic_index, class, pays_fee, ref_time, proof_size, error)
  SELECT $1::bigint, r.event_index, r.extrinsic_index, r.class, r.pays_fee, r.ref_time, r.proof_size, r.error
  FROM unnest($2::integer[], $3::integer[], $4::text[], $5::boolean[], $6::numeric[], $7::numeric[], $8::jsonb[])
    AS r (event_index, extrinsic_index, class, pays_fee, ref_time, proof_size, error)`;

const INSERT_CONTRACT_ACTIONS = `INSERT INTO ${table("contract_actions")}
  (height, event_index, phase_index, tx_hash, kind, contract_address)
  SELECT $1::bigint, r.event_index, r.phase_index, r.tx_hash, r.kind, r.contract_address
  FROM unnest($2::integer[], $3::integer[], $4::bytea[], $5::text[], $6::bytea[])
    AS r (event_index, phase_index, tx_hash, kind, contract_address)`;

const INSERT_SYSTEM_TRANSACTIONS = `INSERT INTO ${table("system_transactions")}
  (height, event_index, phase_index, tx_hash, body)
  SELECT $1::bigint, r.event_index, r.phase_index, r.tx_hash, r.body
  FROM unnest($2::integer[], $3::integer[], $4::bytea[], $5::bytea[]) AS r (event_index, phase_index, tx_hash, body)`;

const INSERT_CNIGHT_TRANSACTIONS = `INSERT INTO ${table("cnight_transactions")}
  (height, event_index, phase_index, tx_hash, cardano_block_hash, cardano_tx_index, utxo_offset)
  SELECT $1::bigint, r.event_index, r.phase_index, r.tx_hash, r.cardano_block_hash, r.cardano_tx_index, r.utxo_offset
  FROM unnest($2::integer[], $3::integer[], $4::bytea[], $5::bytea[], $6::bigint[], $7::bigint[])
    AS r (event_index, phase_index, tx_hash, cardano_block_hash, cardano_tx_index, utxo_offset)`;

const INSERT_CNIGHT_OBSERVATIONS = `INSERT INTO ${table("cnight_observations")}
  (height, event_index, phase_index, kind, dust_public_key, cardano_reward_address, utxo_tx_hash, utxo_index)
  SELECT $1::bigint, r.event_index, r.phase_index, r.kind, r.dust_public_key, r.cardano_reward_address,
    r.utxo_tx_hash, r.utxo_index
  FROM unnest($2::integer[], $3::integer[], $4::text[], $5::bytea[], $6::bytea[], $7::bytea[], $8::integer[])
    AS r (event_index, phase_index, kind, dust_public_key, cardano_reward_address, utxo_tx_hash, utxo_index)`;

const INSERT_AUTHORITY_SETS = `INSERT INTO ${table("authority_sets")} (height, event_index, authorities, weights)
  SELECT $1::bigint, r.event_index, ($3::bytea[])[r.lo:r.hi], ($4::numeric[])[r.lo:r.hi]
  FROM unnest($2::integer[], $5::integer[], $6::integer[]) AS r (event_index, lo, hi)`;

const INSERT_SESSIONS = `INSERT INTO ${table("sessions")} (height, event_index, session_index)
  SELECT $1::bigint, r.event_index, r.session_index FROM unnest($2::integer[], $3::bigint[]) AS r (event_index, session_index)`;

const INSERT_OTHER_EVENTS = `INSERT INTO ${table("other_events")}
  (height, event_index, phase, phase_index, pallet, name, fields, topics)
  SELECT $1::bigint, r.event_index, r.phase, r.phase_index, r.pallet, r.name, r.fields, ($8::bytea[])[r.lo:r.hi]
  FROM unnest($2::integer[], $3::text[], $4::integer[], $5::text[], $6::text[], $7::jsonb[], $9::integer[], $10::integer[])
    AS r (event_index, phase, phase_index, pallet, name, fields, lo, hi)`;

/**
 * Inserts `events`, block `height`'s, routed by their shapes: one statement per table that has rows. Throws
 * `position-out-of-range` for a position (or `utxo_offset`) its `integer` column cannot hold, before any statement.
 */
export async function insertChainEvents(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  events: readonly ChainEvent[],
): Promise<void> {
  const routed = routeChainEvents(events);
  const statements: [string, unknown[]][] = [];
  const { extrinsics: ex, contract_actions: ca, system_transactions: st, cnight_transactions: ct } = routed;
  const { cnight_observations: co, authority_sets: as, sessions: se, other_events: oe } = routed;
  if (ex.length > 0) {
    statements.push([
      INSERT_EXTRINSICS,
      [
        height,
        positions(
          "extrinsics",
          "event_index",
          ex.map((row) => row.eventIndex),
        ),
        positions(
          "extrinsics",
          "extrinsic_index",
          ex.map((row) => row.extrinsicIndex),
        ),
        ex.map((row) => row.class),
        ex.map((row) => row.paysFee),
        ex.map((row) => row.refTime),
        ex.map((row) => row.proofSize),
        ex.map((row) => row.error),
      ],
    ]);
  }
  if (ca.length > 0) {
    statements.push([
      INSERT_CONTRACT_ACTIONS,
      [
        height,
        positions(
          "contract_actions",
          "event_index",
          ca.map((row) => row.eventIndex),
        ),
        positions(
          "contract_actions",
          "phase_index",
          ca.map((row) => row.phaseIndex),
        ),
        ca.map((row) => row.txHash),
        ca.map((row) => row.kind),
        ca.map((row) => row.contractAddress),
      ],
    ]);
  }
  if (st.length > 0) {
    statements.push([
      INSERT_SYSTEM_TRANSACTIONS,
      [
        height,
        positions(
          "system_transactions",
          "event_index",
          st.map((row) => row.eventIndex),
        ),
        positions(
          "system_transactions",
          "phase_index",
          st.map((row) => row.phaseIndex),
        ),
        st.map((row) => row.txHash),
        st.map((row) => row.body),
      ],
    ]);
  }
  if (ct.length > 0) {
    statements.push([
      INSERT_CNIGHT_TRANSACTIONS,
      [
        height,
        positions(
          "cnight_transactions",
          "event_index",
          ct.map((row) => row.eventIndex),
        ),
        positions(
          "cnight_transactions",
          "phase_index",
          ct.map((row) => row.phaseIndex),
        ),
        ct.map((row) => row.txHash),
        ct.map((row) => row.cardanoBlockHash),
        ct.map((row) => BigInt(row.cardanoTxIndex)),
        ct.map((row) => (row.utxoOffset === null ? null : BigInt(UTXO_OFFSET.value(row.utxoOffset)))),
      ],
    ]);
  }
  if (co.length > 0) {
    statements.push([
      INSERT_CNIGHT_OBSERVATIONS,
      [
        height,
        positions(
          "cnight_observations",
          "event_index",
          co.map((row) => row.eventIndex),
        ),
        positions(
          "cnight_observations",
          "phase_index",
          co.map((row) => row.phaseIndex),
        ),
        co.map((row) => row.kind),
        co.map((row) => row.dustPublicKey),
        co.map((row) => row.cardanoRewardAddress),
        co.map((row) => row.utxoTxHash),
        co.map((row) => row.utxoIndex),
      ],
    ]);
  }
  if (as.length > 0) {
    const authorities = flattened(as.map((row) => row.authorities));
    const weights = flattened(as.map((row) => row.weights));
    statements.push([
      INSERT_AUTHORITY_SETS,
      [
        height,
        positions(
          "authority_sets",
          "event_index",
          as.map((row) => row.eventIndex),
        ),
        authorities.flat,
        weights.flat,
        authorities.lo,
        authorities.hi,
      ],
    ]);
  }
  if (se.length > 0) {
    statements.push([
      INSERT_SESSIONS,
      [
        height,
        positions(
          "sessions",
          "event_index",
          se.map((row) => row.eventIndex),
        ),
        se.map((row) => BigInt(row.sessionIndex)),
      ],
    ]);
  }
  if (oe.length > 0) {
    const topics = flattened(oe.map((event) => event.topics));
    statements.push([
      INSERT_OTHER_EVENTS,
      [
        height,
        positions(
          "other_events",
          "event_index",
          oe.map((event) => event.index),
        ),
        oe.map((event) => event.phase),
        oe.map((event) =>
          event.phaseIndex === null ? null : checkedPosition(`${table("other_events")}.phase_index`, event.phaseIndex),
        ),
        oe.map((event) => event.pallet),
        oe.map((event) => event.name),
        oe.map((event) => canonicalJson(event.fields)),
        topics.flat,
        topics.lo,
        topics.hi,
      ],
    ]);
  }
  for (const [sql, params] of statements) await w.execute(sql, params);
}
