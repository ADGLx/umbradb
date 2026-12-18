import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_MODULES } from "../../src/cli/build-modules.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { a109Scenario, runRange } from "./contract-data-checks.js";
import { PATIENCE_MS } from "./ingest-harness.js";
import { coreTables, type TableShape } from "./schema-catalog.js";

/**
 * The core schemas as a process creates them, against the expected tables below, on PostgreSQL 18: the process runs the
 * synthetic chain of `./contract-data-checks.ts` (`a109Scenario`, a contract deployed and called on ledger 9) with
 * two sets of core modules, the backbone alone and every core module. Then, read
 * from PostgreSQL's catalog (`./schema-catalog.ts`):
 * - the tables of the core schemas (`core_*`, `contract_logs`) are exactly the expected ones for that set, none extra
 *   and none missing; `core_chain.migrations` and the change-capture tables `core_digest_shadow.t_*` are checked by
 *   their names' form only, and `core_unshielded`'s tables by name only (their columns are not compared);
 * - each expected table has exactly its columns (name, type, `NOT NULL`), its constraints (primary key, unique,
 *   checks, foreign keys) and its other indexes;
 * - no table of a core schema is partitioned or a partition, and no relation there is named as a partition is
 *   (`_p<n>`, `_default`).
 *
 * The expected tables are data, written from the specification's schema. The `CHECK`s on `numeric` and `jsonb`
 * columns that call `core_chain.numeric_ok` and `core_chain.jsonb_numbers_ok` are the determinism rules' (added at
 * startup, `src/deterministic-postgresql/checks.ts`), not a migration's.
 */

const postgres = PROCESS_BACKENDS.find((backend) => backend.kind === "postgres") as ProcessBackend;

/** Every core module. */
const EVERY_CORE: readonly ModuleDeclaration[] = CORE_MODULES;

/** A table as expected: its columns, constraints and other indexes, as the catalog gives them. */
type Expected = Omit<TableShape, "kind" | "partition">;

/** The tables as the specification's schema defines them. */
const FINAL: Readonly<Record<string, Expected>> = {
  "contract_logs.logs": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "log_index integer NOT NULL",
      "contract_address bytea NOT NULL",
      "entry_point bytea NOT NULL",
      "logical_segment integer NOT NULL",
      "log_version bigint NOT NULL",
      "event_type text NOT NULL",
      "data bytea NOT NULL",
      "physical_segment integer",
    ],
    constraints: [
      "CHECK (((log_version >= 0) AND (log_version <= '4294967295'::bigint)))",
      "CHECK (((physical_segment >= 0) AND (physical_segment <= 65535)))",
      "CHECK ((event_type = ANY (ARRAY['ShieldedSpend'::text, 'ShieldedReceive'::text, 'ShieldedMint'::text, 'ShieldedBurn'::text, 'UnshieldedSpend'::text, 'UnshieldedReceive'::text, 'UnshieldedMint'::text, 'UnshieldedBurn'::text, 'Paused'::text, 'Unpaused'::text, 'Misc'::text])))",
      "CHECK ((height >= 0))",
      "CHECK ((log_index >= 0))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, log_index)",
    ],
    indexes: [],
  },
  "contract_logs.unresolved": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "log_index integer NOT NULL",
      "contract_address bytea NOT NULL",
      "entry_point bytea NOT NULL",
      "reason text NOT NULL",
      "segment integer NOT NULL",
      "fallible boolean NOT NULL",
      "call_index bigint NOT NULL",
      "op_index bigint NOT NULL",
    ],
    constraints: [
      "CHECK (((segment >= 0) AND (segment <= 65535)))",
      "CHECK ((call_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((log_index >= 0))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((op_index >= 0))",
      "CHECK ((reason = ANY (ARRAY['not-a-literal'::text, 'conditional'::text])))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, log_index)",
    ],
    indexes: [],
  },
  "core_block_commit.blocks": {
    columns: [
      "height bigint NOT NULL",
      "hash bytea NOT NULL",
      "block_time timestamp with time zone NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(hash) = 32))",
      "PRIMARY KEY (height)",
      "UNIQUE (hash)",
    ],
    indexes: [],
  },
  "core_block_commit.runtimes": {
    columns: [
      "height bigint NOT NULL",
      "spec_version integer NOT NULL",
      "ledger_version text NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((ledger_version <> ''::text))",
      "CHECK ((spec_version >= 0))",
      "PRIMARY KEY (height)",
    ],
    indexes: [],
  },
  "core_block_parsed.transactions": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "size integer NOT NULL",
      "event_index integer",
      "phase_index integer",
      "tx_hash bytea NOT NULL",
      "kind text NOT NULL",
      "outcome text NOT NULL",
    ],
    constraints: [
      "CHECK (((event_index IS NOT NULL) OR (height = 0)))",
      "CHECK (((phase_index IS NOT NULL) OR (kind = 'system'::text) OR (height = 0)))",
      "CHECK (((phase_index IS NULL) OR (event_index IS NOT NULL)))",
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((kind = ANY (ARRAY['regular'::text, 'system'::text])))",
      "CHECK ((octet_length(tx_hash) = 32))",
      "CHECK ((outcome = ANY (ARRAY['success'::text, 'partial'::text, 'failure'::text])))",
      "CHECK ((phase_index >= 0))",
      "CHECK ((size > 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index)",
    ],
    indexes: [],
  },
  "core_chain.config": {
    columns: [
      "entry_id text NOT NULL",
      "start bigint NOT NULL",
      "stop bigint",
      "version text NOT NULL",
      "data jsonb",
      "data_hash bytea",
      "provides text[] NOT NULL",
    ],
    constraints: [
      "CHECK ((((data IS NULL) AND (data_hash IS NULL)) OR ((data IS NOT NULL) AND (octet_length(data_hash) = 32))))",
      "CHECK (((entry_id <> 'core'::text) OR (stop IS NULL)))",
      "CHECK ((start >= 0))",
      "CHECK ((stop >= start))",
      "PRIMARY KEY (entry_id, start)",
    ],
    indexes: [],
  },
  "core_chain.identity": {
    columns: [
      "id smallint NOT NULL",
      "genesis_hash bytea NOT NULL",
      "start_height bigint NOT NULL",
      "start_parent_hash bytea",
    ],
    constraints: [
      "CHECK ((id = 1))",
      "CHECK ((octet_length(genesis_hash) = 32))",
      "CHECK ((octet_length(start_parent_hash) = 32))",
      "CHECK ((start_height >= 0))",
      "PRIMARY KEY (id)",
    ],
    indexes: [],
  },
  "core_chain_events.authority_sets": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "authorities bytea[] NOT NULL",
      "weights numeric[] NOT NULL",
    ],
    constraints: [
      "CHECK ((cardinality(authorities) = cardinality(weights)))",
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK (core_chain.numeric_ok(weights))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_chain_events.cnight_observations": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "phase_index integer NOT NULL",
      "kind text NOT NULL",
      "dust_public_key bytea NOT NULL",
      "cardano_reward_address bytea NOT NULL",
      "utxo_tx_hash bytea",
      "utxo_index integer",
    ],
    constraints: [
      "CHECK (((kind = ANY (ARRAY['mapping-added'::text, 'mapping-removed'::text])) = (utxo_tx_hash IS NOT NULL)))",
      "CHECK (((utxo_tx_hash IS NULL) = (utxo_index IS NULL)))",
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((kind = ANY (ARRAY['registration'::text, 'deregistration'::text, 'mapping-added'::text, 'mapping-removed'::text])))",
      "CHECK ((octet_length(utxo_tx_hash) = 32))",
      "CHECK ((phase_index >= 0))",
      "CHECK ((utxo_index >= 0))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_chain_events.cnight_transactions": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "phase_index integer NOT NULL",
      "tx_hash bytea NOT NULL",
      "cardano_block_hash bytea NOT NULL",
      "cardano_tx_index bigint NOT NULL",
      "utxo_offset integer",
    ],
    constraints: [
      "CHECK (((cardano_tx_index >= 0) AND (cardano_tx_index < '4294967296'::bigint)))",
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(cardano_block_hash) = 32))",
      "CHECK ((octet_length(tx_hash) = 32))",
      "CHECK ((phase_index >= 0))",
      "CHECK ((utxo_offset >= 0))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_chain_events.contract_actions": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "phase_index integer NOT NULL",
      "tx_hash bytea NOT NULL",
      "kind text NOT NULL",
      "contract_address bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((kind = ANY (ARRAY['call'::text, 'maintain'::text, 'deploy'::text])))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((octet_length(tx_hash) = 32))",
      "CHECK ((phase_index >= 0))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_chain_events.extrinsics": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "extrinsic_index integer NOT NULL",
      "class text NOT NULL",
      "pays_fee boolean NOT NULL",
      "ref_time numeric NOT NULL",
      "proof_size numeric NOT NULL",
      "error jsonb",
    ],
    constraints: [
      "CHECK (((proof_size >= (0)::numeric) AND (proof_size < '18446744073709551616'::numeric)))",
      "CHECK (((ref_time >= (0)::numeric) AND (ref_time < '18446744073709551616'::numeric)))",
      "CHECK ((class = ANY (ARRAY['normal'::text, 'operational'::text, 'mandatory'::text])))",
      "CHECK ((event_index >= 0))",
      "CHECK ((extrinsic_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK (core_chain.jsonb_numbers_ok(error))",
      "CHECK (core_chain.numeric_ok(proof_size))",
      "CHECK (core_chain.numeric_ok(ref_time))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_chain_events.other_events": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "phase text NOT NULL",
      "phase_index integer",
      "pallet text NOT NULL",
      "name text NOT NULL",
      "fields jsonb NOT NULL",
      "topics bytea[] NOT NULL",
    ],
    constraints: [
      "CHECK (((phase = 'apply-extrinsic'::text) = (phase_index IS NOT NULL)))",
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((name <> ''::text))",
      "CHECK ((pallet <> ''::text))",
      "CHECK ((phase = ANY (ARRAY['initialization'::text, 'apply-extrinsic'::text, 'finalization'::text])))",
      "CHECK ((phase_index >= 0))",
      "CHECK (core_chain.jsonb_numbers_ok(fields))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_chain_events.sessions": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "session_index bigint NOT NULL",
    ],
    constraints: [
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((session_index >= 0))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_chain_events.system_transactions": {
    columns: [
      "height bigint NOT NULL",
      "event_index integer NOT NULL",
      "phase_index integer NOT NULL",
      "tx_hash bytea NOT NULL",
      "body bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(tx_hash) = 32))",
      "CHECK ((phase_index >= 0))",
      "PRIMARY KEY (height, event_index)",
    ],
    indexes: [],
  },
  "core_contract_states.states": {
    columns: [
      "contract_address bytea NOT NULL",
      "height bigint NOT NULL",
      "state_key bytea NOT NULL",
      "zswap_state_key bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((octet_length(state_key) = 32))",
      "CHECK ((octet_length(zswap_state_key) = 32))",
      "PRIMARY KEY (contract_address, height)",
    ],
    indexes: [],
  },
  "core_contract_tx_states.states": {
    columns: [
      "contract_address bytea NOT NULL",
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "state_key bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((octet_length(state_key) = 32))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (contract_address, height, tx_index)",
    ],
    indexes: [],
  },
  "core_digest.checkpoints": {
    columns: [
      "height bigint NOT NULL",
      "schema text NOT NULL",
      "table text NOT NULL",
      "digest bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((octet_length(digest) = 32))",
      "PRIMARY KEY (height, schema, \"table\")",
    ],
    indexes: [],
  },
  "core_digest.tables": {
    columns: [
      "schema text NOT NULL",
      "table text NOT NULL",
      "height bigint NOT NULL",
      "digest bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((octet_length(digest) = 32))",
      "PRIMARY KEY (schema, \"table\")",
    ],
    indexes: [],
  },
  "core_dust_generations.first_coins": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "event_index integer NOT NULL",
      "logical_segment integer NOT NULL",
      "physical_segment integer NOT NULL",
      "initial_value numeric NOT NULL",
      "owner bytea NOT NULL",
      "nonce bytea NOT NULL",
      "initial_nonce bytea NOT NULL",
      "creation_time bigint NOT NULL",
      "commitment_index bigint NOT NULL",
      "commitment bytea NOT NULL",
      "generation_index bigint NOT NULL",
      "night_value numeric NOT NULL",
      "generation_leaf bytea NOT NULL",
    ],
    constraints: [
      "CHECK (((initial_value >= (0)::numeric) AND (initial_value < '340282366920938463463374607431768211456'::numeric)))",
      "CHECK (((night_value >= (0)::numeric) AND (night_value < '340282366920938463463374607431768211456'::numeric)))",
      "CHECK ((commitment_index >= 0))",
      "CHECK ((creation_time >= 0))",
      "CHECK ((event_index >= 0))",
      "CHECK ((generation_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((octet_length(commitment) = 32))",
      "CHECK ((octet_length(generation_leaf) = 32))",
      "CHECK ((octet_length(initial_nonce) = 32))",
      "CHECK ((octet_length(nonce) = 32))",
      "CHECK ((octet_length(owner) = 32))",
      "CHECK ((physical_segment >= 0))",
      "CHECK ((tx_index >= 0))",
      "CHECK (core_chain.numeric_ok(initial_value))",
      "CHECK (core_chain.numeric_ok(night_value))",
      "PRIMARY KEY (height, tx_index, event_index)",
    ],
    indexes: [
      "CREATE INDEX first_coins_by_generation ON core_dust_generations.first_coins USING btree (generation_index, height)",
    ],
  },
  "core_dust_generations.updates": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "event_index integer NOT NULL",
      "logical_segment integer NOT NULL",
      "physical_segment integer NOT NULL",
      "generation_index bigint NOT NULL",
      "dtime bigint NOT NULL",
      "generation_leaf bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((dtime >= 0))",
      "CHECK ((event_index >= 0))",
      "CHECK ((generation_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((octet_length(generation_leaf) = 32))",
      "CHECK ((physical_segment >= 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, event_index)",
    ],
    indexes: [
      "CREATE INDEX updates_by_generation ON core_dust_generations.updates USING btree (generation_index, height)",
    ],
  },
  "core_dust_spends.spends": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "event_index integer NOT NULL",
      "logical_segment integer NOT NULL",
      "physical_segment integer NOT NULL",
      "nullifier bytea NOT NULL",
      "declared_time bigint NOT NULL",
      "fee numeric NOT NULL",
      "commitment bytea NOT NULL",
      "commitment_index bigint NOT NULL",
    ],
    constraints: [
      "CHECK (((fee >= (0)::numeric) AND (fee < '340282366920938463463374607431768211456'::numeric)))",
      "CHECK ((commitment_index >= 0))",
      "CHECK ((declared_time >= 0))",
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((octet_length(commitment) = 32))",
      "CHECK ((octet_length(nullifier) = 32))",
      "CHECK ((physical_segment >= 0))",
      "CHECK ((tx_index >= 0))",
      "CHECK (core_chain.numeric_ok(fee))",
      "PRIMARY KEY (height, tx_index, event_index)",
    ],
    indexes: [],
  },
  "core_ledger_parameters.changes": {
    columns: [
      "height bigint NOT NULL",
      "global_ttl bigint NOT NULL",
      "shielded_root_ttl bigint NOT NULL",
      "night_dust_ratio numeric NOT NULL",
      "generation_decay_rate bigint NOT NULL",
      "dust_grace_period bigint NOT NULL",
      "parameters bytea NOT NULL",
      "fee_prices_offset integer NOT NULL",
    ],
    constraints: [
      "CHECK (((fee_prices_offset >= 0) AND ((fee_prices_offset + 80) <= octet_length(parameters))))",
      "CHECK (((generation_decay_rate >= 0) AND (generation_decay_rate < '4294967296'::bigint)))",
      "CHECK (((night_dust_ratio >= (0)::numeric) AND (night_dust_ratio < '18446744073709551616'::numeric)))",
      "CHECK ((dust_grace_period >= 0))",
      "CHECK ((global_ttl >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((shielded_root_ttl >= 0))",
      "CHECK (core_chain.numeric_ok(night_dust_ratio))",
      "PRIMARY KEY (height)",
    ],
    indexes: [],
  },
  "core_ledger_parameters.fee_prices": {
    columns: [
      "height bigint NOT NULL",
      "fee_prices bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(fee_prices) = 80))",
      "PRIMARY KEY (height)",
    ],
    indexes: [],
  },
  "core_ledger_state.contract_deploys": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "event_index integer NOT NULL",
      "logical_segment integer NOT NULL",
      "physical_segment integer NOT NULL",
      "contract_address bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((physical_segment >= 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, event_index)",
      "UNIQUE (contract_address)",
    ],
    indexes: [],
  },
  "core_ledger_state.dust_commitment_tree": {
    columns: [
      "height bigint NOT NULL",
      "first_free bigint NOT NULL",
      "root bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((first_free >= 0))",
      "CHECK ((height >= 0))",
      "PRIMARY KEY (height)",
    ],
    indexes: [],
  },
  "core_ledger_state.dust_generation_tree": {
    columns: [
      "height bigint NOT NULL",
      "first_free bigint NOT NULL",
      "root bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((first_free >= 0))",
      "CHECK ((height >= 0))",
      "PRIMARY KEY (height)",
    ],
    indexes: [],
  },
  "core_ledger_state.nodes": {
    columns: [
      "node_key bytea NOT NULL",
      "data bytea NOT NULL",
      "children bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((octet_length(node_key) = 32))",
      "PRIMARY KEY (node_key)",
    ],
    indexes: [],
  },
  "core_ledger_state.other_events": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "event_index integer NOT NULL",
      "logical_segment integer NOT NULL",
      "physical_segment integer NOT NULL",
      "kind text NOT NULL",
    ],
    constraints: [
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((kind = 'param-change'::text))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((physical_segment >= 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, event_index)",
    ],
    indexes: [],
  },
  "core_ledger_state.ref_counts": {
    columns: [
      "node_key bytea NOT NULL",
      "count integer NOT NULL",
    ],
    constraints: [
      "CHECK ((count > 0))",
      "CHECK ((octet_length(node_key) = 32))",
      "PRIMARY KEY (node_key)",
    ],
    indexes: [],
  },
  "core_ledger_state.root_counts": {
    columns: [
      "node_key bytea NOT NULL",
      "count integer NOT NULL",
    ],
    constraints: [
      "CHECK ((count > 0))",
      "CHECK ((octet_length(node_key) = 32))",
      "PRIMARY KEY (node_key)",
    ],
    indexes: [],
  },
  "core_ledger_state.segment_results": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "segment integer NOT NULL",
      "success boolean NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((segment >= 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, segment)",
    ],
    indexes: [],
  },
  "core_ledger_state.states": {
    columns: [
      "height bigint NOT NULL",
      "state_key bytea NOT NULL",
      "state_root bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(state_key) = 32))",
      "PRIMARY KEY (height)",
    ],
    indexes: [],
  },
  "core_ledger_state.unreferenced": {
    columns: [
      "node_key bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((octet_length(node_key) = 32))",
      "PRIMARY KEY (node_key)",
    ],
    indexes: [],
  },
  "core_ledger_state.zswap_inputs": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "event_index integer NOT NULL",
      "logical_segment integer NOT NULL",
      "physical_segment integer NOT NULL",
      "nullifier bytea NOT NULL",
      "contract_address bytea",
    ],
    constraints: [
      "CHECK ((event_index >= 0))",
      "CHECK ((height >= 0))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((octet_length(nullifier) = 32))",
      "CHECK ((physical_segment >= 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, event_index)",
    ],
    indexes: [],
  },
  "core_ledger_state.zswap_outputs": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "event_index integer NOT NULL",
      "logical_segment integer NOT NULL",
      "physical_segment integer NOT NULL",
      "commitment bytea NOT NULL",
      "tree_index bigint NOT NULL",
      "contract_address bytea",
      "evidence text NOT NULL",
      "ciphertext bytea",
    ],
    constraints: [
      "CHECK (((evidence = 'ciphertext'::text) = (ciphertext IS NOT NULL)))",
      "CHECK ((event_index >= 0))",
      "CHECK ((evidence = ANY (ARRAY['ciphertext'::text, 'public'::text, 'none'::text])))",
      "CHECK ((height >= 0))",
      "CHECK ((logical_segment >= 0))",
      "CHECK ((octet_length(ciphertext) = 224))",
      "CHECK ((octet_length(commitment) = 32))",
      "CHECK ((octet_length(contract_address) = 32))",
      "CHECK ((physical_segment >= 0))",
      "CHECK ((tree_index >= 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, event_index)",
    ],
    indexes: [],
  },
  "core_ledger_state.zswap_tree": {
    columns: [
      "height bigint NOT NULL",
      "first_free bigint NOT NULL",
      "root bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((first_free >= 0))",
      "CHECK ((height >= 0))",
      "PRIMARY KEY (height)",
    ],
    indexes: [],
  },
  "core_tx_identifiers.identifiers": {
    columns: [
      "height bigint NOT NULL",
      "tx_index integer NOT NULL",
      "seq integer NOT NULL",
      "identifier bytea NOT NULL",
    ],
    constraints: [
      "CHECK ((height >= 0))",
      "CHECK ((octet_length(identifier) > 0))",
      "CHECK ((seq >= 0))",
      "CHECK ((tx_index >= 0))",
      "PRIMARY KEY (height, tx_index, seq)",
    ],
    indexes: [
      "CREATE INDEX identifiers_identifier ON core_tx_identifiers.identifiers USING btree (identifier)",
    ],
  },
};

const EXPECTED: Readonly<Record<string, Expected>> = FINAL;

/** Tables the runtime creates, neither expected nor refused: the migration records and the change-capture tables. */
const RUNTIME_TABLES = /^(core_chain\.migrations|core_digest_shadow\.t_[0-9a-f]{32})$/;

/** `core-unshielded`'s tables, expected by name only where that module runs: their columns are the module's own. */
const UNSHIELDED_TABLES = ["core_unshielded.outputs"];

/** The tables of the backbone alone. */
const BACKBONE_TABLES = ["core_block_commit.blocks", "core_block_commit.runtimes", "core_chain.config", "core_chain.identity", "core_digest.checkpoints", "core_digest.tables"];

/** Relations of the core schemas named as a partition is: `<table>_p<n>` or `<table>_default`, of any kind. */
const PARTITION_NAMES_SQL = `SELECT n.nspname || '.' || c.relname AS name FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE (n.nspname LIKE 'core\\_%' OR n.nspname = 'contract_logs') AND c.relname ~ '_(p[0-9]+|default)$'
  ORDER BY 1`;

/** What the core schemas of `db` hold that differs from `expected` (by `schema.table`), as readable lines. */
async function problems(db: ProcessDatabase, expected: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  const tables = await coreTables(db);
  for (const [name, shape] of tables) {
    if (shape.kind !== "r" || shape.partition) found.push(`${name} is ${shape.kind === "p" ? "partitioned" : "a partition"}`);
  }
  const named = [...tables.keys()].filter((name) => !RUNTIME_TABLES.test(name));
  for (const name of named) if (!expected.includes(name)) found.push(`${name} is not expected`);
  for (const name of expected) if (!tables.has(name)) found.push(`${name} is missing`);
  for (const name of named) {
    const want = EXPECTED[name];
    const shape = tables.get(name);
    if (want === undefined || shape === undefined) continue;
    for (const key of ["columns", "constraints", "indexes"] as const) {
      const extra = shape[key].filter((item) => !want[key].includes(item));
      const missing = want[key].filter((item) => !shape[key].includes(item));
      for (const item of extra) found.push(`${name}: ${key} has ${item}, not expected`);
      for (const item of missing) found.push(`${name}: ${key} lacks ${item}`);
      if (extra.length === 0 && missing.length === 0 && shape[key].join("\n") !== want[key].join("\n")) {
        found.push(`${name}: ${key} in another order: ${shape[key].join(", ")}`);
      }
    }
  }
  for (const row of await db.query(PARTITION_NAMES_SQL)) found.push(`${row.name as string} is named as a partition`);
  return found;
}

describe("the core schemas on PostgreSQL 18", () => {
  beforeAll(() => postgres.start(), 180_000);
  afterAll(() => postgres.stop(), 60_000);

  it.each([
    ["the backbone alone", [] as readonly ModuleDeclaration[], BACKBONE_TABLES],
    ["every core module with the full contract log provider", EVERY_CORE, [...Object.keys(EXPECTED), ...UNSHIELDED_TABLES]],
  ])("%s: exactly the expected tables, each with its columns, constraints and indexes; none partitioned", async (_name, core, expected) => {
    const scenario = await a109Scenario();
    const db = await postgres.database();
    const ran = await runRange(db, scenario.scenario.records, scenario.scenario.head, { core });
    expect(ran.halt).toBeUndefined();
    expect(await problems(db, expected)).toEqual([]);
  }, PATIENCE_MS * 2);
});
