/**
 * The shapes of the chain events that have a table of their own, and of the three events that are not stored as events
 * (`Midnight::TxApplied`, `TxPartialSuccess` and `UnshieldedTokens`). Each matcher takes a decoded chain event
 * (`./events.ts`) and returns its typed row when the event has exactly its table's shape, or null when it does not. An
 * event no matcher takes is stored in the generic table with its fields as the block's metadata decoded them, so an
 * unknown shape never stops storage ({@link routeChainEvent}).
 *
 * **An event has a table's shape** when all of these hold:
 * - its pallet and name are one of the table's;
 * - its phase is the table's: `Grandpa::NewAuthorities` at finalization, `Session::NewSession` at initialization, every
 *   other under `ApplyExtrinsic(i)`;
 * - it has no topics;
 * - its fields are exactly the protocol's: every field present, no other field, each of the protocol's type;
 * - a contract address is exactly {@link CONTRACT_ADDRESS_TAG} followed by 32 bytes.
 *
 * **Types** are checked on the decoded value (`./scale-value.ts`), which renders a byte array or byte sequence as
 * bytes, an integer up to `u32` as a `number`, a wider one as a `bigint`, a variant without fields as its name, and a
 * struct as an object of its fields (a struct of one unnamed field as that field's value). So `[u8; N]` is checked as
 * exactly N bytes, `BoundedVec<u8, N>` as at most N bytes, `u16` and `u32` as a `number` in their range, `u64` and
 * `u128` as a `bigint` in their range, and an enum as one of its variants' names. A type change that leaves every value
 * of the same form (a `[u8; 32]` becoming a `Vec<u8>` of 32 bytes) is not seen: the value stored is then the same.
 *
 * **The shapes** are the Midnight node's (its pallets' event enums), the same in every runtime the networks have run
 * (spec versions 22000 to 2001300 on Preprod, Mainnet and Preview, 2000000 on Stagenet, 2001000 on a devnet) except
 * where noted:
 * - `System::ExtrinsicSuccess`: `dispatch_info { weight { ref_time, proof_size: Compact<u64> }, class: DispatchClass,
 *   pays_fee: Pays }`;
 * - `System::ExtrinsicFailed`: `dispatch_error: DispatchError`, `dispatch_info` as above;
 * - `Midnight::ContractCall`, `ContractDeploy`, `ContractMaintain`: `tx_hash: [u8; 32]`, `contract_address: Vec<u8>`;
 * - `MidnightSystem::SystemTransactionApplied`: `hash: [u8; 32]`, `serialized_system_transaction: Vec<u8>`;
 * - `CNightObservation::SystemTransactionApplied`: `header { block_hash: [u8; 32], tx_index_in_block: u32 }`
 *   (`header` also has `utxo_offset: u32` from spec version 2001100), `system_transaction_hash: [u8; 32]`;
 * - `CNightObservation::Registration`, `Deregistration`: `cardano_reward_address: [u8; 29]`,
 *   `dust_public_key: BoundedVec<u8, 33>`;
 * - `CNightObservation::MappingAdded`, `MappingRemoved`: as `Registration`, with `utxo_tx_hash: [u8; 32]`,
 *   `utxo_index: u16` up to spec version 1000300, and `utxo_id { tx_hash: [u8; 32], index: u16 }` from 2000000;
 * - `Grandpa::NewAuthorities`: `authority_set: Vec<([u8; 32], u64)>`;
 * - `Session::NewSession`: `session_index: u32`;
 * - `Midnight::TxApplied`, `TxPartialSuccess`: `tx_hash: [u8; 32]`;
 * - `Midnight::UnshieldedTokens`: `spent`, `created: Vec<UtxoInfo { address, token_type, intent_hash: [u8; 32],
 *   value: u128, output_no: u32 }>`.
 *
 * `DispatchError` is taken as any variant (its name, or its name over its fields) and kept as canonical JSON, so a
 * variant a later runtime adds still gives the extrinsic its row.
 *
 * **The modules that read fields** take the fields alone ({@link txOutcomeFieldsOf}, {@link systemTransactionFieldsOf},
 * {@link contractActionFieldsOf}): pallet, name and fields as above, whatever the phase and topics, which those modules
 * check by their own rules (a system transaction is placed under any phase). Null there means the module cannot do its
 * work, and it halts the block with {@link shapeRefusal}'s `chain-event-shape`; storage of the same event never stops.
 *
 * Pure: no Node.js import.
 */

import { UmbraError } from "../../deterministic-postgresql/errors.js";
import type { ChainEvent } from "./events.js";
import { canonicalJson, type ScaleValue } from "./scale-value.js";

/** The tag a contract address carries before its 32 bytes: the ledger's `ContractAddress` tag, 30 bytes of text. */
export const CONTRACT_ADDRESS_TAG = "midnight:contract-address[v2]:";

const CONTRACT_ADDRESS_PREFIX = new TextEncoder().encode(CONTRACT_ADDRESS_TAG);

/** The length of a contract address after its tag, and of every hash the events carry. */
const HASH_BYTES = 32;

/** `CardanoRewardAddressBytes`: `[u8; 29]`. */
const CARDANO_REWARD_ADDRESS_BYTES = 29;

/** `DustPublicKeyBytes`: `BoundedVec<u8, 33>`. */
const DUST_PUBLIC_KEY_MAX_BYTES = 33;

const U16_MAX = 0xffff;
const U32_MAX = 0xffff_ffff;
const U64_LIMIT = 1n << 64n;
const U128_LIMIT = 1n << 128n;

/** A dispatch class as `extrinsics.class` stores it. */
export type DispatchClass = "normal" | "operational" | "mandatory";

/** `System::ExtrinsicSuccess` or `ExtrinsicFailed`: a row of `extrinsics`. */
export interface ExtrinsicRow {
  readonly eventIndex: number;
  /** The extrinsic the event reports on: its `ApplyExtrinsic` index. */
  readonly extrinsicIndex: number;
  readonly class: DispatchClass;
  readonly paysFee: boolean;
  /** `weight.ref_time`, a `u64`, as decimal text. */
  readonly refTime: string;
  /** `weight.proof_size`, a `u64`, as decimal text. */
  readonly proofSize: string;
  /** `ExtrinsicFailed`'s `dispatch_error` as canonical JSON; null for `ExtrinsicSuccess`. */
  readonly error: string | null;
}

/** The fields of `Midnight::ContractCall`, `ContractMaintain` or `ContractDeploy`. */
export interface ContractActionFields {
  readonly txHash: Uint8Array;
  readonly kind: "call" | "maintain" | "deploy";
  /** The address's 32 bytes, without {@link CONTRACT_ADDRESS_TAG}. */
  readonly contractAddress: Uint8Array;
}

/** `Midnight::ContractCall`, `ContractMaintain` or `ContractDeploy`: a row of `contract_actions`. */
export interface ContractActionRow extends ContractActionFields {
  readonly eventIndex: number;
  /** The event's `ApplyExtrinsic` index, as the chain stamped it. */
  readonly phaseIndex: number;
}

/** The fields of `MidnightSystem::SystemTransactionApplied`. */
export interface SystemTransactionFields {
  /** The event's `hash`. */
  readonly txHash: Uint8Array;
  /** The event's `serialized_system_transaction`. */
  readonly body: Uint8Array;
}

/** `MidnightSystem::SystemTransactionApplied`: a row of `system_transactions`. */
export interface SystemTransactionRow extends SystemTransactionFields {
  readonly eventIndex: number;
  readonly phaseIndex: number;
}

/** `CNightObservation::SystemTransactionApplied`: a row of `cnight_transactions`. */
export interface CnightTransactionRow {
  readonly eventIndex: number;
  readonly phaseIndex: number;
  /** The event's `system_transaction_hash`. */
  readonly txHash: Uint8Array;
  /** `header.block_hash`. */
  readonly cardanoBlockHash: Uint8Array;
  /** `header.tx_index_in_block`, a `u32`. */
  readonly cardanoTxIndex: number;
  /** `header.utxo_offset`, a `u32`; null when the header has none (spec versions before 2001100). */
  readonly utxoOffset: number | null;
}

/** The kind of a cNIGHT observation, by its event's name. */
export type CnightObservationKind = "registration" | "deregistration" | "mapping-added" | "mapping-removed";

/**
 * `CNightObservation::Registration`, `Deregistration`, `MappingAdded` or `MappingRemoved`: a row of
 * `cnight_observations`.
 */
export interface CnightObservationRow {
  readonly eventIndex: number;
  readonly phaseIndex: number;
  readonly kind: CnightObservationKind;
  readonly dustPublicKey: Uint8Array;
  readonly cardanoRewardAddress: Uint8Array;
  /** The mapping's UTXO, in either of its two shapes; null for a registration or deregistration. */
  readonly utxoTxHash: Uint8Array | null;
  readonly utxoIndex: number | null;
}

/** `Grandpa::NewAuthorities`: a row of `authority_sets`. */
export interface AuthoritySetRow {
  readonly eventIndex: number;
  /** The public keys, in the event's order. */
  readonly authorities: readonly Uint8Array[];
  /** `weights[i]`, a `u64` as decimal text, is the weight of `authorities[i]`. */
  readonly weights: readonly string[];
}

/** `Session::NewSession`: a row of `sessions`. */
export interface SessionRow {
  readonly eventIndex: number;
  /** A `u32`. */
  readonly sessionIndex: number;
}

/** The fields of `Midnight::TxApplied` or `TxPartialSuccess`, with the outcome its name gives. */
export interface TxOutcomeFields {
  readonly txHash: Uint8Array;
  /** `success` for `TxApplied`, `partial` for `TxPartialSuccess`. */
  readonly outcome: "success" | "partial";
}

/** `Midnight::TxApplied` or `TxPartialSuccess` of the protocol's shape: not stored as an event. */
export interface TxOutcomeEvent extends TxOutcomeFields {
  readonly eventIndex: number;
  readonly phaseIndex: number;
}

/** One `UtxoInfo` of `Midnight::UnshieldedTokens`. */
export interface UnshieldedUtxo {
  readonly address: Uint8Array;
  readonly tokenType: Uint8Array;
  readonly intentHash: Uint8Array;
  /** A `u128`. */
  readonly value: bigint;
  /** A `u32`. */
  readonly outputNo: number;
}

/** `Midnight::UnshieldedTokens` of the protocol's shape: not stored as an event. */
export interface UnshieldedTokensEvent {
  readonly eventIndex: number;
  readonly phaseIndex: number;
  readonly spent: readonly UnshieldedUtxo[];
  readonly created: readonly UnshieldedUtxo[];
}

// ── value checks ─────────────────────────────────────────────────────────────────────────────────────────────────

type Fields = { readonly [name: string]: ScaleValue };

/** A struct's decoded value: an object that is neither bytes nor a list. */
function isStruct(value: ScaleValue | undefined): value is Fields {
  return typeof value === "object" && !(value instanceof Uint8Array) && !Array.isArray(value);
}

/** `value` when it is a struct with exactly the fields `names`, none missing and none other; else null. */
function exactFields(value: ScaleValue | undefined, names: readonly string[]): Fields | null {
  if (!isStruct(value)) return null;
  const own = Object.keys(value);
  if (own.length !== names.length) return null;
  if (!names.every((name) => Object.hasOwn(value, name))) return null;
  return value;
}

/** `value` when it is exactly `length` bytes; else null. */
function fixedBytes(value: ScaleValue | undefined, length: number): Uint8Array | null {
  if (!(value instanceof Uint8Array)) return null;
  return value.length === length ? value : null;
}

/** `value` when it is at most `max` bytes; else null. */
function boundedBytes(value: ScaleValue | undefined, max: number): Uint8Array | null {
  if (!(value instanceof Uint8Array)) return null;
  return value.length <= max ? value : null;
}

/** `value` when it is bytes of any length; else null. */
function anyBytes(value: ScaleValue | undefined): Uint8Array | null {
  return value instanceof Uint8Array ? value : null;
}

/** `value` when it is an unsigned integer up to `max` read as a `number` (`u8` to `u32`); else null. */
function smallUnsigned(value: ScaleValue | undefined, max: number): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  return value >= 0 && value <= max ? value : null;
}

/** `value` when it is an unsigned integer below `limit` read as a `bigint` (`u64`, `u128`); else null. */
function wideUnsigned(value: ScaleValue | undefined, limit: bigint): bigint | null {
  if (typeof value !== "bigint") return null;
  return value >= 0n && value < limit ? value : null;
}

/** `value` when it is the name of one of `names`, a variant without fields; else null. */
function unitVariant<T extends string>(value: ScaleValue | undefined, names: readonly T[]): T | null {
  return typeof value === "string" && (names as readonly string[]).includes(value) ? (value as T) : null;
}

/** Whether `value` is an enum's value: a variant's name, or one key (its name) over its fields. */
function isVariantValue(value: ScaleValue | undefined): boolean {
  if (typeof value === "string") return value !== "";
  return isStruct(value) && Object.keys(value).length === 1;
}

/** `value` when it is a list; else null. */
function list(value: ScaleValue | undefined): readonly ScaleValue[] | null {
  return Array.isArray(value) ? (value as readonly ScaleValue[]) : null;
}

/** The 32 bytes of a contract address `value`: exactly {@link CONTRACT_ADDRESS_TAG} and 32 bytes; else null. */
export function contractAddressOf(value: ScaleValue | undefined): Uint8Array | null {
  const prefix = CONTRACT_ADDRESS_PREFIX;
  const bytes = fixedBytes(value, prefix.length + HASH_BYTES);
  if (bytes === null) return null;
  for (let index = 0; index < prefix.length; index++) if (bytes[index] !== prefix[index]) return null;
  return bytes.slice(prefix.length);
}

// ── the event's pallet, name, phase and topics ───────────────────────────────────────────────────────────────────

/** The `ApplyExtrinsic` index of `event` when it is under an extrinsic and has no topics; else null. */
function extrinsicPhase(event: ChainEvent): number | null {
  if (event.topics.length !== 0) return null;
  if (event.phase !== "apply-extrinsic") return null;
  return event.phaseIndex;
}

/** Whether `event` is in `phase` (initialization or finalization) and has no topics. */
function inPhase(event: ChainEvent, phase: "initialization" | "finalization"): boolean {
  return event.topics.length === 0 && event.phase === phase;
}

/** The value of `event`'s one name among `names` (its pallet's), or undefined when it has another pallet or name. */
function named<T>(event: ChainEvent, pallet: string, names: Readonly<Record<string, T>>): T | undefined {
  if (event.pallet !== pallet) return undefined;
  return Object.hasOwn(names, event.name) ? names[event.name] : undefined;
}

// ── the typed tables ─────────────────────────────────────────────────────────────────────────────────────────────

const DISPATCH_CLASSES: Readonly<Record<string, DispatchClass>> = Object.freeze({
  Normal: "normal",
  Operational: "operational",
  Mandatory: "mandatory",
});
const DISPATCH_CLASS_NAMES = Object.freeze(Object.keys(DISPATCH_CLASSES));
const PAYS = Object.freeze(["Yes", "No"] as const);

const EXTRINSIC_EVENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ExtrinsicSuccess: Object.freeze(["dispatch_info"]),
  ExtrinsicFailed: Object.freeze(["dispatch_error", "dispatch_info"]),
});

/** The row of `extrinsics` for `event`, or null when it is not of that table's shape (see the module comment). */
export function extrinsicRowOf(event: ChainEvent): ExtrinsicRow | null {
  const names = named(event, "System", EXTRINSIC_EVENTS);
  if (names === undefined) return null;
  const extrinsicIndex = extrinsicPhase(event);
  if (extrinsicIndex === null) return null;
  const fields = exactFields(event.fields, names);
  if (fields === null) return null;
  const info = exactFields(fields.dispatch_info, ["weight", "class", "pays_fee"]);
  if (info === null) return null;
  const weight = exactFields(info.weight, ["ref_time", "proof_size"]);
  if (weight === null) return null;
  const refTime = wideUnsigned(weight.ref_time, U64_LIMIT);
  const proofSize = wideUnsigned(weight.proof_size, U64_LIMIT);
  const dispatchClass = unitVariant(info.class, DISPATCH_CLASS_NAMES);
  const pays = unitVariant(info.pays_fee, PAYS);
  if (refTime === null || proofSize === null || dispatchClass === null || pays === null) return null;
  let error: string | null = null;
  if (event.name === "ExtrinsicFailed") {
    if (!isVariantValue(fields.dispatch_error)) return null;
    error = canonicalJson(fields.dispatch_error as ScaleValue);
  }
  return Object.freeze({
    eventIndex: event.index,
    extrinsicIndex,
    class: DISPATCH_CLASSES[dispatchClass] as DispatchClass,
    paysFee: pays === "Yes",
    refTime: refTime.toString(),
    proofSize: proofSize.toString(),
    error,
  });
}

const CONTRACT_KINDS: Readonly<Record<string, ContractActionRow["kind"]>> = Object.freeze({
  ContractCall: "call",
  ContractMaintain: "maintain",
  ContractDeploy: "deploy",
});

/**
 * The fields of a `Midnight` contract event when they are exactly the protocol's, a `[v2]` address included, whatever
 * its phase and topics; else null.
 */
export function contractActionFieldsOf(event: ChainEvent): ContractActionFields | null {
  const kind = named(event, "Midnight", CONTRACT_KINDS);
  if (kind === undefined) return null;
  const fields = exactFields(event.fields, ["tx_hash", "contract_address"]);
  if (fields === null) return null;
  const txHash = fixedBytes(fields.tx_hash, HASH_BYTES);
  const contractAddress = contractAddressOf(fields.contract_address);
  if (txHash === null || contractAddress === null) return null;
  return Object.freeze({ txHash, kind, contractAddress });
}

/** The row of `contract_actions` for `event`, or null when it is not of that table's shape. */
export function contractActionRowOf(event: ChainEvent): ContractActionRow | null {
  const phaseIndex = extrinsicPhase(event);
  if (phaseIndex === null) return null;
  const fields = contractActionFieldsOf(event);
  return fields === null ? null : Object.freeze({ eventIndex: event.index, phaseIndex, ...fields });
}

const SYSTEM_TRANSACTION_APPLIED = Object.freeze({ SystemTransactionApplied: true });
const NEW_AUTHORITIES = Object.freeze({ NewAuthorities: true });
const NEW_SESSION = Object.freeze({ NewSession: true });
const UNSHIELDED_TOKENS = Object.freeze({ UnshieldedTokens: true });

/**
 * The fields of `MidnightSystem::SystemTransactionApplied` when they are exactly the protocol's, whatever its phase and
 * topics; else null.
 */
export function systemTransactionFieldsOf(event: ChainEvent): SystemTransactionFields | null {
  if (named(event, "MidnightSystem", SYSTEM_TRANSACTION_APPLIED) === undefined) return null;
  const fields = exactFields(event.fields, ["hash", "serialized_system_transaction"]);
  if (fields === null) return null;
  const txHash = fixedBytes(fields.hash, HASH_BYTES);
  const body = anyBytes(fields.serialized_system_transaction);
  if (txHash === null || body === null) return null;
  return Object.freeze({ txHash, body });
}

/** The row of `system_transactions` for `event`, or null when it is not of that table's shape. */
export function systemTransactionRowOf(event: ChainEvent): SystemTransactionRow | null {
  const phaseIndex = extrinsicPhase(event);
  if (phaseIndex === null) return null;
  const fields = systemTransactionFieldsOf(event);
  return fields === null ? null : Object.freeze({ eventIndex: event.index, phaseIndex, ...fields });
}

/** The row of `cnight_transactions` for `event`, or null when it is not of that table's shape. */
export function cnightTransactionRowOf(event: ChainEvent): CnightTransactionRow | null {
  if (named(event, "CNightObservation", SYSTEM_TRANSACTION_APPLIED) === undefined) return null;
  const phaseIndex = extrinsicPhase(event);
  if (phaseIndex === null) return null;
  const fields = exactFields(event.fields, ["header", "system_transaction_hash"]);
  if (fields === null) return null;
  const txHash = fixedBytes(fields.system_transaction_hash, HASH_BYTES);
  const header =
    exactFields(fields.header, ["block_hash", "tx_index_in_block"]) ??
    exactFields(fields.header, ["block_hash", "tx_index_in_block", "utxo_offset"]);
  if (txHash === null || header === null) return null;
  const cardanoBlockHash = fixedBytes(header.block_hash, HASH_BYTES);
  const cardanoTxIndex = smallUnsigned(header.tx_index_in_block, U32_MAX);
  const utxoOffset = Object.hasOwn(header, "utxo_offset") ? smallUnsigned(header.utxo_offset, U32_MAX) : undefined;
  if (cardanoBlockHash === null || cardanoTxIndex === null || utxoOffset === null) return null;
  return Object.freeze({
    eventIndex: event.index,
    phaseIndex,
    txHash,
    cardanoBlockHash,
    cardanoTxIndex,
    utxoOffset: utxoOffset ?? null,
  });
}

const OBSERVATION_KINDS: Readonly<Record<string, CnightObservationKind>> = Object.freeze({
  Registration: "registration",
  Deregistration: "deregistration",
  MappingAdded: "mapping-added",
  MappingRemoved: "mapping-removed",
});

/** A mapping's UTXO: its transaction hash and output index. */
interface MappingUtxo {
  readonly txHash: Uint8Array;
  readonly index: number;
}

/**
 * A mapping's fields and its UTXO, in either shape: `utxo_tx_hash` and `utxo_index` (to 1000300), or `utxo_id` (from
 * 2000000); null for any other shape.
 */
function mappingOf(value: ScaleValue): { readonly fields: Fields; readonly utxo: MappingUtxo } | null {
  const flat = exactFields(value, ["cardano_reward_address", "dust_public_key", "utxo_tx_hash", "utxo_index"]);
  const nested = flat === null ? exactFields(value, ["cardano_reward_address", "dust_public_key", "utxo_id"]) : null;
  const id = nested === null ? null : exactFields(nested.utxo_id, ["tx_hash", "index"]);
  const fields = flat ?? nested;
  const utxo = flat ?? id;
  if (fields === null || utxo === null) return null;
  const txHash = fixedBytes(flat === null ? utxo.tx_hash : utxo.utxo_tx_hash, HASH_BYTES);
  const index = smallUnsigned(flat === null ? utxo.index : utxo.utxo_index, U16_MAX);
  if (txHash === null || index === null) return null;
  return { fields, utxo: { txHash, index } };
}

/** The row of `cnight_observations` for `event`, or null when it is not of that table's shape. */
export function cnightObservationRowOf(event: ChainEvent): CnightObservationRow | null {
  const kind = named(event, "CNightObservation", OBSERVATION_KINDS);
  if (kind === undefined) return null;
  const phaseIndex = extrinsicPhase(event);
  if (phaseIndex === null) return null;
  const mapping = kind === "mapping-added" || kind === "mapping-removed" ? mappingOf(event.fields) : undefined;
  const fields =
    mapping === undefined ? exactFields(event.fields, ["cardano_reward_address", "dust_public_key"]) : mapping?.fields;
  if (fields === null || fields === undefined) return null;
  const cardanoRewardAddress = fixedBytes(fields.cardano_reward_address, CARDANO_REWARD_ADDRESS_BYTES);
  const dustPublicKey = boundedBytes(fields.dust_public_key, DUST_PUBLIC_KEY_MAX_BYTES);
  if (cardanoRewardAddress === null || dustPublicKey === null) return null;
  return Object.freeze({
    eventIndex: event.index,
    phaseIndex,
    kind,
    dustPublicKey,
    cardanoRewardAddress,
    utxoTxHash: mapping?.utxo.txHash ?? null,
    utxoIndex: mapping?.utxo.index ?? null,
  });
}

/** The row of `authority_sets` for `event`, or null when it is not of that table's shape. */
export function authoritySetRowOf(event: ChainEvent): AuthoritySetRow | null {
  if (named(event, "Grandpa", NEW_AUTHORITIES) === undefined) return null;
  if (!inPhase(event, "finalization")) return null;
  const fields = exactFields(event.fields, ["authority_set"]);
  const set = fields === null ? null : list(fields.authority_set);
  if (set === null) return null;
  const authorities: Uint8Array[] = [];
  const weights: string[] = [];
  for (const entry of set) {
    const pair = list(entry);
    if (pair === null || pair.length !== 2) return null;
    const key = fixedBytes(pair[0], HASH_BYTES);
    const weight = wideUnsigned(pair[1], U64_LIMIT);
    if (key === null || weight === null) return null;
    authorities.push(key);
    weights.push(weight.toString());
  }
  return Object.freeze({
    eventIndex: event.index,
    authorities: Object.freeze(authorities),
    weights: Object.freeze(weights),
  });
}

/** The row of `sessions` for `event`, or null when it is not of that table's shape. */
export function sessionRowOf(event: ChainEvent): SessionRow | null {
  if (named(event, "Session", NEW_SESSION) === undefined) return null;
  if (!inPhase(event, "initialization")) return null;
  const fields = exactFields(event.fields, ["session_index"]);
  const sessionIndex = fields === null ? null : smallUnsigned(fields.session_index, U32_MAX);
  if (sessionIndex === null) return null;
  return Object.freeze({ eventIndex: event.index, sessionIndex });
}

// ── the events not stored as events ──────────────────────────────────────────────────────────────────────────────

const OUTCOMES: Readonly<Record<string, TxOutcomeEvent["outcome"]>> = Object.freeze({
  TxApplied: "success",
  TxPartialSuccess: "partial",
});

/**
 * The fields of `Midnight::TxApplied` or `TxPartialSuccess` when they are exactly the protocol's, whatever its phase
 * and topics, with the outcome the name gives; else null.
 */
export function txOutcomeFieldsOf(event: ChainEvent): TxOutcomeFields | null {
  const outcome = named(event, "Midnight", OUTCOMES);
  if (outcome === undefined) return null;
  const fields = exactFields(event.fields, ["tx_hash"]);
  const txHash = fields === null ? null : fixedBytes(fields.tx_hash, HASH_BYTES);
  if (txHash === null) return null;
  return Object.freeze({ txHash, outcome });
}

/**
 * The error a module that reads `event`'s fields stops with when a field matcher gave null for it: `chain-event-shape`,
 * whose message names block `height`, the event's index, name and field names, and `consequence`, what the module
 * cannot do without the event, and whose details are `{ height, eventIndex, event }` with `event` as `Pallet::Name`.
 */
export function shapeRefusal(height: bigint, event: ChainEvent, consequence: string): UmbraError {
  const names = isStruct(event.fields) ? Object.keys(event.fields).join(", ") || "none" : "not named";
  const name = `${event.pallet}::${event.name}`;
  return new UmbraError(
    "chain-event-shape",
    `block ${height}: event ${event.index}, ${name}, does not have the shape the protocol defines (its fields: ` +
      `${names}), so ${consequence}`,
    { height, eventIndex: event.index, event: name },
  );
}

/** `Midnight::TxApplied` or `TxPartialSuccess` of the protocol's shape, or null for any other event or shape. */
export function txOutcomeOf(event: ChainEvent): TxOutcomeEvent | null {
  const phaseIndex = extrinsicPhase(event);
  if (phaseIndex === null) return null;
  const fields = txOutcomeFieldsOf(event);
  return fields === null ? null : Object.freeze({ eventIndex: event.index, phaseIndex, ...fields });
}

/** The `UtxoInfo` list `value`, or null when it or any item is not of that shape. */
function utxoList(value: ScaleValue | undefined): readonly UnshieldedUtxo[] | null {
  const items = list(value);
  if (items === null) return null;
  const utxos: UnshieldedUtxo[] = [];
  for (const item of items) {
    const info = exactFields(item, ["address", "token_type", "intent_hash", "value", "output_no"]);
    if (info === null) return null;
    const address = fixedBytes(info.address, HASH_BYTES);
    const tokenType = fixedBytes(info.token_type, HASH_BYTES);
    const intentHash = fixedBytes(info.intent_hash, HASH_BYTES);
    const amount = wideUnsigned(info.value, U128_LIMIT);
    const outputNo = smallUnsigned(info.output_no, U32_MAX);
    if (address === null || tokenType === null || intentHash === null || amount === null || outputNo === null)
      return null;
    utxos.push(Object.freeze({ address, tokenType, intentHash, value: amount, outputNo }));
  }
  return Object.freeze(utxos);
}

/** `Midnight::UnshieldedTokens` of the protocol's shape, or null for any other event or shape. */
export function unshieldedTokensOf(event: ChainEvent): UnshieldedTokensEvent | null {
  if (named(event, "Midnight", UNSHIELDED_TOKENS) === undefined) return null;
  const phaseIndex = extrinsicPhase(event);
  if (phaseIndex === null) return null;
  const fields = exactFields(event.fields, ["spent", "created"]);
  if (fields === null) return null;
  const spent = utxoList(fields.spent);
  const created = utxoList(fields.created);
  if (spent === null || created === null) return null;
  return Object.freeze({ eventIndex: event.index, phaseIndex, spent, created });
}

// ── routing ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Where an event is stored: its typed table with its row, the generic table, or nowhere as an event. */
export type ChainEventRoute =
  | { readonly table: "extrinsics"; readonly row: ExtrinsicRow }
  | { readonly table: "contract_actions"; readonly row: ContractActionRow }
  | { readonly table: "system_transactions"; readonly row: SystemTransactionRow }
  | { readonly table: "cnight_transactions"; readonly row: CnightTransactionRow }
  | { readonly table: "cnight_observations"; readonly row: CnightObservationRow }
  | { readonly table: "authority_sets"; readonly row: AuthoritySetRow }
  | { readonly table: "sessions"; readonly row: SessionRow }
  | { readonly table: "other_events" }
  | { readonly table: null };

/** A typed table's name. */
export type TypedTable = Exclude<ChainEventRoute["table"], "other_events" | null>;

/** Each typed table's events, as `Pallet::Name`. */
export const TYPED_EVENTS: Readonly<Record<TypedTable, readonly string[]>> = Object.freeze({
  extrinsics: Object.freeze(["System::ExtrinsicSuccess", "System::ExtrinsicFailed"]),
  contract_actions: Object.freeze(["Midnight::ContractCall", "Midnight::ContractMaintain", "Midnight::ContractDeploy"]),
  system_transactions: Object.freeze(["MidnightSystem::SystemTransactionApplied"]),
  cnight_transactions: Object.freeze(["CNightObservation::SystemTransactionApplied"]),
  cnight_observations: Object.freeze([
    "CNightObservation::Registration",
    "CNightObservation::Deregistration",
    "CNightObservation::MappingAdded",
    "CNightObservation::MappingRemoved",
  ]),
  authority_sets: Object.freeze(["Grandpa::NewAuthorities"]),
  sessions: Object.freeze(["Session::NewSession"]),
});

/** The events not stored as events when they have the protocol's shape, as `Pallet::Name`. */
export const NOT_STORED_EVENTS: readonly string[] = Object.freeze([
  "Midnight::TxApplied",
  "Midnight::TxPartialSuccess",
  "Midnight::UnshieldedTokens",
]);

/** A matcher: an event's row or value when it has the shape, else null. */
type Matcher = (event: ChainEvent) => object | null;

const MATCHERS: Readonly<Record<TypedTable, Matcher>> = Object.freeze({
  extrinsics: extrinsicRowOf,
  contract_actions: contractActionRowOf,
  system_transactions: systemTransactionRowOf,
  cnight_transactions: cnightTransactionRowOf,
  cnight_observations: cnightObservationRowOf,
  authority_sets: authoritySetRowOf,
  sessions: sessionRowOf,
});

const TABLE_OF: ReadonlyMap<string, TypedTable> = new Map(
  (Object.entries(TYPED_EVENTS) as [TypedTable, readonly string[]][]).flatMap(([table, names]) =>
    names.map((name) => [name, table] as const),
  ),
);

const NOT_STORED_MATCHERS: ReadonlyMap<string, Matcher> = new Map<string, Matcher>([
  ["Midnight::TxApplied", txOutcomeOf],
  ["Midnight::TxPartialSuccess", txOutcomeOf],
  ["Midnight::UnshieldedTokens", unshieldedTokensOf],
]);

/**
 * Where `event` is stored: its typed table with its row when it has that table's shape; nowhere as an event when it is
 * `TxApplied`, `TxPartialSuccess` or `UnshieldedTokens` of the protocol's shape; else the generic table. Never throws:
 * a shape no matcher takes is stored as decoded.
 */
export function routeChainEvent(event: ChainEvent): ChainEventRoute {
  const name = `${event.pallet}::${event.name}`;
  const table = TABLE_OF.get(name);
  if (table !== undefined) {
    const row = MATCHERS[table](event);
    return row === null ? OTHER : (Object.freeze({ table, row }) as ChainEventRoute);
  }
  const notStored = NOT_STORED_MATCHERS.get(name);
  if (notStored !== undefined && notStored(event) !== null) return NOT_STORED;
  return OTHER;
}

const OTHER: ChainEventRoute = Object.freeze({ table: "other_events" });
const NOT_STORED: ChainEventRoute = Object.freeze({ table: null });
