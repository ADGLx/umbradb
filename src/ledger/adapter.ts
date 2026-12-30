/**
 * What the v8 and v9 adapters share: one implementation of {@link LedgerPackage} over a vendored ledger package's
 * published API and the node-store exports its patches add (`vendor/ledger/README.md`). It is refactored from 0.9.5's
 * replay decoder (`chain-archive-sync/tx-replay-decoder.ts`): a transaction's kind from its self-tag, the
 * deserialization with its markers, and the walk over its intents by segment.
 *
 * `./v8.ts` and `./v9.ts` give it their package and what differs between them: contract logs and the v8 → v9
 * conversion.
 *
 * **Parsing.** A transaction is parsed at most once per `Uint8Array`: the native object is kept in a `WeakMap`
 * under the very array it came from, and `parseTransaction`, `nativeTransaction` and `apply` all take it from there.
 * The markers `Transaction.deserialize` needs are read from the transaction's own tag
 * (`midnight:transaction[vN](S,P,B):`), so a proven chain transaction and a proof-erased test transaction parse alike;
 * the package checks the tag's version.
 *
 * A transaction's hash is SHA-256 over the package's own serialization of it, the ledger's definition for both kinds
 * (`midnight-ledger` `ledger/src/structure.rs` `Transaction::transaction_hash`, `SystemTransaction::transaction_hash`).
 * It is taken over the bytes the transaction was parsed from: the package's deserialization is canonical, so those
 * bytes are that serialization. This holds on every fixture and on the 290 transactions of preview's blocks 0 to
 * 10,000, and `core-block-parsed` checks each hash against the one its chain event carries. Serializing the
 * transaction again would read each of its nodes from the package's storage; a node it shares with a stored state
 * would come from the node store, which a parse at `on-parse`, with no database read open, cannot reach. The package's
 * `transactionHash()` exists only for proven, bound transactions, and agrees (`test/ledger/adapter-suite.ts`).
 *
 * **Unshielded changes.** The same walk over a parsed transaction's intents that reads its calls, deploys and
 * maintenance updates reads its unshielded offers ({@link UnshieldedChange}), so nothing is deserialized again: every
 * intent's guaranteed offer under segment 0, intents ascending, then each intent's fallible offer under the intent's
 * own segment, each offer's inputs before its outputs. That is the order the ledger applies them in (`ledger/src/semantics.rs`
 * `apply_section`, `UtxoState::apply_offer`). A created output's intent hash is the package's
 * `Intent.intentHash(segment)` for the segment its offer applies in, read only for an offer that has outputs; a spent
 * output's owner is the package's `addressFromKey` of the spend's key. A claim (`Transaction.rewards`) gives the one
 * NIGHT output the ledger makes of it, with the intent hash the patches' `claimIntentHash` derives as the ledger
 * does. A field in another form than the one read makes the transaction carry the reason instead
 * ({@link UnreadUnshieldedChanges}), so a parse fails on none; a trap of the package ends the worker, as anywhere.
 *
 * **Applying a block, as the official indexer does** (`midnight-indexer`
 * `chain-indexer/src/domain/ledger_state.rs` `apply_transactions`, `failed_regular_transaction`;
 * `indexer-common/src/domain/ledger/ledger_state.rs` `apply_regular_transaction`, `apply_system_transaction`,
 * `finalize_apply_transactions`) and the node (`midnight-node` 2.1.0-rc.4 `ledger/src/ledger_8/api/ledger.rs` and
 * `ledger_9/api/ledger.rs` `apply_verified_transaction`, `apply_system_tx`, `apply_post_block_update`).
 * - a transaction the chain reports failed (its {@link ApplyInput.outcomes} entry is `failure`) failed at dispatch
 *   and left the node's state as it was: it is skipped — no well-formedness check, no cost, a `failure` whose segments
 *   all failed — and is not the first regular transaction to apply;
 * - a system transaction is applied at the block time and adds its cost, taken with the parameters before it applies
 *   (the patches' `systemTransactionCost`), to the block's fullness; one that fails cannot be replayed, so `apply`
 *   throws;
 * - a regular transaction must be well formed at the block time, or, while no regular transaction of the block has
 *   applied and `firstRegularAtParentTime` is set, at the parent block's timestamp + 12,000 ms; well-formedness checks
 *   no proof and does not enforce balancing (as the official indexer), but checks signatures and limits;
 * - a malformed transaction, one whose cost cannot be computed, and one the ledger fails are a `failure` whose
 *   segments all failed: the node's extrinsic fails and the state stays as it was, so nothing of it is kept and its
 *   cost is not counted;
 * - every other one is applied at the block time with the block's context (`tblock_err` 30 s, the parent's hash and
 *   time) and adds its stateless cost to the block's fullness;
 * - the costs add up as the ledger adds them, each dimension saturating at 2^64 − 1 (`SyntheticCost`'s `Add`);
 * - after the last, the node's post-block update runs (the patches' `postBlockUpdateExact`): that fullness — zero
 *   for a block that applied nothing — clamped to the block limits and normalized to them as `FixedPoint`s in the
 *   package, with no JavaScript number in between, so a block above its limits is clamped, not refused.
 *
 * **Results and events.**
 * - A success lists segment 0 and every fallible segment (the intents' and fallible offers' segments,
 *   `ledger/src/structure.rs` `fallible_segments`) as successful.
 * - A partial success gives the ledger's per-segment outcome. The package's `successfulSegments` maps a segment to
 *   `true` when it **failed** (`ledger-wasm/src/tx.rs`: `v.is_err()`), which this adapter inverts.
 * - A system transaction has no segments.
 * - Each ledger event other than a contract log becomes a {@link LedgerEvent}. A Dust event of ledger 9 or later also
 *   carries its values ({@link dustFieldsOf}), the ones it does not hold computed with the package; ledger 8's carry
 *   none. Reading them never fails the apply: a value in another form than the one read makes the event carry the
 *   reason instead ({@link dustValuesOf}), and only a module that stores the Dust values refuses the block; whether
 *   two of an event's values agree is that module's to check. A trap of the package ends the worker, as anywhere.
 * - Contract logs become {@link VmLog}s, numbered in emission order, where the version decodes them (v9); they are
 *   dropped where it does not (v8).
 * - The parameters after the block come with their serialization and the values {@link parameterValuesOf} reads of
 *   them (`global_ttl`, the Dust parameters, the fee prices); what it cannot read is carried as a reason, so the
 *   parameters do not fail the apply. A trap of the package ends the worker, as anywhere.
 */

import { createHash } from "node:crypto";
import { timed } from "../trace/worker-trace.js";
import type { LedgerRelease } from "./releases.js";
import type {
  AppliedBlock,
  ApplyInput,
  FeePriceValues,
  LedgerEvent,
  LedgerEventKind,
  LedgerName,
  LedgerPackage,
  LedgerParameterValues,
  LogEventType,
  LogItem,
  NodeBatch,
  NodeStore,
  ParsedTransaction,
  StateHandle,
  StateParameters,
  StateSummary,
  TransactionContractKey,
  TransactionResult,
  UnreadIdentifiers,
  UnreadParameterValues,
  UnreadUnshieldedChanges,
  UnshieldedChange,
  VmLog,
  ZswapEvidence,
} from "./types.js";
import { type DustEventFields, FEE_PRICE_NAMES, fixedPointNumber, type UnreadDustFields, ZSWAP_CIPHERTEXT_BYTES } from "./types.js";

/** A resource cost in the ledger's dimensions (`SyntheticCost`). */
export interface SyntheticCost {
  readTime: bigint;
  computeTime: bigint;
  blockUsage: bigint;
  bytesWritten: bigint;
  bytesChurned: bigint;
}

export interface RawParameters {
  serialize(): Uint8Array;
  /** A new object each read, freed by the reader. */
  readonly transactionCostModel: { serialize(): Uint8Array };
  /** A new object each read, freed by the reader. */
  readonly dust: {
    readonly nightDustRatio: bigint;
    readonly generationDecayRate: bigint;
    readonly dustGracePeriodSeconds: bigint;
    serialize(): Uint8Array;
  };
  /** Plain numbers: each `FixedPoint` as {@link fixedPointNumber} gives it. */
  readonly feePrices: Readonly<Record<(typeof FEE_PRICE_NAMES)[number], number>>;
}

export interface RawEvent {
  readonly source: { readonly logicalSegment: number; readonly physicalSegment: number };
  readonly content: { readonly tag: string };
  serialize(): Uint8Array;
  toString(compact?: boolean): string;
}

export interface RawTransactionResult {
  readonly type: "success" | "partialSuccess" | "failure";
  readonly successfulSegments?: Map<number, boolean>;
  readonly events: RawEvent[];
}

export interface RawState {
  apply(transaction: object, context: object): [RawState, RawTransactionResult];
  applySystemTx(transaction: object, tblock: Date): [RawState, RawEvent[]];
  readonly parameters: RawParameters;
  toString(compact?: boolean): string;
}

/** An unshielded offer as the package gives it: its spends and outputs are plain values, the offer a package object. */
export interface RawUnshieldedOffer {
  /** Each a `UtxoSpend`: `{ value, owner, type, intentHash, outputNo }`, the owner the spend's verifying key. */
  readonly inputs: unknown[];
  /** Each a `UtxoOutput`: `{ value, owner, type }`, the owner an address. */
  readonly outputs: unknown[];
}

export interface RawIntent {
  readonly actions: object[];
  /** A new object each read, freed by the reader. */
  readonly guaranteedUnshieldedOffer: RawUnshieldedOffer | undefined;
  /** A new object each read, freed by the reader. */
  readonly fallibleUnshieldedOffer: RawUnshieldedOffer | undefined;
  /** The intent's hash for the segment it is applied in, as hexadecimal text. */
  intentHash(segmentId: number): string;
}

/** A claim of block rewards or of bridged NIGHT as the package gives it (`ClaimRewardsTransaction`). */
export interface RawClaim {
  readonly value: bigint;
  /** The claimer's verifying key, in the form the package's `addressFromKey` takes. */
  readonly owner: unknown;
}

export interface RawTransaction {
  wellFormed(state: RawState, strictness: object, tblock: Date): object;
  cost(params: RawParameters, enforceTimeToDismiss?: boolean): SyntheticCost;
  serialize(): Uint8Array;
  readonly intents: Map<number, RawIntent> | undefined;
  readonly fallibleOffer: Map<number, unknown> | undefined;
  /** The claim a claim transaction is, a new object each read, freed by the reader; undefined for any other. */
  readonly rewards: RawClaim | undefined;
  /** Each identifier's serialization as hex, without `0x`. */
  identifiers(): string[];
}

export interface RawSystemTransaction {
  serialize(): Uint8Array;
}

export interface RawStrictness {
  enforceBalancing: boolean;
  verifyNativeProofs: boolean;
  verifyContractProofs: boolean;
}

export interface RawBlockContext {
  secondsSinceEpoch: bigint;
  secondsSinceEpochErr: number;
  parentBlockHash: string;
  lastBlockTime: bigint;
}

/** What the adapters use of a vendored ledger package: the members both versions have, structurally. */
export interface RawLedgerPackage {
  readonly LedgerState: { blank(networkId: string): RawState; deserialize(bytes: Uint8Array): RawState };
  readonly Transaction: {
    deserialize(markerS: Signature, markerP: Proof, markerB: Binding, bytes: Uint8Array): RawTransaction;
  };
  readonly SystemTransaction: { deserialize(bytes: Uint8Array): RawSystemTransaction };
  /** Its state parameter is the package's own class, which a construct signature cannot take structurally. */
  readonly TransactionContext: new (state: never, block: RawBlockContext) => object;
  readonly WellFormedStrictness: new () => RawStrictness;
  readonly ContractCall: Function;
  readonly ContractDeploy: Function;
  readonly MaintenanceUpdate: Function;
  loadState(stateKey: Uint8Array, store: NodeStore): RawState;
  stateRoot(state: RawState): Uint8Array;
  stateKey(state: RawState): Uint8Array;
  flushNodes(): NodeBatch;
  persistKey(key: Uint8Array): void;
  releaseKey(key: Uint8Array): void;
  childRefs(children: Uint8Array): Uint8Array[];
  evictKeys(keys: Uint8Array[]): void;
  contractStateKey(state: RawState, address: Uint8Array): Uint8Array | null;
  contractZswapStateKey(state: RawState, address: Uint8Array): Uint8Array | null;
  /** v9 packages only (`vendor/ledger/README.md`). */
  loadContractState?(stateKey: Uint8Array, store: NodeStore): Uint8Array;
  /** The node's post-block update for a block whose transactions cost `fullness` in all. */
  postBlockUpdateExact(state: RawState, tblock: Date, fullness: SyntheticCost): RawState;
  /** A system transaction's cost, which the node adds to the block's fullness. */
  systemTransactionCost(transaction: RawSystemTransaction, params: RawParameters): SyntheticCost;
  /**
   * The six commitment-tree values of a state that `core-ledger-state`'s tree tables store, as the official indexer
   * reads them.
   */
  stateTrees(state: RawState): StateSummary;
  /** A Dust coin's commitment, of a first coin's output as the package's event gives it (`QualifiedDustOutput`). */
  dustCommitment(output: object): bigint;
  /** The ledger's `transient_hash` of a field-aligned value (`Alignment`, `Value`). */
  transientHash(alignment: object[], value: Uint8Array[]): Uint8Array[];
  /** The address of a verifying key, as hexadecimal text (the published `addressFromKey`). */
  addressFromKey(key: never): string;
  /** The intent hash of the output a claim creates, as the ledger derives it (`vendor/ledger/README.md`). */
  claimIntentHash(claim: never): Uint8Array;
}

/** What reading a transaction's unshielded changes takes from a package. */
export type UnshieldedFunctions = Pick<RawLedgerPackage, "addressFromKey" | "claimIntentHash">;

/** What reading a Dust event's computed values takes from a package of ledger 9 or later. */
export type DustFunctions = Pick<RawLedgerPackage, "dustCommitment" | "transientHash">;

/** A contract log event's logged item as the package gives it (`loggedItem`), ledger v9. */
export interface RawLoggedItem {
  readonly version: number;
  readonly eventType: string;
  readonly data: unknown;
}

/** What a ledger version adds to the shared implementation. */
export interface AdapterSpec {
  readonly ledger: LedgerName;
  readonly release: LedgerRelease;
  readonly raw: RawLedgerPackage;
  readonly networkId: string;
  readonly decodeLogItem: (value: Uint8Array) => LogItem | null;
  /** The tagged serialization of a logged item's value; null where contract logs are not reported (v8). */
  readonly loggedValue: ((data: unknown) => Uint8Array) | null;
  readonly convertFromV8?: (v8StateKey: Uint8Array, store: NodeStore) => RawState;
}

type Signature = "signature" | "signature-erased";
type Proof = "proof" | "pre-proof" | "no-proof";
type Binding = "binding" | "pre-binding" | "no-binding";

type Native =
  | { readonly kind: "regular"; readonly transaction: RawTransaction }
  | { readonly kind: "system"; readonly transaction: RawSystemTransaction };

/** The parent block's timestamp + this: the second time a skewed first regular transaction is checked at. */
export const PARENT_TIME_BUMP_MS = 12_000n;

/** `tblock_err`, the error on the block time a transaction context allows, in seconds (the official indexer's). */
export const BLOCK_TIME_ERROR_SECONDS = 30;

const NO_COST: SyntheticCost = { readTime: 0n, computeTime: 0n, blockUsage: 0n, bytesWritten: 0n, bytesChurned: 0n };

/** The largest value of a cost's dimension (`u64`), where the ledger's sum of costs saturates. */
export const COST_MAX = 2n ** 64n - 1n;

const LOG_EVENT_TYPES: Readonly<Record<string, LogEventType>> = {
  "shielded-spend": "ShieldedSpend",
  "shielded-receive": "ShieldedReceive",
  "shielded-mint": "ShieldedMint",
  "shielded-burn": "ShieldedBurn",
  "unshielded-spend": "UnshieldedSpend",
  "unshielded-receive": "UnshieldedReceive",
  "unshielded-mint": "UnshieldedMint",
  "unshielded-burn": "UnshieldedBurn",
  paused: "Paused",
  unpaused: "Unpaused",
  misc: "Misc",
};

export type EventKind = LedgerEventKind | "contract-log";

/** The kinds of the events the package's JavaScript API describes, by the tag of their `content`. */
const KIND_BY_TAG: Readonly<Record<string, EventKind>> = {
  zswapInput: "zswap-input",
  zswapOutput: "zswap-output",
  contractLog: "contract-log",
  dustInitialUtxo: "dust-initial-utxo",
  dustGenerationDtimeUpdate: "dust-generation-dtime-update",
  dustSpendProcessed: "dust-spend-processed",
};

/**
 * The kinds of the others (`notYetSupportedEventType`), by the variant of `EventDetails` the event's own `Debug`
 * rendering names (`ledger/src/events.rs`).
 */
const KIND_BY_VARIANT: Readonly<Record<string, EventKind>> = {
  ZswapInput: "zswap-input",
  ZswapOutput: "zswap-output",
  ContractDeploy: "contract-deploy",
  ContractLog: "contract-log",
  ParamChange: "param-change",
  DustInitialUtxo: "dust-initial-utxo",
  DustGenerationDtimeUpdate: "dust-generation-dtime-update",
  DustSpendProcessed: "dust-spend-processed",
};

/** A zswap output's evidence kind, by the name the packages' patched event details give it (`preimageEvidenceKind`). */
const EVIDENCE_BY_KIND: Readonly<Record<string, ZswapEvidence>> = {
  ciphertext: "ciphertext",
  publicPreimage: "public",
  none: "none",
};

const hexText = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytesOf = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const sha256 = (bytes: Uint8Array): Uint8Array => Uint8Array.from(createHash("sha256").update(bytes).digest());

/** A name, or bytes the package gives as a string when they are UTF-8 (`maybe_string`), as bytes. */
function nameBytes(name: Uint8Array | string): Uint8Array {
  return typeof name === "string" ? Uint8Array.from(Buffer.from(name, "utf8")) : Uint8Array.from(name);
}

/** A field element as the ledger serializes it: 32 bytes, little-endian. */
export function fieldBytes(value: bigint): Uint8Array {
  const bytes = new Uint8Array(32);
  let rest = value;
  for (let i = 0; i < 32; i++) {
    bytes[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  // A negative value never shifts down to 0, so this refuses it too.
  if (rest !== 0n) throw new RangeError(`not a field element: ${value}`);
  return bytes;
}

/** Frees a package object's WebAssembly memory now (wasm-bindgen's `free`, which the packages' declarations omit). */
function free(object: unknown): void {
  (object as { free(): void }).free();
}

/** Frees an object a getter gave, if it is a package object (a plain value has no `free`). */
function freeGot(object: unknown): void {
  (object as { free?: () => void } | null)?.free?.();
}

/**
 * The tag a ledger serialization starts with (`midnight:<tag>:`), or null. Refactored from 0.9.5's
 * `isSystemTransaction` / `isStandardTransaction`, which compared the same prefix.
 */
function tagOf(bytes: Uint8Array): string | null {
  const head = Buffer.from(bytes.subarray(0, 192)).toString("latin1");
  if (!head.startsWith("midnight:")) return null;
  const end = head.indexOf(":", "midnight:".length);
  return end < 0 ? null : head.slice("midnight:".length, end);
}

/**
 * The deserialization markers a transaction's tag names, e.g.
 * `transaction[v9](signature[v1],proof,pedersen-schnorr[v1])` for a proven, bound transaction, `(…,(),pedersen[v1])`
 * for a proof-erased one.
 */
function markersOf(tag: string): [Signature, Proof, Binding] | null {
  const match = /^transaction\[v[0-9]+\]\(([^,]*),([^,]*),([^,]*)\)$/.exec(tag);
  if (match === null) return null;
  const [, s, p, b] = match as unknown as [string, string, string, string];
  const signature: Signature | null = s.startsWith("signature[") ? "signature" : s === "()" ? "signature-erased" : null;
  const proof: Proof | null =
    p === "proof" ? "proof" : p === "proof-preimage" ? "pre-proof" : p === "()" ? "no-proof" : null;
  const binding: Binding | null = b.startsWith("pedersen-schnorr[")
    ? "binding"
    : b.startsWith("embedded-fr[")
      ? "pre-binding"
      : b.startsWith("pedersen[")
        ? "no-binding"
        : null;
  return signature === null || proof === null || binding === null ? null : [signature, proof, binding];
}

/** The fallible segments of a regular transaction, ascending: its intents' and fallible offers' segments but 0. */
function fallibleSegments(transaction: RawTransaction): number[] {
  const intents = transaction.intents;
  const offers = transaction.fallibleOffer;
  const segments = new Set<number>([...(intents?.keys() ?? []), ...(offers?.keys() ?? [])]);
  // The getters give new objects, which hold the transaction's values until freed. They are freed at once, so that no
  // object the garbage collector has not reached yet keeps alive a node that reclamation deletes.
  for (const value of [...(intents?.values() ?? []), ...(offers?.values() ?? [])]) freeGot(value);
  segments.delete(0);
  return [...segments].sort((a, b) => a - b);
}

/** An event's kind: by its content's tag where the package describes it, else by its `Debug` variant. */
export function eventKindOf(event: RawEvent): EventKind {
  const byTag = KIND_BY_TAG[event.content.tag];
  if (byTag !== undefined) return byTag;
  const variant = /content: ([A-Za-z]+)/.exec(event.toString(true))?.[1];
  const byVariant = variant === undefined ? undefined : KIND_BY_VARIANT[variant];
  if (byVariant === undefined) {
    throw new Error(`a ledger event of a kind this adapter does not know: ${variant ?? event.content.tag}`);
  }
  return byVariant;
}

/** The order of BLS12-381's scalar field, whose elements the ledger's keys, nonces and hashes are. */
const FIELD_MODULUS = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
const U64_LIMIT = 2n ** 64n;
const U128_LIMIT = 2n ** 128n;
/** The ledger's `Timestamp::MAX`, a record's `dtime` while its Night is unspent, in seconds. */
const TIMESTAMP_MAX = U64_LIMIT - 1n;
const FIELD_ATOM = Object.freeze({ tag: "atom", value: Object.freeze({ tag: "field" }) });
/** A generation record's field representation: value, owner, the nonce's byte 31, its bytes 0 to 30, `dtime`. */
const GENERATION_ALIGNMENT: readonly object[] = Object.freeze(Array.from({ length: 5 }, () => FIELD_ATOM));

/** `bytes` without its trailing zero bytes: a field atom, which the package refuses untrimmed. */
function fieldAtom(bytes: Uint8Array): Uint8Array {
  let n = bytes.length;
  while (n > 0 && bytes[n - 1] === 0) n--;
  return bytes.subarray(0, n);
}

/** A non-negative integer as a field atom: its little-endian bytes without trailing zeros. */
function integerAtom(value: bigint): Uint8Array {
  const bytes: number[] = [];
  for (let rest = value; rest > 0n; rest >>= 8n) bytes.push(Number(rest & 0xffn));
  return Uint8Array.from(bytes);
}

/**
 * The value a Dust event's field holds, checked: each reader names the field (as the package's event names it) when
 * the package gives it in another form, so no wrong value is carried; an apply carries the reason instead
 * ({@link dustValuesOf}).
 */
class DustFieldReader {
  readonly kind: LedgerEventKind;

  // No parameter property: the ledger worker runs this file with Node.js's type stripping, which refuses one.
  constructor(kind: LedgerEventKind) {
    this.kind = kind;
  }

  fail(field: string, what: string): never {
    throw new Error(`a ${this.kind} event whose ${field} ${what}`);
  }

  /** An unsigned integer below `limit` (`u64`, `u128`). */
  integer(value: unknown, field: string, limit: bigint): bigint {
    if (typeof value !== "bigint" || value < 0n || value >= limit) {
      this.fail(field, `is not an integer from 0 below 2^${limit.toString(2).length - 1}: ${String(value)}`);
    }
    return value;
  }

  /** A `u32`, which the package gives as a number. */
  u32(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= 2 ** 32) {
      this.fail(field, `is not an integer from 0 below 2^32: ${String(value)}`);
    }
    return value;
  }

  /** A field element, as 32 bytes little-endian. */
  element(value: unknown, field: string): Uint8Array {
    return fieldBytes(this.elementValue(value, field));
  }

  elementValue(value: unknown, field: string): bigint {
    if (typeof value !== "bigint" || value < 0n || value >= FIELD_MODULUS) this.fail(field, `is not a field element: ${String(value)}`);
    return value;
  }

  /** 32 bytes the package gives as hexadecimal text (an initial nonce, a leaf hash). */
  bytes32(value: unknown, field: string): Uint8Array {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) this.fail(field, `is not 32 bytes of hexadecimal: ${String(value)}`);
    return bytesOf(value);
  }

  /** A time the package gives as a `Date`, in whole seconds since the Unix epoch (the ledger's `Timestamp`). */
  seconds(value: unknown, field: string): bigint {
    const ms = value instanceof Date ? value.getTime() : Number.NaN;
    if (!Number.isSafeInteger(ms) || ms < 0 || ms % 1000 !== 0) this.fail(field, `is not a time in whole seconds: ${String(value)}`);
    return BigInt(ms / 1000);
  }
}

/**
 * A generation record's leaf in the generation tree: the ledger's `merkle_hash`, `upgrade_from_transient` of
 * `transient_hash` over the record's field representation (value, owner, the nonce's byte 31 then its bytes 0 to 30,
 * `dtime` in seconds or `Timestamp::MAX` while unspent), so 32 bytes whose byte 31 is zero (`ledger/src/dust.rs`
 * `DustGenerationInfo`, `transient-crypto/src/repr.rs`).
 */
function generationLeafOf(
  hash: DustFunctions["transientHash"],
  record: { readonly value: bigint; readonly owner: bigint; readonly nonce: Uint8Array; readonly dtime: bigint | null },
): Uint8Array {
  const fields = [
    integerAtom(record.value),
    integerAtom(record.owner),
    fieldAtom(record.nonce.subarray(31)),
    fieldAtom(record.nonce.subarray(0, 31)),
    integerAtom(record.dtime ?? TIMESTAMP_MAX),
  ];
  const hashed = hash([...GENERATION_ALIGNMENT], fields);
  const element = hashed[0];
  if (hashed.length !== 1 || element === undefined || element.length > 32) {
    throw new Error("the package's transientHash gave something other than one field element");
  }
  const leaf = new Uint8Array(32);
  leaf.set(element);
  leaf[31] = 0;
  return leaf;
}

/** A Dust generation record as the package's event gives it (`DustGenerationInfo`), checked. */
function generationRecordOf(
  read: DustFieldReader,
  value: unknown,
  field: string,
): { readonly value: bigint; readonly owner: bigint; readonly nonce: Uint8Array; readonly dtime: bigint | null } {
  if (typeof value !== "object" || value === null) read.fail(field, "is missing");
  const record = value as Record<string, unknown>;
  return {
    value: read.integer(record.value, `${field}.value`, U128_LIMIT),
    owner: read.elementValue(record.owner, `${field}.owner`),
    nonce: read.bytes32(record.nonce, `${field}.nonce`),
    // The package gives the ledger's `Timestamp::MAX`, an unspent Night's, as undefined.
    dtime: record.dtime === undefined ? null : read.seconds(record.dtime, `${field}.dtime`),
  };
}

/**
 * The values of a Dust event of ledger 9 or later ({@link DustEventFields}), read from the package's event `content`;
 * `functions` compute what the event does not carry (a first coin's commitment, a record's leaf). Each field the
 * package gives in another form fails, naming it: an integer out of its range, a field element, 32 bytes of
 * hexadecimal, a time in whole seconds, an object or list that is missing, a path entry's direction. Where the ledger
 * makes two of the event's values agree (a first coin's owner and nonce and its record's, its `seq` 0; an update's
 * `dtime` set, its path of the tree's depth, its leaf its record's hash), both are carried as the event has them and
 * nothing is checked here: `core-dust-generations` checks them. An apply reads it through {@link dustValuesOf}, which
 * turns the failure into the event's reason, so the apply of a block fails on neither.
 */
export function dustFieldsOf(content: Record<string, unknown>, kind: LedgerEventKind, functions: DustFunctions): DustEventFields | null {
  const read: DustFieldReader = new DustFieldReader(kind);
  switch (kind) {
    case "dust-spend-processed":
      return {
        kind: "spend",
        nullifier: read.element(content.nullifier, "nullifier"),
        declaredTime: read.seconds(content.declaredTime, "declaredTime"),
        fee: read.integer(content.vFee, "vFee", U128_LIMIT),
        commitment: read.element(content.commitment, "commitment"),
        commitmentIndex: read.integer(content.commitmentIndex, "commitmentIndex", U64_LIMIT),
      };
    case "dust-initial-utxo": {
      if (typeof content.output !== "object" || content.output === null) read.fail("output", "is missing");
      const output = content.output as Record<string, unknown>;
      const record = generationRecordOf(read, content.generation, "generation");
      return {
        kind: "first-coin",
        initialValue: read.integer(output.initialValue, "output.initialValue", U128_LIMIT),
        owner: read.element(output.owner, "output.owner"),
        nonce: read.element(output.nonce, "output.nonce"),
        initialNonce: read.bytes32(output.backingNight, "output.backingNight"),
        seq: read.u32(output.seq, "output.seq"),
        creationTime: read.seconds(output.ctime, "output.ctime"),
        commitmentIndex: read.integer(output.mtIndex, "output.mtIndex", U64_LIMIT),
        commitment: read.element(functions.dustCommitment(output), "commitment (dustCommitment of its output)"),
        generationIndex: read.integer(content.generationIndex, "generationIndex", U64_LIMIT),
        recordOwner: fieldBytes(record.owner),
        recordInitialNonce: record.nonce,
        nightValue: record.value,
        dtime: record.dtime,
        // The record's own leaf, as the generation tree holds it, whichever owner and nonce its coin has.
        generationLeaf: generationLeafOf(functions.transientHash, record),
      };
    }
    case "dust-generation-dtime-update": {
      if (typeof content.update !== "object" || content.update === null) read.fail("update", "is missing");
      const update = content.update as Record<string, unknown>;
      const record = generationRecordOf(read, update.annotation, "update.annotation");
      const path = update.path;
      if (!Array.isArray(path)) read.fail("update.path", "is not a list");
      // The record's index: entry k, from the leaf up, goes right where bit k of the index is set
      // (`transient-crypto/src/merkle_tree.rs` `insertion_evidence`), read from every entry the path has.
      let generationIndex = 0n;
      (path as unknown[]).forEach((entry, k) => {
        const goesLeft = (entry as { goesLeft?: unknown } | null)?.goesLeft;
        if (typeof goesLeft !== "boolean") read.fail(`update.path[${k}].goesLeft`, "is not a boolean");
        if (!goesLeft) generationIndex |= 1n << BigInt(k);
      });
      return {
        kind: "generation-update",
        generationIndex,
        pathLength: (path as unknown[]).length,
        dtime: record.dtime,
        nightValue: record.value,
        owner: fieldBytes(record.owner),
        initialNonce: record.nonce,
        generationLeaf: read.bytes32(update.leafHash, "update.leafHash"),
        computedLeaf: generationLeafOf(functions.transientHash, record),
      };
    }
    default:
      return null;
  }
}

/**
 * {@link dustFieldsOf}, as an apply reads a Dust event: a field in another form, or a package function that fails
 * (other than by trapping), gives `{ unread: <reason> }` instead of failing, the reason naming the field. A
 * `WebAssembly.RuntimeError` is passed on: a trap leaves the package in no known state, and the worker ends its
 * thread on one (`./worker/run.ts`).
 */
export function dustValuesOf(
  content: Record<string, unknown>,
  kind: LedgerEventKind,
  functions: DustFunctions,
): DustEventFields | UnreadDustFields | null {
  try {
    return dustFieldsOf(content, kind, functions);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return { unread: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * A ledger event other than a contract log, with the fields `core-ledger-state` extracts from it. `dust` are the
 * functions of a package of ledger 9 or later, which reads a Dust event's values ({@link LedgerEvent.dust}); null
 * (ledger 8) reads none.
 */
export function ledgerEventOf(
  event: RawEvent,
  kind: LedgerEventKind,
  transaction: number,
  dust: DustFunctions | null = null,
): LedgerEvent {
  const content = event.content as Record<string, unknown>;
  const optionalAddress = (value: unknown): Uint8Array | null => (typeof value === "string" ? bytesOf(value) : null);
  const extracted: Pick<
    LedgerEvent,
    "nullifier" | "commitment" | "treeIndex" | "contractAddress" | "evidence" | "ciphertext" | "dust"
  > = {
    nullifier: null,
    commitment: null,
    treeIndex: null,
    contractAddress: null,
    evidence: null,
    ciphertext: null,
    dust: dust === null ? null : dustValuesOf(content, kind, dust),
  };
  switch (kind) {
    case "zswap-input":
      extracted.nullifier = bytesOf(content.nullifier as string);
      extracted.contractAddress = optionalAddress(content.contract);
      break;
    case "zswap-output": {
      extracted.commitment = bytesOf(content.commitment as string);
      extracted.treeIndex = BigInt(content.mtIndex as bigint);
      extracted.contractAddress = optionalAddress(content.contract);
      // The output's preimage evidence, as the packages' patched event conversion gives it (`vendor/ledger/README.md`).
      const evidence = EVIDENCE_BY_KIND[String(content.preimageEvidenceKind)];
      if (evidence === undefined) {
        throw new Error(`a zswap output event whose preimage evidence kind is ${String(content.preimageEvidenceKind)}`);
      }
      extracted.evidence = evidence;
      const ciphertext = content.ciphertext;
      if (evidence === "ciphertext") {
        if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== ZSWAP_CIPHERTEXT_BYTES) {
          throw new Error(`a zswap output event whose ciphertext is not ${ZSWAP_CIPHERTEXT_BYTES} bytes`);
        }
        extracted.ciphertext = Uint8Array.from(ciphertext);
      } else if (ciphertext !== undefined) {
        throw new Error(`a zswap output event with ${evidence} evidence and a ciphertext`);
      }
      break;
    }
    case "dust-initial-utxo":
      extracted.treeIndex = BigInt(content.generationIndex as bigint);
      break;
    case "dust-spend-processed":
      extracted.nullifier = fieldBytes(BigInt(content.nullifier as bigint));
      extracted.commitment = fieldBytes(BigInt(content.commitment as bigint));
      extracted.treeIndex = BigInt(content.commitmentIndex as bigint);
      break;
    case "contract-deploy": {
      const rendered = event.toString(true);
      const address = /content: ContractDeploy \{ address: ContractAddress\(([0-9a-f]{64})\)/.exec(rendered)?.[1];
      if (address === undefined) throw new Error("a contract deploy event without its address");
      extracted.contractAddress = bytesOf(address);
      break;
    }
    case "param-change":
    case "dust-generation-dtime-update":
      break;
  }
  return {
    transaction,
    kind,
    logicalSegment: event.source.logicalSegment,
    physicalSegment: event.source.physicalSegment,
    bytes: event.serialize(),
    ...extracted,
  };
}

/** A contract log event as a {@link VmLog}; `loggedValue` serializes its value. */
export function vmLogOf(
  event: RawEvent,
  transaction: number,
  index: number,
  loggedValue: (data: unknown) => Uint8Array,
): VmLog {
  const content = event.content as unknown as {
    address: string;
    entryPoint: Uint8Array | string;
    loggedItem: RawLoggedItem;
  };
  const eventType = LOG_EVENT_TYPES[content.loggedItem.eventType];
  if (eventType === undefined) {
    throw new Error(`a contract log of an event type this adapter does not know: ${content.loggedItem.eventType}`);
  }
  return {
    version: content.loggedItem.version,
    eventType,
    data: loggedValue(content.loggedItem.data),
    transaction,
    index,
    address: bytesOf(content.address),
    entryPoint: nameBytes(content.entryPoint),
    logicalSegment: event.source.logicalSegment,
    physicalSegment: event.source.physicalSegment,
  };
}

/** The sum of two costs as the ledger adds them: each dimension saturating at {@link COST_MAX}. */
export function addCosts(a: SyntheticCost, b: SyntheticCost): SyntheticCost {
  const sum = (x: bigint, y: bigint): bigint => (x + y > COST_MAX ? COST_MAX : x + y);
  return {
    readTime: sum(a.readTime, b.readTime),
    computeTime: sum(a.computeTime, b.computeTime),
    blockUsage: sum(a.blockUsage, b.blockUsage),
    bytesWritten: sum(a.bytesWritten, b.bytesWritten),
    bytesChurned: sum(a.bytesChurned, b.bytesChurned),
  };
}

/**
 * The network id a state carries, from its `Debug` rendering (`LedgerState { network_id: "…", …`, `ledger/src/
 * structure.rs`): the one field the packages' JavaScript API does not give. A rendering without it throws.
 */
export function networkIdOf(state: Pick<RawState, "toString">): string {
  const rendered = /^LedgerState \{ network_id: ("(?:[^"\\]|\\.)*")/.exec(state.toString(true))?.[1];
  if (rendered === undefined) throw new Error("a ledger state whose rendering names no network id");
  return JSON.parse(rendered) as string;
}

/**
 * The layouts of the ledger parameters' serialization this adapter reads, by their tag. Every one is the fields of
 * `LedgerParameters` in order (`ledger/src/structure.rs`): the cost model, the limits, the Dust parameters, the five
 * fee prices, `global_ttl`, two `FixedPoint`s, a `u32`, a `u128`, and under ledger 9 `min_block_price`. The limits
 * are eight integers (the transaction byte limit, two dismiss times, the block limits' five dimensions), a
 * `FixedPoint`, and under ledger 9 `max_contract_metadata_size`. The tag changes whenever a nested layout does (the
 * ledger's tag enforcement test), so a tag not here is refused rather than read.
 */
const PARAMETER_LAYOUTS: Readonly<Record<string, { readonly ledger9: boolean }>> = Object.freeze({
  // Ledger 8.1 (`ledger-8.1.0` to `8.1.2`).
  "ledger-parameters[v5]": Object.freeze({ ledger9: false }),
  // Ledger 9.1 (`ledger-9.1.0.0-rc.3` to `9.1.0.1`).
  "ledger-parameters[v8]": Object.freeze({ ledger9: true }),
});

/** Where a ledger serialization's tag (`midnight:<tag>:`) ends, and the tag; throws for bytes without one. */
function taggedHead(bytes: Uint8Array, what: string): { readonly tag: string; readonly length: number } {
  const tag = tagOf(bytes);
  if (tag === null) throw new Error(`${what} without a ledger tag`);
  return { tag, length: "midnight:".length + tag.length + 1 };
}

/** What {@link parameterLayoutOf} reads of the parameters' serialization. */
export interface ParameterLayout {
  readonly tag: string;
  readonly feePrices: FeePriceValues;
  readonly feePricesOffset: number;
  readonly globalTtl: bigint;
}

/**
 * `global_ttl` and the fee prices, read from the parameters' tagged serialization `bytes` by their layout
 * ({@link PARAMETER_LAYOUTS}), with two anchors from the same parameters' package objects: `costModel` and `dust`,
 * the tagged serializations of their cost model and Dust parameters, whose bodies must be the bytes at their places.
 * The integers are the ledger's compact ones (`serialize/src/util.rs` `ScaleBigInt`), a `FixedPoint` and a `Duration`
 * an `i128` little-endian; the last field must end at the last byte. Throws, naming what does not match, for an
 * unknown tag or anything that does not fit.
 */
export function parameterLayoutOf(bytes: Uint8Array, costModel: Uint8Array, dust: Uint8Array): ParameterLayout {
  const head = taggedHead(bytes, "parameters");
  const layout = PARAMETER_LAYOUTS[head.tag];
  if (layout === undefined) throw new Error(`parameters of a layout this adapter does not read: ${head.tag}`);
  let at = head.length;
  const take = (length: number, what: string): Uint8Array => {
    if (at + length > bytes.length) throw new Error(`the parameters end inside ${what}, at byte ${at}`);
    const taken = bytes.subarray(at, at + length);
    at += length;
    return taken;
  };
  const body = (tagged: Uint8Array, what: string): void => {
    const part = tagged.subarray(taggedHead(tagged, what).length);
    const found = take(part.length, what);
    if (!Buffer.from(found).equals(Buffer.from(part))) throw new Error(`the parameters do not hold ${what} at byte ${at - part.length}`);
  };
  // An `i128` little-endian.
  const signed = (what: string): bigint => {
    const field = take(16, what);
    let value = 0n;
    for (let i = 15; i >= 0; i--) value = (value << 8n) | BigInt(field[i] as number);
    return BigInt.asIntN(128, value);
  };
  // A compact unsigned integer of at most `most` bytes: its first byte's two low bits give its length (1, 2, 4, or 4
  // more than its upper six bits).
  const compact = (most: number, what: string): bigint => {
    const first = take(1, what)[0] as number;
    const mode = first & 0b11;
    const rest = mode === 0 ? 0 : mode === 1 ? 1 : mode === 2 ? 3 : (first >> 2) + 4;
    if (mode === 3 && rest > most) throw new Error(`${what} is longer than ${most} bytes`);
    const tail = take(rest, what);
    if (mode !== 3) {
      let value = BigInt(first);
      tail.forEach((byte, i) => {
        value |= BigInt(byte) << BigInt(8 * (i + 1));
      });
      return value >> 2n;
    }
    let value = 0n;
    for (let i = tail.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(tail[i] as number);
    return value;
  };
  body(costModel, "the cost model");
  for (let i = 0; i < 8; i++) compact(8, "a limit");
  signed("the block withdrawal minimum multiple");
  if (layout.ledger9) compact(8, "the contract metadata limit");
  body(dust, "the Dust parameters");
  const feePricesOffset = at;
  const feePrices: FeePriceValues = {
    overallPrice: signed("the fee prices"),
    readFactor: signed("the fee prices"),
    computeFactor: signed("the fee prices"),
    blockUsageFactor: signed("the fee prices"),
    writeFactor: signed("the fee prices"),
  };
  const globalTtl = signed("global_ttl");
  signed("the cost dimension minimum ratio");
  signed("the price adjustment parameter");
  compact(4, "the bridge fee");
  compact(16, "the bridge minimum");
  if (layout.ledger9) signed("the minimum block price");
  if (at !== bytes.length) throw new Error(`the parameters hold ${bytes.length - at} bytes after their last field`);
  return { tag: head.tag, feePrices, feePricesOffset, globalTtl };
}

/** The largest value a stored seconds count takes: a PostgreSQL `bigint`. */
const SECONDS_LIMIT = 2n ** 63n;

/**
 * What the adapter reads of `parameters`, the ledger parameters after a block, whose tagged serialization is `bytes`
 * ({@link LedgerParameterValues}): the Dust parameters from the package's accessors, `global_ttl` and the fee prices
 * by {@link parameterLayoutOf}, each fee price checked against the package's number. Anything it cannot read, or that
 * is not in its form (an integer in its range), gives the reason instead ({@link UnreadParameterValues}), so applying a
 * block does not fail on the parameters. A `WebAssembly.RuntimeError` is passed on: a trap leaves the package in no
 * known state, and the worker ends its thread on one (`./worker/run.ts`).
 */
export function parameterValuesOf(parameters: RawParameters, bytes: Uint8Array): LedgerParameterValues | UnreadParameterValues {
  let costModel: RawParameters["transactionCostModel"] | undefined;
  let dust: RawParameters["dust"] | undefined;
  try {
    costModel = parameters.transactionCostModel;
    dust = parameters.dust;
    const layout = parameterLayoutOf(bytes, costModel.serialize(), dust.serialize());
    const prices = parameters.feePrices;
    for (const name of FEE_PRICE_NAMES) {
      const read = fixedPointNumber(layout.feePrices[name]);
      if (read !== prices[name]) throw new Error(`the fee price ${name} read as ${read}, the package's is ${String(prices[name])}`);
    }
    const within = (value: unknown, limit: bigint, what: string): bigint => {
      if (typeof value !== "bigint" || value < 0n || value >= limit) {
        throw new Error(`${what} is not an integer from 0 below 2^${limit.toString(2).length - 1}: ${String(value)}`);
      }
      return value;
    };
    return {
      tag: layout.tag,
      globalTtl: within(layout.globalTtl, SECONDS_LIMIT, "global_ttl"),
      dust: {
        nightDustRatio: within(dust.nightDustRatio, U64_LIMIT, "the night Dust ratio"),
        generationDecayRate: within(dust.generationDecayRate, 2n ** 32n, "the generation decay rate"),
        dustGracePeriodSeconds: within(dust.dustGracePeriodSeconds, SECONDS_LIMIT, "the Dust grace period"),
      },
      feePrices: layout.feePrices,
      feePricesOffset: layout.feePricesOffset,
    };
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return { unread: error instanceof Error ? error.message : String(error) };
  } finally {
    freeGot(costModel);
    freeGot(dust);
  }
}

/** The length of the ledger's `NIGHT` token type, which is that many zero bytes. */
const NIGHT_BYTES = 32;

/** Reads the fields of the package's unshielded values, checked; each names what it read when it is in another form. */
const unshieldedField = {
  /** 32 bytes the package gives as hexadecimal text (an intent hash, an address, a token type). */
  bytes32(value: unknown, what: string): Uint8Array {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error(`${what} is not 32 bytes of hexadecimal: ${String(value)}`);
    return bytesOf(value);
  },
  /** A `u128`. */
  value(value: unknown, what: string): bigint {
    if (typeof value !== "bigint" || value < 0n || value >= U128_LIMIT) throw new Error(`${what} is not an integer from 0 below 2^128: ${String(value)}`);
    return value;
  },
  /** A `u32`, which the package gives as a number. */
  outputNo(value: unknown, what: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= 2 ** 32) throw new Error(`${what} is not an integer from 0 below 2^32: ${String(value)}`);
    return value;
  },
};

/**
 * The changes of one unshielded offer, `offer` of the intent `intent`, applied in `segment`: its spends, then its
 * outputs ({@link UnshieldedChange}). The intent's hash is read only when the offer has an output.
 */
export function offerChangesOf(
  functions: Pick<UnshieldedFunctions, "addressFromKey">,
  intent: Pick<RawIntent, "intentHash">,
  offer: RawUnshieldedOffer,
  segment: number,
): UnshieldedChange[] {
  const read = unshieldedField;
  const changes: UnshieldedChange[] = [];
  const inputs = offer.inputs;
  if (!Array.isArray(inputs)) throw new Error(`the inputs of segment ${segment}'s unshielded offer are not a list`);
  inputs.forEach((input, i) => {
    const what = `input ${i} of segment ${segment}'s unshielded offer`;
    if (typeof input !== "object" || input === null) throw new Error(`${what} is missing`);
    const spend = input as Record<string, unknown>;
    changes.push({
      kind: "spent",
      source: "offer",
      intentHash: read.bytes32(spend.intentHash, `the intent hash of ${what}`),
      outputNo: read.outputNo(spend.outputNo, `the output number of ${what}`),
      owner: read.bytes32(functions.addressFromKey(spend.owner as never), `the address of the key of ${what}`),
      tokenType: read.bytes32(spend.type, `the token type of ${what}`),
      value: read.value(spend.value, `the value of ${what}`),
      segment,
    });
  });
  const outputs = offer.outputs;
  if (!Array.isArray(outputs)) throw new Error(`the outputs of segment ${segment}'s unshielded offer are not a list`);
  if (outputs.length === 0) return changes;
  const intentHash = read.bytes32(intent.intentHash(segment), `the intent's hash for segment ${segment}`);
  outputs.forEach((output, outputNo) => {
    const what = `output ${outputNo} of segment ${segment}'s unshielded offer`;
    if (typeof output !== "object" || output === null) throw new Error(`${what} is missing`);
    const made = output as Record<string, unknown>;
    changes.push({
      kind: "created",
      source: "offer",
      intentHash,
      outputNo,
      owner: read.bytes32(made.owner, `the owner of ${what}`),
      tokenType: read.bytes32(made.type, `the token type of ${what}`),
      value: read.value(made.value, `the value of ${what}`),
      segment,
    });
  });
  return changes;
}

/** The one output a claim creates when it applies ({@link UnshieldedChange}, `source` `claim`). */
export function claimChangeOf(functions: UnshieldedFunctions, claim: RawClaim): UnshieldedChange {
  const read = unshieldedField;
  const intentHash = functions.claimIntentHash(claim as never);
  if (!(intentHash instanceof Uint8Array) || intentHash.length !== 32) throw new Error("a claim's intent hash is not 32 bytes");
  return {
    kind: "created",
    source: "claim",
    intentHash: Uint8Array.from(intentHash),
    outputNo: 0,
    owner: read.bytes32(functions.addressFromKey(claim.owner as never), "the address of a claim's key"),
    tokenType: new Uint8Array(NIGHT_BYTES),
    value: read.value(claim.value, "a claim's value"),
    segment: 0,
  };
}

/** The reason unshielded changes were not read: `error`'s, unless it is a trap of the package, which is passed on. */
function unreadUnshielded(error: unknown): UnreadUnshieldedChanges {
  if (error instanceof WebAssembly.RuntimeError) throw error;
  return { unread: error instanceof Error ? error.message : String(error) };
}

/** `transaction`'s identifiers as bytes, or why they were not read; a trap of the package is passed on. */
export function identifiersOf(transaction: Pick<RawTransaction, "identifiers">): Uint8Array[] | UnreadIdentifiers {
  try {
    return transaction.identifiers().map((id) => {
      if (typeof id !== "string" || !/^(?:[0-9a-f]{2})+$/.test(id)) throw new Error(`an identifier is not hex: ${JSON.stringify(id)}`);
      return bytesOf(id);
    });
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return { unread: error instanceof Error ? error.message : String(error) };
  }
}

const asRaw = (state: StateHandle): RawState => state as unknown as RawState;
const asHandle = (state: RawState): StateHandle => state as unknown as StateHandle;

/** The adapter of one ledger version (see the header). */
export function createLedgerAdapter(spec: AdapterSpec): LedgerPackage {
  const { raw } = spec;
  const natives = new WeakMap<Uint8Array, Native>();
  const packages = Object.freeze({ [spec.release.packages[0]!.name]: raw as unknown });
  // Ledger 9 and later read a Dust event's values; ledger 8's Dust state did not survive the fork to 9.
  const dust: DustFunctions | null = spec.ledger === "v8" ? null : raw;

  function nativeOf(bytes: Uint8Array): Native {
    const known = natives.get(bytes);
    if (known !== undefined) return known;
    const tag = tagOf(bytes);
    let native: Native;
    if (tag !== null && /^system-transaction\[v[0-9]+\]$/.test(tag)) {
      native = { kind: "system", transaction: raw.SystemTransaction.deserialize(bytes) };
    } else {
      const markers = tag === null ? null : markersOf(tag);
      if (markers === null) {
        throw new Error(`ledger ${spec.ledger}: not a transaction this adapter reads (tag ${JSON.stringify(tag)})`);
      }
      native = { kind: "regular", transaction: raw.Transaction.deserialize(...markers, bytes) };
    }
    natives.set(bytes, native);
    return native;
  }

  /**
   * A regular transaction's segments and unshielded changes, from one walk over its intents (see the header). The
   * guaranteed offers' changes come first, intents ascending, then each intent's fallible offer's.
   */
  function walk(transaction: RawTransaction): Pick<ParsedTransaction, "segments" | "unshielded"> {
    const intents = [...(transaction.intents ?? new Map<number, RawIntent>())].sort(([a], [b]) => a - b);
    const guaranteed: UnshieldedChange[] = [];
    const fallible: UnshieldedChange[] = [];
    let unread: UnreadUnshieldedChanges | null = null;
    const offerOf = (intent: RawIntent, segment: number, which: "guaranteedUnshieldedOffer" | "fallibleUnshieldedOffer", into: UnshieldedChange[]): void => {
      if (unread !== null) return;
      let offer: RawUnshieldedOffer | undefined;
      try {
        offer = intent[which];
        if (offer !== undefined) into.push(...offerChangesOf(raw, intent, offer, segment));
      } catch (error) {
        unread = unreadUnshielded(error);
      } finally {
        freeGot(offer);
      }
    };
    const segments = intents.map(([segment, intent]) => {
      const actions = intent.actions;
      const result = {
        segment,
        calls: actions
          .filter((action) => action instanceof raw.ContractCall)
          .map((action) => {
            const call = action as { address: string; entryPoint: Uint8Array | string };
            return { address: bytesOf(call.address), entryPoint: nameBytes(call.entryPoint) };
          }),
        deploys: actions
          .filter((action) => action instanceof raw.ContractDeploy)
          .map((action) => ({ address: bytesOf((action as { address: string }).address) })),
        maintains: actions
          .filter((action) => action instanceof raw.MaintenanceUpdate)
          .map((action) => ({ address: bytesOf((action as { address: string }).address) })),
      };
      // The ledger applies a guaranteed offer in segment 0 and a fallible one in its intent's own.
      offerOf(intent, 0, "guaranteedUnshieldedOffer", guaranteed);
      offerOf(intent, segment, "fallibleUnshieldedOffer", fallible);
      // New objects of the getters, freed at once (see `fallibleSegments`).
      for (const action of actions) freeGot(action);
      freeGot(intent);
      return result;
    });
    if (unread === null && intents.length === 0) {
      // A claim holds no intent: its one output.
      let claim: RawClaim | undefined;
      try {
        claim = transaction.rewards;
        if (claim !== undefined) guaranteed.push(claimChangeOf(raw, claim));
      } catch (error) {
        unread = unreadUnshielded(error);
      } finally {
        freeGot(claim);
      }
    }
    return { segments, unshielded: unread ?? [...guaranteed, ...fallible] };
  }

  /**
   * The contracts of `listed` (hexadecimal addresses) that `transaction` touched, given which of its segments
   * `succeeded` ({@link ApplyInput.transactionContracts}), read from its native intents: each action's kind, its
   * intent's segment and, for a call, whether it has a guaranteed transcript.
   */
  function touchedOf(transaction: RawTransaction, succeeded: (segment: number) => boolean, listed: ReadonlySet<string>): Set<string> {
    const touched = new Set<string>();
    for (const [segment, intent] of transaction.intents ?? new Map<number, RawIntent>()) {
      const actions = intent.actions;
      for (const action of actions) {
        const isCall = action instanceof raw.ContractCall;
        if (isCall || action instanceof raw.ContractDeploy || action instanceof raw.MaintenanceUpdate) {
          const address = (action as { address: string }).address.toLowerCase();
          if (listed.has(address) && !touched.has(address)) {
            let applied = succeeded(segment);
            if (!applied && isCall) {
              // A guaranteed transcript runs in segment 0, whatever its intent's segment.
              const transcript = (action as { guaranteedTranscript: unknown }).guaranteedTranscript;
              applied = transcript !== undefined && succeeded(0);
              freeGot(transcript);
            }
            if (applied) touched.add(address);
          }
        }
        // New objects of the getters, freed at once (see `fallibleSegments`).
        freeGot(action);
      }
      freeGot(intent);
    }
    return touched;
  }

  /** The ledger parameters of `state`, a block's state after it: their serialization, and what the adapter reads of them. */
  function parametersOf(state: RawState): StateParameters {
    const afterParameters = state.parameters;
    try {
      const parameters = afterParameters.serialize();
      return { parameters, parameterValues: parameterValuesOf(afterParameters, parameters) };
    } finally {
      free(afterParameters);
    }
  }

  function apply(handle: StateHandle, input: ApplyInput): AppliedBlock {
    const outcomes = input.outcomes;
    if (outcomes !== undefined && outcomes.length !== input.transactions.length) {
      throw new RangeError(
        `block ${input.height}: ${outcomes.length} chain outcomes for ${input.transactions.length} transactions`,
      );
    }
    const listedContracts = input.transactionContracts;
    if (listedContracts !== undefined && listedContracts.length !== input.transactions.length) {
      throw new RangeError(
        `block ${input.height}: contract lists for ${listedContracts.length} transactions, and it has ${input.transactions.length}`,
      );
    }
    const strictness = new raw.WellFormedStrictness();
    strictness.enforceBalancing = false;
    strictness.verifyNativeProofs = false;
    strictness.verifyContractProofs = false;
    const blockTime = new Date(Number(input.timestampMs));
    const parentTime = new Date(Number(input.parentTimestampMs + PARENT_TIME_BUMP_MS));
    const context: RawBlockContext = {
      secondsSinceEpoch: input.timestampMs / 1000n,
      secondsSinceEpochErr: BLOCK_TIME_ERROR_SECONDS,
      parentBlockHash: hexText(input.parentHash),
      lastBlockTime: input.parentTimestampMs / 1000n,
    };
    const results: TransactionResult[] = [];
    const events: LedgerEvent[] = [];
    const logs: VmLog[] = [];
    const transactionKeys: TransactionContractKey[] = [];
    // The states this call makes; all but the one it returns are freed.
    const made: RawState[] = [];
    let state = asRaw(handle);
    let fullness = NO_COST;
    let regularApplied = false;

    const collect = (emitted: RawEvent[], transaction: number): void => {
      for (const event of emitted) {
        const kind = eventKindOf(event);
        if (kind !== "contract-log") events.push(ledgerEventOf(event, kind, transaction, dust));
        else if (spec.loggedValue !== null) logs.push(vmLogOf(event, transaction, logs.length, spec.loggedValue));
        free(event);
      }
    };
    const wellFormedAt = (transaction: RawTransaction, time: Date): object | null => {
      try {
        return transaction.wellFormed(state, strictness, time);
      } catch {
        return null;
      }
    };

    try {
      input.transactions.forEach((bytes, index) => {
        const native = timed("deserialize", () => nativeOf(bytes));
        const failedOnChain = outcomes?.[index] === "failure";
        if (native.kind === "system") {
          if (failedOnChain) {
            results.push({ outcome: "failure", segments: [] });
            return;
          }
          const parameters = state.parameters;
          const cost = raw.systemTransactionCost(native.transaction, parameters);
          free(parameters);
          let applied: [RawState, RawEvent[]];
          try {
            applied = timed("applySystem", () => state.applySystemTx(native.transaction, blockTime));
          } catch (error) {
            throw new Error(`ledger ${spec.ledger}: system transaction ${index} of block ${input.height} failed`, {
              cause: error,
            });
          }
          made.push(applied[0]);
          state = applied[0];
          fullness = addCosts(fullness, cost);
          results.push({ outcome: "success", segments: [] });
          collect(applied[1], index);
          return;
        }
        const transaction = native.transaction;
        const segments = timed("segments", () => [0, ...fallibleSegments(transaction)]);
        const failure: TransactionResult = {
          outcome: "failure",
          segments: segments.map((segment) => ({ segment, success: false })),
        };
        if (failedOnChain) {
          results.push(failure);
          return;
        }
        const verified = timed(
          "wellFormed",
          () =>
            wellFormedAt(transaction, blockTime) ??
            (input.firstRegularAtParentTime && !regularApplied ? wellFormedAt(transaction, parentTime) : null),
        );
        if (verified === null) {
          results.push(failure);
          return;
        }
        const parameters = state.parameters;
        let cost: SyntheticCost;
        try {
          cost = timed("cost", () => transaction.cost(parameters, true));
        } catch {
          free(parameters);
          free(verified);
          results.push(failure);
          return;
        }
        free(parameters);
        const transactionContext = new raw.TransactionContext(state as never, context);
        const [next, result] = timed("stateApply", () => state.apply(verified, transactionContext));
        free(verified);
        free(transactionContext);
        if (result.type === "failure") {
          free(next);
          free(result);
          results.push(failure);
          return;
        }
        made.push(next);
        state = next;
        regularApplied = true;
        fullness = addCosts(fullness, cost);
        let succeeded: (segment: number) => boolean;
        if (result.type === "success") {
          results.push({ outcome: "success", segments: segments.map((segment) => ({ segment, success: true })) });
          succeeded = () => true;
        } else {
          // `successfulSegments` is true for the segments that failed (`ledger-wasm/src/tx.rs`: `v.is_err()`; issue
          // 00018-wasm-successful-segments-are-failed-segments).
          const failed = [...result.successfulSegments!].sort(([a], [b]) => a - b);
          results.push({
            outcome: "partial",
            segments: failed.map(([segment, isFailed]) => ({ segment, success: !isFailed })),
          });
          // Segment 0 succeeded in every result that is not a failure, listed or not.
          const failedSegments = new Set(failed.filter(([, isFailed]) => isFailed).map(([segment]) => segment));
          succeeded = (segment) => !failedSegments.has(segment);
        }
        const listed = listedContracts?.[index] ?? [];
        if (listed.length > 0) {
          const touched = timed("touched", () => touchedOf(transaction, succeeded, new Set(listed.map(hexText))));
          timed("transactionKeys", () => {
            for (const address of touched) {
              // Taken now: the key holds its node until the next flush, after `next` is freed with the block's states.
              const stateKey = raw.contractStateKey(next, bytesOf(address));
              if (stateKey !== null) transactionKeys.push({ address: bytesOf(address), txIndex: index, stateKey });
            }
          });
        }
        timed("events", () => collect(result.events, index));
        free(result);
      });

      const after = timed("postBlockUpdate", () => raw.postBlockUpdateExact(state, blockTime, fullness));
      // By address bytes, then transaction index: the keys were taken in transaction order, and the sort is stable.
      transactionKeys.sort((a, b) => Buffer.compare(a.address, b.address));
      return {
        state: asHandle(after),
        output: { results, events, logs, ...parametersOf(after) },
        transactionKeys,
      };
    } finally {
      for (const intermediate of made) free(intermediate);
      free(strictness);
    }
  }

  const adapter: LedgerPackage = {
    ledger: spec.ledger,
    versionName: spec.release.versionName,
    rawPackages: () => packages,
    parseTransaction(bytes, index) {
      if (!Number.isSafeInteger(index) || index < 0) throw new RangeError(`not a transaction index: ${index}`);
      const native = nativeOf(bytes);
      return {
        index,
        hash: sha256(bytes),
        kind: native.kind,
        size: bytes.length,
        bytes,
        ...(native.kind === "system"
          ? { segments: [], unshielded: [], identifiers: [] }
          : { ...walk(native.transaction), identifiers: identifiersOf(native.transaction) }),
      };
    },
    nativeTransaction: (bytes) => nativeOf(bytes).transaction,
    forgetTransactions(transactions) {
      for (const bytes of transactions) {
        const native = natives.get(bytes);
        if (native === undefined) continue;
        natives.delete(bytes);
        free(native.transaction);
      }
    },
    emptyState: (networkId = spec.networkId) => asHandle(raw.LedgerState.blank(networkId)),
    genesisState: (bytes) => asHandle(raw.LedgerState.deserialize(bytes)),
    networkIdOf: (state) => networkIdOf(asRaw(state)),
    stateSummary(state) {
      const trees = raw.stateTrees(asRaw(state));
      return {
        zswapFirstFree: trees.zswapFirstFree,
        zswapRoot: trees.zswapRoot,
        dustCommitmentFirstFree: trees.dustCommitmentFirstFree,
        dustCommitmentRoot: trees.dustCommitmentRoot,
        dustGenerationFirstFree: trees.dustGenerationFirstFree,
        dustGenerationRoot: trees.dustGenerationRoot,
      };
    },
    stateParameters: (state) => parametersOf(asRaw(state)),
    dispose: (state) => free(state),
    load: (stateKey, store) => asHandle(raw.loadState(stateKey, store)),
    apply,
    stateRoot: (state) => raw.stateRoot(asRaw(state)),
    stateKey: (state) => raw.stateKey(asRaw(state)),
    flush: () => raw.flushNodes(),
    persist: (key) => raw.persistKey(key),
    release: (key) => raw.releaseKey(key),
    childRefs: (children) => raw.childRefs(children),
    evict: (keys) => raw.evictKeys(keys),
    contractStateKey: (state, address) => raw.contractStateKey(asRaw(state), address),
    contractZswapStateKey: (state, address) => raw.contractZswapStateKey(asRaw(state), address),
    decodeLogItem: spec.decodeLogItem,
  };
  const convert = spec.convertFromV8;
  if (convert !== undefined) adapter.convertFromV8 = (v8StateKey, store) => asHandle(convert(v8StateKey, store));
  if (raw.loadContractState !== undefined) {
    const load = raw.loadContractState;
    adapter.loadContractState = (stateKey, store) => load(stateKey, store);
  }
  return Object.freeze(adapter);
}
