/**
 * The `LedgerPackage` interface: one adapter per ledger version, so the ledger worker and ledger tasks use every
 * version the same way. The adapters are `./v8.ts` and `./v9.ts`, built on `./adapter.ts`; `./load.ts` loads them in
 * Node.js.
 *
 * **What crosses threads.** A ledger package's native objects stay in the thread that made them, the ledger worker,
 * because Node.js's structured clone drops their prototypes. These are its ledger states ({@link StateHandle}), its
 * parsed transactions ({@link LedgerPackage.nativeTransaction}), the packages themselves
 * ({@link LedgerPackage.rawPackages}) and the {@link NodeStore} it reads through. Everything else an adapter returns is
 * plain, structured-cloneable data (objects, arrays, strings, numbers, booleans, `bigint`s, `null` and `Uint8Array`s):
 * {@link ParsedTransaction}, {@link ApplyOutput}, {@link NodeBatch}, keys, roots and {@link LogItem}s. That is what the
 * worker posts to the main thread. An adapter works the same in any thread: nothing in it is tied to the main thread
 * or to a worker.
 *
 * **Additions to the design's interface.** The design's `apply` returns no state, its `parseTransaction` can neither
 * number a transaction nor hand on the native object a ledger task needs, and it leaves `LedgerEvent` and `LogItem`
 * undefined. Here:
 * - `apply` returns the state after the block together with its output ({@link AppliedBlock});
 * - `parseTransaction` takes the transaction's index;
 * - {@link LedgerPackage.nativeTransaction} returns the native object made by the single parse;
 * - an adapter is made for one network id (for {@link LedgerPackage.emptyState}).
 */

import type { LedgerName } from "../config/build.js";

export type { LedgerName };

declare const stateHandle: unique symbol;

/**
 * A ledger state of one ledger package: the package's own native object, opaque outside its adapter. It never leaves
 * the thread that made it, and only the adapter that made it may be given it.
 */
export interface StateHandle {
  readonly [stateHandle]: "ledger-state";
}

/**
 * A synchronous store of ledger nodes in the node's `layout-v2` storage: each node under its 32-byte key, with its
 * payload and the serialization of its child list. The ledger worker's store reads the database through the node-store
 * bridge. `get` must not call into the ledger package.
 */
export interface NodeStore {
  get(key: Uint8Array): { data: Uint8Array; children: Uint8Array } | null;
}

/** A ledger node as `core_ledger_state.nodes` stores it. */
export interface StoredNode {
  key: Uint8Array;
  data: Uint8Array;
  children: Uint8Array;
}

/**
 * What a flush gives the writer, both lists in key order:
 * - the nodes created since the previous flush that are reachable from a key whose root count rose;
 * - the signed change of each root count that changed since then.
 */
export interface NodeBatch {
  inserts: StoredNode[];
  rootCounts: { key: Uint8Array; delta: number }[];
}

/**
 * A transaction's outcome as the chain recorded it in its events:
 * - `success`: `TxApplied`, or a system transaction's `SystemTransactionApplied`;
 * - `partial`: `TxPartialSuccess`;
 * - `failure`: `ExtrinsicFailed`; the extrinsic failed at dispatch, so the node left the state as it was.
 */
export type ChainOutcome = "success" | "partial" | "failure";

/** A block to apply: its transactions in application order, as the chain carries them. */
export interface ApplyInput {
  transactions: Uint8Array[];
  /**
   * Each transaction's chain outcome, in {@link transactions}' order, one per transaction.
   *
   * A transaction whose outcome is `failure` is skipped, as the official indexer skips it (`midnight-indexer`
   * `chain-indexer/src/domain/ledger_state.rs` `apply_transactions`, `failed_regular_transaction`): the ledger is not
   * asked, its result is a `failure`, its cost is not counted, and it does not count as the first regular transaction
   * for {@link ApplyInput.firstRegularAtParentTime}. Any other transaction is replayed and the ledger decides its
   * result.
   *
   * Absent means no outcome is known (a block built offline, as in tests), and every transaction is replayed. That is
   * exact when the chain applied them all, or when the ledger itself fails each one the chain failed. But the v9 node
   * also fails an extrinsic whose cost would take the block over its limits (`midnight-node`
   * `ledger/src/ledger_9/post_block_update.rs` `prevalidate_post_block_update`), which only the outcome shows; so a
   * block from the chain always carries outcomes.
   */
  outcomes?: readonly ChainOutcome[];
  height: bigint;
  hash: Uint8Array;
  parentHash: Uint8Array;
  timestampMs: bigint;
  parentTimestampMs: bigint;
  /**
   * True for blocks built by runtimes 0.22, 1.0 below 1.0.300 and 2.0, and never for block 0. The first regular
   * transaction to apply, and any failed regular transactions before it, are then also accepted when they are well
   * formed at the parent block's timestamp + 12,000 ms.
   */
  firstRegularAtParentTime: boolean;
  /**
   * For each transaction, in {@link transactions}' order, the contracts (32-byte addresses) whose state after it is
   * taken ({@link AppliedBlock.transactionKeys}): those it names in a call, a deploy or a maintenance update. Absent,
   * no such state is taken. Only a listed contract that the transaction touched gets a key: one of its actions on the
   * contract applied. A call applied when its guaranteed transcript ran (segment 0 succeeded) or its intent's segment
   * succeeded; a deploy or a maintenance update when its intent's segment succeeded. A transaction whose result is a
   * `failure` touches nothing.
   */
  transactionContracts?: readonly (readonly Uint8Array[])[];
}

/** How a transaction applied, and each of its segments: 0, the guaranteed one, then the fallible ones in order. */
export interface TransactionResult {
  outcome: "success" | "partial" | "failure";
  segments: { segment: number; success: boolean }[];
}

/** The kinds of ledger event `apply` reports: every event except contract logs. */
export type LedgerEventKind =
  | "zswap-input"
  | "zswap-output"
  | "contract-deploy"
  | "param-change"
  | "dust-initial-utxo"
  | "dust-generation-dtime-update"
  | "dust-spend-processed";

/**
 * The kind of a zswap output's preimage evidence (the ledger's `ZswapPreimageEvidence`): its coin encrypted to the
 * recipient (`ciphertext`), its coin and recipient in the clear (`public`, which only the ledger's shielded treasury
 * payment makes, disabled in every ledger this build carries), or neither (`none`: the sender left the ciphertext out,
 * as for an output a contract owns).
 */
export type ZswapEvidence = "ciphertext" | "public" | "none";

/** The byte length of a zswap output's ciphertext ({@link LedgerEvent.ciphertext}): a point and six elements. */
export const ZSWAP_CIPHERTEXT_BYTES = 224;

/** The depth of the Dust generation tree (the ledger's `DUST_GENERATION_TREE_DEPTH`): a record's path has 32 entries. */
export const DUST_GENERATION_TREE_DEPTH = 32;

/**
 * What a Dust event of ledger 9 or a later ledger holds, as values ({@link LedgerEvent.dust}), one shape per kind.
 * Encodings, the same in every shape:
 * - a field element (a key, a nonce, a commitment, a nullifier): 32 bytes, the element little-endian, as
 *   {@link LedgerEvent.nullifier};
 * - an initial nonce and a generation leaf: the ledger's 32 bytes as they are;
 * - a time: whole seconds since the Unix epoch;
 * - a Dust value or fee: specks; a Night value: stars; a position or an index: its number from 0.
 *
 * Each shape gives the event as it is, also where the ledger makes two of its values agree (a first coin's owner and
 * its record's, its `seq`; an update's path length, its carried leaf and its record's hash): the adapter reads every
 * event whose fields have their form, and a core module that stores the values checks those agreements
 * (`src/backbone/core-dust-generations/`), so a server without it applies the block as the ledger gave it. An event
 * whose fields do not have their form carries {@link UnreadDustFields} instead.
 */
export type DustEventFields = DustSpend | DustFirstCoin | DustGenerationUpdate;

/**
 * A Dust event whose values the adapter did not read, and why: a field the package gives in another form than the
 * one the adapter reads (the reason names the field). Applying the block does not fail on it; a module that stores
 * the Dust values refuses the block with the reason.
 */
export interface UnreadDustFields {
  readonly unread: string;
}

/** A `dust-spend-processed` event: a Dust coin spent, and the coin it became. */
export interface DustSpend {
  readonly kind: "spend";
  /** The spent coin's nullifier. */
  readonly nullifier: Uint8Array;
  /** The time the spend declared (the ledger's `declared_time`), from which the new coin is derived. */
  readonly declaredTime: bigint;
  /** The fee it paid (`v_fee`), in specks. */
  readonly fee: bigint;
  /** The new coin's commitment. */
  readonly commitment: Uint8Array;
  /** The new coin's position in the Dust commitment tree. */
  readonly commitmentIndex: bigint;
}

/**
 * A `dust-initial-utxo` event: a first coin, the first Dust coin of a Night output, with the generation record the same
 * event appends for that Night. The ledger makes the coin's owner the record's, its initial nonce the record's nonce,
 * and its `seq` 0; the event carries each of them, as it is.
 */
export interface DustFirstCoin {
  readonly kind: "first-coin";
  /** The coin's initial value, in specks. */
  readonly initialValue: bigint;
  /** Its owner's Dust public key (`output.owner`). */
  readonly owner: Uint8Array;
  /** Its nonce, the ledger's `dust_first_nonce(initialNonce, owner)`. */
  readonly nonce: Uint8Array;
  /** The Night output's initial nonce: the coin's `backing_night`. */
  readonly initialNonce: Uint8Array;
  /** Its sequence number among its Night's Dust coins (`output.seq`): 0 for a first coin, as the ledger makes it. */
  readonly seq: number;
  /** Its creation time (`ctime`): the block's time, or the observed time of a cNIGHT entry. */
  readonly creationTime: bigint;
  /** Its position in the Dust commitment tree. */
  readonly commitmentIndex: bigint;
  /** Its commitment, which the event does not carry: computed by the package's `dustCommitment`. */
  readonly commitment: Uint8Array;
  /** The record's index in the generation tree. */
  readonly generationIndex: bigint;
  /** The record's owner (`generation.owner`): the coin's {@link owner}, as the ledger makes it. */
  readonly recordOwner: Uint8Array;
  /** The record's nonce (`generation.nonce`): the coin's {@link initialNonce}, as the ledger makes it. */
  readonly recordInitialNonce: Uint8Array;
  /** The record's Night value, in stars. */
  readonly nightValue: bigint;
  /** The record's `dtime`, the time its Night was spent: null while unspent, as the ledger creates every record. */
  readonly dtime: bigint | null;
  /** The record's leaf in the generation tree, computed: the ledger's `merkle_hash` of the record, byte 31 zero. */
  readonly generationLeaf: Uint8Array;
}

/**
 * A `dust-generation-dtime-update` event: a generation record rewritten in place, its `dtime` set, when its Night is
 * spent (or its cNIGHT entry destroyed). The ledger gives it the record's path in the generation tree, of the tree's
 * {@link DUST_GENERATION_TREE_DEPTH} entries, and the record's new leaf; the event carries both as they are.
 */
export interface DustGenerationUpdate {
  readonly kind: "generation-update";
  /**
   * The record's index in the generation tree, which the event gives only as its insertion path: entry k, from the leaf
   * up, going right sets bit k. Read from every entry the path has.
   */
  readonly generationIndex: bigint;
  /** The number of entries of the record's path: {@link DUST_GENERATION_TREE_DEPTH}, as the ledger makes it. */
  readonly pathLength: number;
  /**
   * The record's new `dtime`, the time its Night was spent; null where the record has the unspent Night's
   * (`Timestamp::MAX`), which the ledger never gives an update.
   */
  readonly dtime: bigint | null;
  /** The record's Night value, in stars. */
  readonly nightValue: bigint;
  /** The record's owner, a Dust public key. */
  readonly owner: Uint8Array;
  /** The record's nonce: its Night output's initial nonce. */
  readonly initialNonce: Uint8Array;
  /** The record's new leaf, as the event carries it (`leaf_hash`). */
  readonly generationLeaf: Uint8Array;
  /**
   * The record's leaf computed from the record: the ledger's `merkle_hash`, byte 31 zero; the carried
   * {@link generationLeaf}, as the ledger makes it.
   */
  readonly computedLeaf: Uint8Array;
}

/** A ledger event other than a contract log, as `core-ledger-state` stores it. */
export interface LedgerEvent {
  /** The index of its transaction in {@link ApplyInput.transactions}. */
  transaction: number;
  kind: LedgerEventKind;
  logicalSegment: number;
  physicalSegment: number;
  /** The ledger's tagged serialization of the event. */
  bytes: Uint8Array;
  /** A zswap input's nullifier, or a DUST spend's (32 bytes, the field element little-endian). */
  nullifier: Uint8Array | null;
  /** A zswap output's commitment, or a DUST spend's new commitment (32 bytes, as `nullifier`). */
  commitment: Uint8Array | null;
  /** A zswap output's tree index, a DUST spend's commitment index, or a DUST initial UTXO's generation index. */
  treeIndex: bigint | null;
  /** The contract a zswap input or output belongs to, or the contract a deploy created. */
  contractAddress: Uint8Array | null;
  /** A zswap output's preimage evidence kind; null for every other kind of event. */
  evidence: ZswapEvidence | null;
  /**
   * A zswap output's ciphertext, when its evidence is one ({@link ZSWAP_CIPHERTEXT_BYTES} bytes): the sender's
   * one-time point in its 32-byte compressed encoding, then the six elements, each its 32-byte little-endian integer
   * (element 0 encrypts 0, the recipient's test of whether the output is its own; 1 to 5 the coin's nonce, token type
   * and value). Null otherwise.
   */
  ciphertext: Uint8Array | null;
  /**
   * A Dust event's values, read by a package of ledger 9 or later: a `dust-spend-processed` event's
   * {@link DustSpend}, a `dust-initial-utxo` event's {@link DustFirstCoin}, a `dust-generation-dtime-update` event's
   * {@link DustGenerationUpdate}; or, when a field is not in the form the adapter reads, {@link UnreadDustFields} with
   * the reason. Null for every other kind, and for every event of ledger 8, whose Dust state the fork to ledger 9 wiped.
   */
  dust: DustEventFields | UnreadDustFields | null;
}

/** The event types of a MIP-0002 contract log, as the ledger names them. */
export type LogEventType =
  | "ShieldedSpend"
  | "ShieldedReceive"
  | "ShieldedMint"
  | "ShieldedBurn"
  | "UnshieldedSpend"
  | "UnshieldedReceive"
  | "UnshieldedMint"
  | "UnshieldedBurn"
  | "Paused"
  | "Unpaused"
  | "Misc";

/** A contract log as the VM decodes it: `data` is the tagged serialization of the logged value. */
export interface LogItem {
  version: number;
  eventType: LogEventType;
  data: Uint8Array;
}

/** A contract log an applied segment emitted: the `vm-logs` item, stored in `contract_logs.logs`. */
export interface VmLog extends LogItem {
  /** The index of its transaction in {@link ApplyInput.transactions}. */
  transaction: number;
  /** Its number within the block, in emission order, from 0. */
  index: number;
  address: Uint8Array;
  entryPoint: Uint8Array;
  logicalSegment: number;
  physicalSegment: number;
}

/** The Dust parameters (the ledger's `DustParameters`), as the package gives them. */
export interface DustParameterValues {
  /** A Night's Dust cap: the specks each of its stars generates at most (`night_dust_ratio`, a `u64`). */
  readonly nightDustRatio: bigint;
  /** The specks each star generates, and once its Night is spent loses, a second (`generation_decay_rate`, a `u32`). */
  readonly generationDecayRate: bigint;
  /** How far before its block a Dust spend's declared time may be, in seconds (`dust_grace_period`). */
  readonly dustGracePeriodSeconds: bigint;
}

/**
 * The fee prices (the ledger's `FeePrices`), each a `FixedPoint` as the integer it holds: the value × 2^64, an `i128`.
 * The package gives each as the number `fixedPointNumber` computes.
 */
export interface FeePriceValues {
  /** The price of a full block in the average cost dimension, in DUST. */
  readonly overallPrice: bigint;
  /** The factor of the read time dimension. */
  readonly readFactor: bigint;
  /** The factor of the compute time dimension. */
  readonly computeFactor: bigint;
  /** The factor of the block usage dimension. */
  readonly blockUsageFactor: bigint;
  /** The factor of the bytes written and churned dimensions. */
  readonly writeFactor: bigint;
}

/** The fee prices' names, in the order the parameters serialize them. */
export const FEE_PRICE_NAMES = Object.freeze([
  "overallPrice",
  "readFactor",
  "computeFactor",
  "blockUsageFactor",
  "writeFactor",
] as const satisfies readonly (keyof FeePriceValues)[]);

/** The fee prices' length in the parameters' serialization: five `FixedPoint`s, each an `i128` little-endian. */
export const FEE_PRICES_BYTES = 80;

/**
 * A `FixedPoint` as the package gives it to JavaScript: its integer over 2^64 as a double, rounded as the ledger's
 * `f64::from(FixedPoint)` rounds it (`i128 as f64`, to nearest, then an exact division by 2^64).
 */
export function fixedPointNumber(value: bigint): number {
  return Number(value) / 2 ** 64;
}

/**
 * What the ledger adapter reads of the ledger parameters after a block ({@link ApplyOutput.parameterValues}), with
 * the block's own package: the Dust parameters from the package's accessors, and from the parameters' serialization
 * `global_ttl`, which no package exposes, and the fee prices as the ledger holds them (`src/ledger/adapter.ts`
 * `parameterValuesOf`, which checks each against the package).
 */
export interface LedgerParameterValues {
  /** The tag the serialization starts with: `ledger-parameters[v5]` (ledger 8) or `ledger-parameters[v8]` (ledger 9). */
  readonly tag: string;
  /**
   * `global_ttl`, in seconds, as the parameters hold it. Ledger 9 keeps the zswap and Dust roots this long; ledger 8
   * kept the Dust roots this long and the zswap roots 3,600 s, fixed in its code.
   */
  readonly globalTtl: bigint;
  readonly dust: DustParameterValues;
  readonly feePrices: FeePriceValues;
  /**
   * Where the fee prices' {@link FEE_PRICES_BYTES} bytes start in the serialization. The ledger changes them at every
   * block; every other byte only by governance or with the ledger's version.
   */
  readonly feePricesOffset: number;
}

/**
 * Parameters the adapter did not read, and why: a layout it does not know, or a value that does not match the
 * package's. Applying the block does not fail on them; a module that needs the values refuses the block.
 */
export interface UnreadParameterValues {
  readonly unread: string;
}

/** The ledger parameters a state holds, as plain data. */
export interface StateParameters {
  /** The parameters, in the ledger's tagged serialization. */
  parameters: Uint8Array;
  /** What the adapter read of {@link parameters}, or why it did not. */
  parameterValues: LedgerParameterValues | UnreadParameterValues;
}

/** What applying a block produced, as plain data; its parameters are those after the block. */
export interface ApplyOutput extends StateParameters {
  /** One per transaction, in {@link ApplyInput.transactions}' order. */
  results: TransactionResult[];
  events: LedgerEvent[];
  /** Ledger v8 never has any. */
  logs: VmLog[];
}

/**
 * A contract's state key after one transaction that touched it ({@link ApplyInput.transactionContracts}): taken with
 * the package's `contractStateKey` on the state after that transaction. The key holds its node in the package until
 * the next flush, so it can still be persisted after that state is freed.
 */
export interface TransactionContractKey {
  /** The contract's address (32 bytes). */
  readonly address: Uint8Array;
  /** The index of the transaction in {@link ApplyInput.transactions}. */
  readonly txIndex: number;
  /** The key of the contract's state after the transaction (32 bytes). */
  readonly stateKey: Uint8Array;
}

/** {@link LedgerPackage.apply}'s result: the state after the block, which stays in the worker, and the plain output. */
export interface AppliedBlock {
  state: StateHandle;
  output: ApplyOutput;
  /**
   * The key of each contract {@link ApplyInput.transactionContracts} lists after each transaction that touched it,
   * ordered by address bytes, then by transaction index; none when nothing is listed.
   */
  transactionKeys: TransactionContractKey[];
}

/**
 * One change a transaction makes to the ledger's set of unspent unshielded outputs when the part of it that holds the
 * change applies: an output created, or an output spent. It names the output as the ledger's set does (`Utxo`:
 * intent hash, output number, owner, token type, value), so a `spent` change names exactly one `created` change of an
 * earlier transaction, or of an earlier change of its own block.
 *
 * - **An offer's change** (`source` `offer`) comes from an intent's unshielded offer. A guaranteed offer's changes are
 *   decided by segment 0, a fallible offer's by its intent's own segment. A created output's intent hash is its
 *   intent's hash for that segment and its output number its place in the offer's outputs, as the ledger computes
 *   them (`UtxoState::apply_offer`). A spent output's owner is the address of the spend's key; its other fields are
 *   the spend's own.
 * - **A claim's change** (`source` `claim`) is the one output a claim of block rewards or of bridged NIGHT creates:
 *   NIGHT, the claim's value, owned by the address of the claim's key, output number 0, with the intent hash the
 *   ledger derives from the value, the address and the claim's nonce (`claim_unshielded`). The ledger applies a
 *   claim whole, under segment 0, and the transaction's outcome decides it.
 */
export interface UnshieldedChange {
  readonly kind: "created" | "spent";
  readonly source: "offer" | "claim";
  /** The output's intent hash (32 bytes). */
  readonly intentHash: Uint8Array;
  /** The output's number among the outputs of its offer, from 0; a claim's is 0. */
  readonly outputNo: number;
  /** The owner's address (32 bytes). */
  readonly owner: Uint8Array;
  /** The token type (32 bytes); NIGHT is 32 zero bytes. */
  readonly tokenType: Uint8Array;
  /** The value, in the token's smallest unit (a `u128`). */
  readonly value: bigint;
  /** The segment whose success decides the change: 0, the guaranteed one, or a fallible one. */
  readonly segment: number;
}

/**
 * A transaction's unshielded changes the adapter did not read, and why: a field the package gives in another form
 * than the one the adapter reads (the reason names it). Parsing the block does not fail on it; a module that stores
 * the unshielded outputs refuses the block with the reason.
 */
export interface UnreadUnshieldedChanges {
  readonly unread: string;
}

/**
 * A transaction's identifiers the adapter did not read, and why. Parsing the block does not fail on it; a module that
 * stores the identifiers refuses the block with the reason.
 */
export interface UnreadIdentifiers {
  readonly unread: string;
}

/** What modules on the main thread receive as `block-parsed`: plain, structured-cloneable data. */
export interface ParsedTransaction {
  /** Application order. */
  index: number;
  hash: Uint8Array;
  kind: "regular" | "system";
  size: number;
  bytes: Uint8Array;
  segments: {
    segment: number;
    calls: { address: Uint8Array; entryPoint: Uint8Array }[];
    deploys: { address: Uint8Array }[];
    /** The maintenance updates of the segment's intent, each by the address of the contract it updates. */
    maintains: { address: Uint8Array }[];
  }[];
  /**
   * Its unshielded changes ({@link UnshieldedChange}), in the order the ledger applies them: segment 0 first, with the
   * intents ascending by segment and each guaranteed offer's inputs before its outputs; then each fallible segment
   * ascending, its offer's inputs before its outputs. A claim has its one created output; a system transaction has
   * none. When a field is not in the form the adapter reads, {@link UnreadUnshieldedChanges} with the reason.
   */
  unshielded: readonly UnshieldedChange[] | UnreadUnshieldedChanges;
  /**
   * Its identifiers, in the package's order (`Transaction.identifiers()`): one per offer's binding commitment, kept
   * when the transaction is merged with another, unlike its hash. A system transaction has none.
   */
  identifiers: readonly Uint8Array[] | UnreadIdentifiers;
}

/**
 * What `core-ledger-state` stores of a state besides its key and root, in its three tree tables: the first free index
 * and the root of the zswap commitment tree, the DUST commitment tree and the DUST generation tree. They are read as the official indexer
 * reads them from the ledger's Rust state: each root is its tree's root after `rehash()`, in the ledger's untagged
 * serialization (from the vendored packages' patched `stateTrees`). None is null.
 */
export interface StateSummary {
  zswapFirstFree: bigint;
  zswapRoot: Uint8Array;
  dustCommitmentFirstFree: bigint;
  dustCommitmentRoot: Uint8Array;
  dustGenerationFirstFree: bigint;
  dustGenerationRoot: Uint8Array;
}

/**
 * What a module's ledger task is given for a block, in the ledger worker only:
 * - the block;
 * - its native parsed transactions, from the block's single parse;
 * - `rawPackages()` of its ledger;
 * - for a task that declares `needsState`, the state before the block. It is read-only: the committed state the worker
 *   holds. At an upgrade's first block F it is the state of the ledger before the upgrade; block 0 has none.
 */
export interface LedgerTaskBlock {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly ledger: LedgerName;
  /** The native parsed objects ({@link LedgerPackage.nativeTransaction}), in application order. */
  readonly transactions: readonly unknown[];
  /** Only for a task that declares `needsState`, and none at block 0. */
  readonly stateBefore?: StateHandle;
  readonly packages: Readonly<Record<string, unknown>>;
}

/**
 * A module's ledger task, run in the ledger worker once per block. Its result is structured-cloneable plain data (or a
 * promise of it) and becomes the module's `block` item named {@link LedgerTask.name}. It writes nothing and keeps no
 * native object between blocks; it frees what it allocates before it returns.
 */
export interface LedgerTask {
  /** The `block` item of its module its result becomes. */
  readonly name: string;
  /** True: it gets the state before the block, and its module must require `ledger-state`. */
  readonly needsState: boolean;
  run(block: LedgerTaskBlock): unknown;
}

/** One ledger version's adapter. */
export interface LedgerPackage {
  readonly ledger: LedgerName;
  /** The ledger release the packages were built from (`vendor/ledger/<version>/upstream.json`). */
  readonly versionName: string;
  /** The loaded WASM packages, unwrapped, by package name. */
  rawPackages(): Readonly<Record<string, unknown>>;
  /**
   * Parses a transaction as the chain carries it, once: the native object is kept for this very `Uint8Array`, so
   * {@link apply} and {@link nativeTransaction} do not parse it again. Throws when the bytes are not a transaction of
   * this ledger version.
   */
  parseTransaction(bytes: Uint8Array, index: number): ParsedTransaction;
  /** The native parsed transaction for these bytes, parsed now if they were not before; for ledger tasks. */
  nativeTransaction(bytes: Uint8Array): unknown;
  /**
   * Frees now the native objects parsed from these very arrays, which the ledger worker no longer needs. This way no
   * object the garbage collector has not reached yet keeps alive a node that reclamation deletes. They are parsed again
   * if asked for again.
   */
  forgetTransactions(transactions: readonly Uint8Array[]): void;
  /**
   * A blank state of `networkId` (the adapter's network id unless given): block 0's empty state, whose network id is
   * the genesis state's ({@link networkIdOf}).
   */
  emptyState(networkId?: string): StateHandle;
  /** The state `system_properties.genesis_state` carries. */
  genesisState(bytes: Uint8Array): StateHandle;
  /** The state whose root node has key `stateKey`, read from `store` as needed. */
  load(stateKey: Uint8Array, store: NodeStore): StateHandle;
  /** Applies a block with the node's replay rules; `state` itself is unchanged. */
  apply(state: StateHandle, block: ApplyInput): AppliedBlock;
  /**
   * The network id a state carries. The node makes block 0's empty state with the genesis state's own network id
   * (`midnight-node` `node/src/genesis/verification/verify_ledger_state_genesis.rs`, `state.network_id`). It is read
   * from the state's `Debug` rendering, which names it first; that cost grows with the state and is paid at block 0
   * only.
   */
  networkIdOf(state: StateHandle): string;
  /** Compared with `midnight_ledgerStateRoot`. */
  stateRoot(state: StateHandle): Uint8Array;
  /** What `core-ledger-state` stores of the state besides its key and root (its tree tables). */
  stateSummary(state: StateHandle): StateSummary;
  /** The ledger parameters the state holds. */
  stateParameters(state: StateHandle): StateParameters;
  /**
   * Frees now the WebAssembly memory of a state the worker no longer holds (wasm-bindgen's `free`). The handle must
   * not be used afterwards. Nodes it shares with another state stay.
   */
  dispose(state: StateHandle): void;
  /** The 32-byte key of its root node, which is what {@link load} takes. */
  stateKey(state: StateHandle): Uint8Array;
  /** Nodes created, and root-count changes, since the last flush. */
  flush(): NodeBatch;
  persist(key: Uint8Array): void;
  release(key: Uint8Array): void;
  /** A node's by-reference keys, through embedded children. */
  childRefs(children: Uint8Array): Uint8Array[];
  /** Drops swept nodes from the package's caches. */
  evict(keys: Uint8Array[]): void;
  contractStateKey(state: StateHandle, address: Uint8Array): Uint8Array | null;
  contractZswapStateKey(state: StateHandle, address: Uint8Array): Uint8Array | null;
  /** The VM's own log decoding; ledger v8 returns null for every input. */
  decodeLogItem(value: Uint8Array): LogItem | null;
  /** Ledger v9 only: converts a v8 state. */
  convertFromV8?(v8StateKey: Uint8Array, store: NodeStore): StateHandle;
  /**
   * Ledger v9 only: the tagged serialization (`ContractState.serialize`) of the contract state under a key
   * {@link contractStateKey} gave, read from `store`.
   */
  loadContractState?(stateKey: Uint8Array, store: NodeStore): Uint8Array;
}

/** What an adapter is made for. */
export interface LedgerPackageOptions {
  /** The network id of the chain, for {@link LedgerPackage.emptyState}. */
  readonly networkId: string;
}
