import { createHash } from "node:crypto";

import { ledgerTreeHash } from "../../../src/ledger/merkle-hash.js";
import { type MerklePath, TREE_DEPTH, type TreeHash } from "../../../src/private-sync/merkle/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import { ledgerStateSchema, STATE_ROW_SQL, TreeRows } from "../../backbone/ledger-state-rows.js";

/**
 * A shielded chain made with the ledger's own Zswap chain state (the vendored `v9` package), for the paths acceptance
 * tests: real coins of two wallets in blocks of given sizes, the chain state after each block (with its past roots, kept
 * `retentionSeconds`), the ledger's root at each height, and what `core-ledger-state` stores of it (the `zswap-output`
 * rows and the `states` rows) for a database built with its own migrations. A spend built from a path alone is offered
 * to the chain state, which takes it only when its root is one of the chain's past roots (proofs are not checked, as in
 * the Merkle library's `ledger-path.test.ts`).
 */

export const ledger = RAW.v9;
export const ledgerHash: TreeHash = ledgerTreeHash(ledger as never);

type ChainState = InstanceType<typeof ledger.ZswapChainState>;
type LocalState = InstanceType<typeof ledger.ZswapLocalState>;
type Keys = ReturnType<typeof ledger.ZswapSecretKeys.fromSeed>;
type CoinInfo = ReturnType<typeof ledger.createShieldedCoinInfo>;

/** Block h's time: 6 seconds a block. */
export const T0_MS = 1_750_000_000_000;
export const blockTime = (height: number): Date => new Date(T0_MS + 6_000 * height);

const le = (bytes: Uint8Array): bigint => bytes.reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n);
const leBytes = (value: bigint): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => Number((value >> BigInt(8 * i)) & 0xffn));

/** A SCALE compact integer (`ScaleBigInt`): the form `core-ledger-state`'s tree tables store a root in. */
export function scaleCompact(value: bigint): Uint8Array {
  if (value < 1n << 6n) return Uint8Array.of(Number(value << 2n));
  if (value < 1n << 14n) {
    const x = Number((value << 2n) | 1n);
    return Uint8Array.of(x & 0xff, x >> 8);
  }
  if (value < 1n << 30n) {
    const x = (value << 2n) | 2n;
    return Uint8Array.from([0, 8, 16, 24].map((s) => Number((x >> BigInt(s)) & 0xffn)));
  }
  const bytes: number[] = [];
  for (let v = value; v > 0n; v >>= 8n) bytes.push(Number(v & 0xffn));
  return Uint8Array.from([((bytes.length - 4) << 2) | 3, ...bytes]);
}

/** A coin of the chain: its info, its owner (0 or 1) and its commitment. */
export interface ChainCoin {
  readonly info: CoinInfo;
  readonly owner: number;
  readonly commitment: Uint8Array;
}

export class LedgerChain {
  readonly keys: readonly [Keys, Keys];
  readonly token: string;
  readonly retentionSeconds: bigint;
  /** By tree position. */
  readonly coins: ChainCoin[] = [];
  /** Outputs of each block, the tree's size and the ledger's root after it, and the chain state after it. */
  readonly counts: number[] = [];
  readonly sizes: number[] = [];
  readonly roots: Uint8Array[] = [];
  readonly states: ChainState[] = [];
  #state: ChainState = new ledger.ZswapChainState();

  constructor(stream: string, retentionSeconds = 3_600n) {
    const seed = (who: string): Uint8Array => Uint8Array.from(createHash("sha256").update(`${stream}/${who}`).digest());
    this.keys = [ledger.ZswapSecretKeys.fromSeed(seed("wallet A")), ledger.ZswapSecretKeys.fromSeed(seed("wallet B"))];
    this.token = ledger.shieldedToken().raw;
    this.retentionSeconds = retentionSeconds;
  }

  /** The latest height. */
  get head(): number {
    return this.counts.length - 1;
  }

  /** The chain state after the latest block. */
  get state(): ChainState {
    return this.#state;
  }

  /** Adds blocks with these outputs each, the owners alternating by position; returns the last height. */
  add(...counts: number[]): number {
    for (const count of counts) {
      const height = this.counts.length;
      const first = this.coins.length;
      if (count > 0) {
        const made = Array.from({ length: count }, (_, i) => {
          const owner = (first + i) % 2;
          const info = ledger.createShieldedCoinInfo(this.token, 1_000n + BigInt(first + i));
          return { info, owner };
        });
        const offer = made
          .map(({ info, owner }) =>
            ledger.ZswapOffer.fromOutput(ledger.ZswapOutput.new(info, 0, this.keys[owner]!.coinPublicKey, this.keys[owner]!.encryptionPublicKey), this.token, info.value),
          )
          .reduce((a, b) => a.merge(b));
        const [applied, indices] = this.#state.tryApply(offer);
        const byCommitment = new Map(made.map((m) => [ledger.coinCommitment(m.info, this.keys[m.owner]!.coinPublicKey), m]));
        for (const [commitment, index] of indices) {
          const m = byCommitment.get(commitment)!;
          this.coins[Number(index)] = { ...m, commitment: Uint8Array.from(Buffer.from(commitment, "hex")) };
        }
        this.#state = applied;
      }
      this.#state = this.#state.postBlockUpdate(blockTime(height), this.retentionSeconds);
      this.counts.push(count);
      this.sizes.push(this.coins.length);
      this.roots.push(this.#rootOf(this.#state, this.coins.length));
      this.states.push(this.#state);
    }
    return this.head;
  }

  /** The ledger's root of a chain state of `size` positions, through a wallet's local state (zero for an empty tree). */
  #rootOf(state: ChainState, size: number): Uint8Array {
    if (size === 0) return new Uint8Array(32);
    const local = new ledger.ZswapLocalState().applyCollapsedUpdate(new ledger.MerkleTreeCollapsedUpdate(state, 0n, BigInt(size - 1)));
    return leBytes(local.merkleTreeRoot ?? 0n);
  }

  /** The chain state after the latest block, moved to `seconds` after the latest block's time with `retention`. */
  later(seconds: number, retentionSeconds: bigint): ChainState {
    return this.#state.postBlockUpdate(new Date(blockTime(this.head).getTime() + seconds * 1000), retentionSeconds);
  }

  /** The first position of block `height`. */
  firstOf(height: number): number {
    return height === 0 ? 0 : this.sizes[height - 1]!;
  }

  /** A position owned by wallet `owner` in [first, end). */
  ownedIn(owner: number, first: number, end: number): number {
    for (let p = first; p < end; p++) if (this.coins[p]!.owner === owner) return p;
    throw new Error(`wallet ${owner} owns no coin in [${first}, ${end})`);
  }

  /** The one-use local state the owner of the coin at `path.position` builds from `path` alone ({@link localStateOf}). */
  localState(path: MerklePath, siblings: readonly Uint8Array[] = path.siblings): LocalState {
    const coin = this.coins[path.position]!;
    return localStateOf(this.keys[coin.owner]!, coin.info, path, siblings);
  }

  /** The ledger's root of `local`, as 32 little-endian bytes. */
  rootOfLocal(local: LocalState): Uint8Array {
    return leBytes(local.merkleTreeRoot ?? 0n);
  }

  /** Spends the coin at `path.position` built from `path` alone, its value sent back to its owner, on `state`. */
  spend(path: MerklePath, state: ChainState = this.#state, siblings?: readonly Uint8Array[]): void {
    const coin = this.coins[path.position]!;
    spendFromPath(this.keys[coin.owner]!, coin.info, path, state, siblings);
  }

  /** The statements that create `core-ledger-state`'s tables (its migrations) and write this chain's rows into them. */
  storedRows(): { readonly schema: string; readonly inserts: readonly (readonly [string, unknown[]])[] } {
    const schema = ledgerStateSchema();
    const inserts: [string, unknown[]][] = [];
    const output =
      "INSERT INTO core_ledger_state.zswap_outputs (height, tx_index, event_index, logical_segment, physical_segment, commitment, " +
      "tree_index, evidence) VALUES ($1, $2, $3, 0, 0, $4, $5, 'none')";
    const trees = new TreeRows();
    const zero = Uint8Array.of(0);
    for (let h = 0; h <= this.head; h++) {
      for (let p = this.firstOf(h); p < this.sizes[h]!; p++) {
        // One transaction a block, its outputs in tree order.
        inserts.push([output, [h, 0, p - this.firstOf(h), this.coins[p]!.commitment, p]]);
      }
      const key = Uint8Array.from(createHash("sha256").update(`state ${h}`).digest());
      inserts.push([STATE_ROW_SQL, [h, key, key]]);
      inserts.push(
        ...trees.at(h, {
          zswap: { firstFree: this.sizes[h]!, root: scaleCompact(le(this.roots[h]!)) },
          "dust-commitment": { firstFree: 0, root: zero },
          "dust-generation": { firstFree: 0, root: zero },
        }),
      );
    }
    return { schema, inserts };
  }
}

/**
 * The one-use local state a wallet holding `keys` builds from `path` alone for its coin `info`: one collapsed update over
 * the positions left of its coin whose hashes are the path's left siblings, its coin at its position, then a
 * single-hash update per non-empty right sibling. Its root is the root the path leads to, computed by the ledger.
 */
export function localStateOf(keys: Keys, info: CoinInfo, path: MerklePath, siblings: readonly Uint8Array[] = path.siblings): LocalState {
  const p = BigInt(path.position);
  let local = new ledger.ZswapLocalState();
  const left: bigint[] = [];
  for (let l = TREE_DEPTH - 1; l >= 0; l--) if (!path.goesLeft[l]) left.push(le(siblings[l]!));
  if (p > 0n) local = local.applyCollapsedUpdate(collapsedUpdate(0n, p - 1n, left));
  local = local.insertCoin(keys, info);
  for (let l = 0; l < TREE_DEPTH; l++) {
    const sibling = le(siblings[l]!);
    if (path.goesLeft[l] && sibling !== 0n) {
      const start = ((p >> BigInt(l)) ^ 1n) << BigInt(l);
      local = local.applyCollapsedUpdate(collapsedUpdate(start, start + (1n << BigInt(l)) - 1n, [sibling]));
    }
  }
  return local;
}

/**
 * Spends the coin `info` of the wallet holding `keys`, at `path.position`, built from `path` alone, its value sent back
 * to its owner, on `state`: throws when the chain state refuses it.
 */
export function spendFromPath(keys: Keys, info: CoinInfo, path: MerklePath, state: ChainState, siblings?: readonly Uint8Array[]): void {
  const [, input] = localStateOf(keys, info, path, siblings).spend(keys, { ...info, mt_index: BigInt(path.position) }, 0);
  const token = ledger.shieldedToken().raw;
  const back = ledger.createShieldedCoinInfo(token, info.value);
  const offer = ledger.ZswapOffer.fromInput(input).merge(
    ledger.ZswapOffer.fromOutput(ledger.ZswapOutput.new(back, 0, keys.coinPublicKey, keys.encryptionPublicKey), token, back.value),
  );
  state.tryApply(offer);
}

// The ledger's serialized collapsed update: its tag, then the start, the inclusive end, the number of hashes and each
// hash as SCALE compact integers (`ScaleBigInt`; transient-crypto `MerkleTreeCollapsedUpdate`).
const PREFIX = new TextEncoder().encode("midnight:merkle-tree-collapsed-update[v1]:");

function collapsedUpdate(start: bigint, end: bigint, hashes: readonly bigint[]): InstanceType<typeof ledger.MerkleTreeCollapsedUpdate> {
  const parts = [scaleCompact(start), scaleCompact(end), scaleCompact(BigInt(hashes.length)), ...hashes.map(scaleCompact)];
  return ledger.MerkleTreeCollapsedUpdate.deserialize(Uint8Array.from([...PREFIX, ...parts.flatMap((p) => [...p])]));
}
