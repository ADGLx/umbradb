import { createHash } from "node:crypto";

import { DUST_GENERATIONS_MIGRATIONS } from "../../../src/backbone/core-dust-generations/sql.js";
import { DUST_SPENDS_MIGRATIONS } from "../../../src/backbone/core-dust-spends/sql.js";
import { generationValue, ledgerTreeHash } from "../../../src/ledger/merkle-hash.js";
import { type MerklePath, NODE_BYTES, TREE_DEPTH, type TreeHash } from "../../../src/private-sync/merkle/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import type { StoredChain } from "../../private-sync/tables/module/paths/databases.js";
import { ledgerStateSchema, STATE_ROW_SQL, TreeRows } from "../../backbone/ledger-state-rows.js";

/**
 * A Dust chain made with the vendored `v9` ledger package, for the tests of `mod-dust-paths`: one wallet's Dust coins
 * among two other owners', in blocks of given events, from a ledger era's first block. Every coin is the ledger's own:
 * a first coin from `dustFirstNonce`, a spend's new coin from `successorDustUtxo`, each commitment `dustCommitment`. The
 * roots stored for each height are the ledger's: a `DustLocalState` fed every commitment (`insertCommitment`) and
 * every generation record (`insertGenerationInfo`), so the tree a module builds with the ledger's hash is checked
 * against roots it did not compute.
 *
 * The keys come from fixed test values (32 bytes of 41, 42 and 43: no real wallet's). Heights below the era's first
 * block hold an earlier era's states (sizes from 500, other roots) and two stray rows at positions 0 and 1, so a reader
 * that reads below the era meets another era's sizes and a position held twice.
 *
 * What a database holds of it is the rows of `core_dust_generations.first_coins`, `core_dust_spends.spends` and
 * `core-ledger-state`'s tree tables, in tables made by the three core modules' own migrations ({@link DustChain.storedRows}).
 * Its wallet's half (a local state from a path alone, a fee paid with it, the transaction's form) is at the end.
 */

export const ledger = RAW.v9;
export const ledgerHash: TreeHash = ledgerTreeHash(ledger as never);

export type Coin = ReturnType<typeof ledger.successorDustUtxo>;
type SecretKey = ReturnType<typeof ledger.DustSecretKey.fromSeed>;
type Generation = Parameters<typeof ledger.successorDustUtxo>[4];
type LocalState = InstanceType<typeof ledger.DustLocalState>;
type Transaction = ReturnType<typeof ledger.Transaction.fromParts>;

/** The Dust parameters of the chain: the ledger's initial ones. */
export const PARAMETERS = new ledger.DustParameters(5_000_000_000n, 8_267n, 10_800n);

/** Block h's time, in seconds: 6 seconds a block from 2026-01-01. */
export const blockSeconds = (height: number): number => Date.UTC(2026, 0, 1) / 1000 + 6 * height;

/** The owner whose coins the tests' wallet holds. */
export const WALLET = 0;

/** A Night's value in stars, for every generation record: its Dust covers any fee in seconds. */
const NIGHT_VALUE = 1_000_000_000_000_000n;

/** One event of a block, in the block's order (each a transaction of its own). */
export type DustEvent =
  /** A first coin of `owner`; a wallet's is named, and starts the chain of that name. */
  | { readonly kind: "first-coin"; readonly owner: number; readonly chain?: string }
  /** A spend of the named chain's last coin: its new coin is the chain's next. */
  | { readonly kind: "spend"; readonly chain: string }
  /**
   * A spend by another owner of its oldest coin not spent, whose stored nullifier is given the first 4 bytes of the named
   * wallet chain's current coin's nullifier: a match of that coin's in the spend file that is not the wallet's.
   */
  | { readonly kind: "other-spend"; readonly sharing?: string };

/** A coin at its tree position. */
export interface StoredCoin {
  readonly coin: Coin;
  readonly owner: number;
  /** The block that made it, and its transaction's index there. */
  readonly height: number;
  readonly tx: number;
  /** Its commitment, 32 bytes little-endian. */
  readonly commitment: Uint8Array;
  /** The index of its Night's generation record. */
  readonly generation: number;
}

/** A row of `core_dust_spends.spends`. */
export interface SpendRow {
  readonly height: number;
  readonly txIndex: number;
  readonly nullifier: Uint8Array;
  readonly declaredTime: number;
  readonly fee: bigint;
  readonly commitment: Uint8Array;
  readonly position: number;
}

/** A field element as 32 bytes, little-endian. */
export function fieldBytes(value: bigint): Uint8Array {
  const out = new Uint8Array(NODE_BYTES);
  let rest = value;
  for (let i = 0; i < NODE_BYTES; i++, rest >>= 8n) out[i] = Number(rest & 0xffn);
  return out;
}

const le = (bytes: Uint8Array): bigint => bytes.reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n);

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

const nightBytes = (backingNight: string): Uint8Array => Uint8Array.from(Buffer.from(backingNight, "hex"));

export class DustChain implements StoredChain {
  readonly stream: string;
  /** The era's first block. */
  readonly first: number;
  readonly keys: readonly SecretKey[];
  /** By tree position. */
  readonly coins: StoredCoin[] = [];
  /** By generation index. */
  readonly records: Generation[] = [];
  /** Each chain's coins' positions, in order: the wallet's by their names, the others' `o<first position>`. */
  readonly chains = new Map<string, number[]>();
  /** Per height from 0: the commitment tree's size and the ledger's root (32 bytes little-endian); the same of the generation tree. */
  readonly sizes: number[] = [];
  readonly roots: Uint8Array[] = [];
  readonly generationSizes: number[] = [];
  readonly generationRoots: Uint8Array[] = [];
  readonly spendRows: SpendRow[] = [];
  /** The spends of another owner whose stored nullifier takes a wallet coin's 4 bytes: where, and whose. */
  readonly falseMatches: { readonly height: number; readonly position: number; readonly of: string }[] = [];
  #commitments: LocalState = new ledger.DustLocalState(PARAMETERS);
  #generations: LocalState = new ledger.DustLocalState(PARAMETERS);
  /** Others' chains whose last coin is not spent, oldest first. */
  readonly #others: string[] = [];

  constructor(stream: string, first = 3) {
    this.stream = stream;
    this.first = first;
    this.keys = [41, 42, 43].map((fill) => ledger.DustSecretKey.fromSeed(new Uint8Array(32).fill(fill)));
    for (let h = 0; h < first; h++) {
      this.sizes.push(500 + h);
      this.roots.push(this.#drawnField(`earlier root ${h}`));
      this.generationSizes.push(200 + h);
      this.generationRoots.push(this.#drawnField(`earlier generation root ${h}`));
    }
  }

  #drawn(label: string): Uint8Array {
    return Uint8Array.from(createHash("sha256").update(`${this.stream}/${label}`).digest());
  }

  #drawnField(label: string): Uint8Array {
    const bytes = this.#drawn(label);
    bytes[31] = 0;
    return bytes;
  }

  /** The latest height. */
  get head(): number {
    return this.sizes.length - 1;
  }

  /** The first position of block `height`. */
  firstOf(height: number): number {
    return height === this.first ? 0 : this.sizes[height - 1]!;
  }

  /** The key of `owner`. */
  keyOf(owner: number): SecretKey {
    return this.keys[owner]!;
  }

  /** A coin's nullifier, 32 bytes little-endian. */
  nullifierOf(stored: StoredCoin): Uint8Array {
    return fieldBytes(ledger.dustNullifier(stored.coin, this.keyOf(stored.owner)));
  }

  /** The last coin of chain `name` made at or before `height`. */
  lastCoin(name: string, height: number): StoredCoin {
    const positions = this.chains.get(name);
    if (positions === undefined) throw new Error(`the chain has no chain ${name}`);
    const made = positions.filter((p) => this.coins[p]!.height <= height);
    if (made.length === 0) throw new Error(`chain ${name} has no coin at height ${height}`);
    return this.coins[made.at(-1)!]!;
  }

  /** Adds a block of these events (none: an empty block); returns its height. */
  block(...events: readonly DustEvent[]): number {
    const height = this.sizes.length;
    if (height < this.first) throw new Error("the earlier era's heights come first");
    for (const [tx, event] of events.entries()) {
      if (event.kind === "first-coin") this.#firstCoin(height, tx, event.owner, event.chain);
      else if (event.kind === "spend") this.#spend(height, tx, event.chain, this.lastCoin(event.chain, height - 1));
      else this.#otherSpend(height, tx, event.sharing);
    }
    this.sizes.push(this.coins.length);
    this.roots.push(fieldBytes(this.#commitments.commitmentTreeRoot() ?? 0n));
    this.generationSizes.push(this.records.length);
    this.generationRoots.push(fieldBytes(this.#generations.generatingTreeRoot() ?? 0n));
    return height;
  }

  /** Adds blocks of `count` first coins of the other owners each, alternating; returns the last height. */
  fill(...counts: readonly number[]): number {
    for (const count of counts) this.block(...Array.from({ length: count }, (_, i): DustEvent => ({ kind: "first-coin", owner: 1 + ((this.coins.length + i) % 2) })));
    return this.head;
  }

  #add(stored: StoredCoin, chain: string): void {
    const position = this.coins.length;
    this.#commitments = this.#commitments.insertCommitment(BigInt(position), stored.coin, false);
    this.coins.push(stored);
    const positions = this.chains.get(chain) ?? [];
    positions.push(position);
    this.chains.set(chain, positions);
  }

  #firstCoin(height: number, tx: number, owner: number, name: string | undefined): void {
    const key = this.keyOf(owner);
    const index = this.records.length;
    const backingNight = Buffer.from(this.#drawn(`night/${index}`)).toString("hex");
    const position = this.coins.length;
    const coin: Coin = {
      initialValue: 0n,
      owner: key.publicKey,
      nonce: ledger.dustFirstNonce(backingNight, key.publicKey),
      seq: 0,
      ctime: new Date(blockSeconds(height) * 1000),
      backingNight,
      mtIndex: BigInt(position),
    };
    const generation: Generation = { value: NIGHT_VALUE, owner: key.publicKey, nonce: backingNight, dtime: undefined };
    this.records.push(generation);
    this.#generations = this.#generations.insertGenerationInfo(BigInt(index), generation);
    const chain = owner === WALLET ? name : `o${position}`;
    if (chain === undefined) throw new Error("a wallet's first coin names its chain");
    this.#add({ coin, owner, height, tx, commitment: fieldBytes(ledger.dustCommitment(coin)), generation: index }, chain);
    if (owner !== WALLET) this.#others.push(chain);
  }

  #spend(height: number, tx: number, chain: string, from: StoredCoin, sharing?: Uint8Array): void {
    const position = this.coins.length;
    const declaredTime = blockSeconds(height) - 3;
    const fee = 1_000n + BigInt(position);
    const key = this.keyOf(from.owner);
    const coin = ledger.successorDustUtxo(from.coin, new Date(declaredTime * 1000), fee, BigInt(position), this.records[from.generation]!, key, PARAMETERS);
    const nullifier = this.nullifierOf(from);
    if (sharing !== undefined) nullifier.set(sharing);
    const commitment = fieldBytes(ledger.dustCommitment(coin));
    this.spendRows.push({ height, txIndex: tx, nullifier, declaredTime, fee, commitment, position });
    this.#add({ coin, owner: from.owner, height, tx, commitment, generation: from.generation }, chain);
  }

  #otherSpend(height: number, tx: number, sharing: string | undefined): void {
    const index = this.#others.findIndex((name) => this.lastCoin(name, height).height < height);
    if (index < 0) throw new Error(`no other owner's coin made before block ${height} is left to spend`);
    const [name] = this.#others.splice(index, 1);
    const prefix = sharing === undefined ? undefined : this.nullifierOf(this.lastCoin(sharing, height)).subarray(0, 4);
    if (sharing !== undefined) this.falseMatches.push({ height, position: this.coins.length, of: sharing });
    this.#spend(height, tx, name!, this.lastCoin(name!, height - 1), prefix);
    this.#others.push(name!);
  }

  /** The statements that make the three core modules' tables (their migrations) and write this chain's rows. */
  storedRows(): { readonly schema: string; readonly inserts: readonly (readonly [string, unknown[]])[] } {
    const schema = [
      ledgerStateSchema(),
      "CREATE SCHEMA core_dust_spends;",
      "CREATE SCHEMA core_dust_generations;",
      ...DUST_SPENDS_MIGRATIONS.map((m) => m.sql),
      ...DUST_GENERATIONS_MIGRATIONS.map((m) => m.sql),
    ].join("\n");
    const firstCoin =
      "INSERT INTO core_dust_generations.first_coins (height, tx_index, event_index, logical_segment, physical_segment, initial_value, owner, " +
      "nonce, initial_nonce, creation_time, commitment_index, commitment, generation_index, night_value, generation_leaf) " +
      "VALUES ($1, $2, 0, 0, 0, 0, $3, $4, $5, $6, $7, $8, $9, $10, $11)";
    const spend =
      "INSERT INTO core_dust_spends.spends (height, tx_index, event_index, logical_segment, physical_segment, nullifier, declared_time, fee, " +
      "commitment, commitment_index) VALUES ($1, $2, 0, 0, 0, $3, $4, $5, $6, $7)";
    const trees = new TreeRows();
    const inserts: [string, unknown[]][] = [];
    // Two stray rows of the earlier era, at positions 0 and 1: read, they would hold a position twice.
    const stray = this.first - 1;
    if (stray >= 0) {
      inserts.push([firstCoin, [stray, 0, this.#drawnField("stray owner"), this.#drawnField("stray nonce"), this.#drawn("stray night"), blockSeconds(stray), 0, this.#drawnField("stray 0"), 0, "1", this.#drawn("stray leaf")]]);
      inserts.push([spend, [stray, 1, this.#drawnField("stray nullifier"), blockSeconds(stray), "1", this.#drawnField("stray 1"), 1]]);
    }
    const spendsAt = new Map<number, SpendRow[]>();
    for (const row of this.spendRows) spendsAt.set(row.height, [...(spendsAt.get(row.height) ?? []), row]);
    const spendAt = new Set(this.spendRows.map((r) => r.position));
    for (let h = 0; h <= this.head; h++) {
      if (h >= this.first) {
        for (let p = this.firstOf(h); p < this.sizes[h]!; p++) {
          const stored = this.coins[p]!;
          if (spendAt.has(p)) continue;
          const record = this.records[stored.generation]!;
          const leaf = generationValue(ledger as never, { value: record.value, owner: record.owner, nonce: nightBytes(record.nonce), dtime: undefined });
          inserts.push([
            firstCoin,
            [h, stored.tx, fieldBytes(stored.coin.owner), fieldBytes(stored.coin.nonce), nightBytes(stored.coin.backingNight), blockSeconds(h), p, stored.commitment, stored.generation, record.value.toString(), leaf],
          ]);
        }
        for (const row of spendsAt.get(h) ?? []) {
          inserts.push([spend, [h, row.txIndex, row.nullifier, row.declaredTime, row.fee.toString(), row.commitment, row.position]]);
        }
      }
      const key = Uint8Array.from(createHash("sha256").update(`state ${h}`).digest());
      inserts.push([STATE_ROW_SQL, [h, key, key]]);
      inserts.push(
        ...trees.at(h, {
          zswap: { firstFree: 0, root: Uint8Array.of(0) },
          "dust-commitment": { firstFree: this.sizes[h]!, root: scaleCompact(le(this.roots[h]!)) },
          "dust-generation": { firstFree: this.generationSizes[h]!, root: scaleCompact(le(this.generationRoots[h]!)) },
        }),
      );
    }
    return { schema, inserts };
  }

  // ── the wallet's half: a local state from a path alone, a fee paid with it ───────────────────────────────────────

  /**
   * The one-use local state a wallet builds to spend `stored` at height `height`: every generation record of that height
   * (its own with their Night's nonce, so the ledger finds its coin's), then the commitment tree from `path` alone: one
   * collapsed update over the positions left of its coin whose hashes are the path's left siblings, its coin at its
   * position, a single-hash update per non-empty right sibling. Its roots are those the path and the records lead to,
   * computed by the ledger; `siblings` replaces the path's (a control).
   */
  localState(stored: StoredCoin, path: MerklePath, height: number, siblings: readonly Uint8Array[] = path.siblings): LocalState {
    const key = this.keyOf(stored.owner);
    let local = new ledger.DustLocalState(PARAMETERS);
    for (let i = 0; i < this.generationSizes[height]!; i++) {
      const record = this.records[i]!;
      local = local.insertGenerationInfo(BigInt(i), record, record.owner === key.publicKey ? record.nonce : undefined);
    }
    const p = BigInt(path.position);
    const left: bigint[] = [];
    for (let l = TREE_DEPTH - 1; l >= 0; l--) if (!path.goesLeft[l]) left.push(le(siblings[l]!));
    if (p > 0n) local = local.applyCommitmentCollapsedUpdate(collapsedUpdate(0n, p - 1n, left));
    local = local.insertCommitment(p, stored.coin, true);
    for (let l = 0; l < TREE_DEPTH; l++) {
      const sibling = le(siblings[l]!);
      if (path.goesLeft[l] && sibling !== 0n) {
        const start = ((p >> BigInt(l)) ^ 1n) << BigInt(l);
        local = local.applyCommitmentCollapsedUpdate(collapsedUpdate(start, start + (1n << BigInt(l)) - 1n, [sibling]));
      }
    }
    return local.addUtxo(ledger.dustNullifier(stored.coin, key), stored.coin);
  }

  /**
   * An empty transaction's fee paid by `stored` from `local`, as the wallet SDK balances Dust: the spend in a balancing
   * intent's `DustActions` dated `ctime`, its `vFee` raised until it covers the merged transaction's fee.
   */
  payFee(local: LocalState, stored: StoredCoin, ctime: Date): { readonly transaction: Transaction; readonly fee: bigint; readonly vFee: bigint } {
    const parameters = ledger.LedgerParameters.initialParameters();
    const base = ledger.Transaction.fromParts("undeployed");
    let vFee = 0n;
    for (let round = 0; round < 6; round++) {
      const [, spend] = local.spend(this.keyOf(stored.owner), stored.coin, vFee, ctime);
      const intent = ledger.Intent.new(new Date(ctime.getTime() + 600_000));
      intent.dustActions = new ledger.DustActions("signature", "pre-proof", ctime, [spend], []);
      const balancing = ledger.Transaction.fromParts("undeployed").addIntent({ tag: "specific", value: 1 } as never, intent as never);
      const fee = base.eraseProofs().merge(balancing.eraseProofs()).feesWithMargin(parameters, 5);
      if (vFee >= fee) return { transaction: base.merge(balancing as never) as Transaction, fee, vFee };
      vFee = fee;
    }
    throw new Error("the Dust fee did not settle in six rounds");
  }

  /**
   * The form of `transaction`, as the wallet SDK checks it: `wellFormed` against a blank state holding the parameters in
   * force, with balancing, signatures and limits enforced. Its proofs are not made (`pre-proof`) and the blank state holds
   * no root history, so nothing here compares the Dust spend's roots with the chain's: a transaction built from a wrong
   * path passes it too.
   */
  wellFormed(transaction: Transaction, at: Date): void {
    const state = ledger.LedgerState.blank("undeployed");
    state.parameters = ledger.LedgerParameters.initialParameters();
    const strictness = new ledger.WellFormedStrictness();
    strictness.enforceBalancing = true;
    strictness.verifySignatures = true;
    strictness.enforceLimits = true;
    transaction.wellFormed(state, strictness, at);
  }
}

/** A root the ledger gives (a field element), as 32 bytes little-endian. */
export const rootBytes = (root: bigint | undefined): Uint8Array => fieldBytes(root ?? 0n);

// The ledger's serialized collapsed update: its tag, then the start, the inclusive end, the number of hashes and each
// hash as SCALE compact integers (`ScaleBigInt`; transient-crypto `MerkleTreeCollapsedUpdate`).
const PREFIX = new TextEncoder().encode("midnight:merkle-tree-collapsed-update[v1]:");

function collapsedUpdate(start: bigint, end: bigint, hashes: readonly bigint[]): ReturnType<typeof ledger.DustStateMerkleTreeCollapsedUpdate.deserialize> {
  const parts = [scaleCompact(start), scaleCompact(end), scaleCompact(BigInt(hashes.length)), ...hashes.map(scaleCompact)];
  return ledger.DustStateMerkleTreeCollapsedUpdate.deserialize(Uint8Array.from([...PREFIX, ...parts.flatMap((p) => [...p])]));
}

/**
 * The chain of the tests, from the era's first block 3 (positions as the events add them; W the wallet's, O others'):
 *
 * | Block | Commitments |
 * |---|---|
 * | 3 | 100 first coins: A (10, W), B (50, W), C (90, W) among others' |
 * | 4 | 20 others' spends, 80 others' first coins (100 to 199) |
 * | 5 | nothing |
 * | 6 | another's spend whose nullifier shares A's 4 bytes (200), 60 first coins: group 0 closes |
 * | 7 | A spent, A1 (261); 10 others' spends |
 * | 8 | 150 first coins (272 to 421) |
 * | 9 | another's spend sharing C's 4 bytes, C never spent (422), 100 first coins: group 1 closes |
 * | 10 | A1 spent, A2 (523); B spent, B1 (524); 40 first coins |
 * | 11 | 5 others' spends, 200 first coins: group 2 closes (size 770) |
 * | 12 | nothing |
 * | 13 | a first coin, D (771, W), a first coin, another's spend sharing A2's 4 bytes (773); B1 spent, B2 (774) |
 *
 * At the head the wallet's chains end at A2 (group 2, full), B2 (group 3, still filling), C (group 0) and D (group 3,
 * made in the head's own block); at height 10 A2 and B1 are in the group still filling.
 */
export function testChain(stream = "dust paths"): DustChain {
  const chain = new DustChain(stream, 3);
  const others = (n: number): DustEvent[] => Array.from({ length: n }, (_, i) => ({ kind: "first-coin", owner: 1 + (i % 2) }));
  const spends = (n: number): DustEvent[] => Array.from({ length: n }, () => ({ kind: "other-spend" }));
  const wallet = (name: string): DustEvent => ({ kind: "first-coin", owner: WALLET, chain: name });
  chain.block(...others(10), wallet("A"), ...others(39), wallet("B"), ...others(39), wallet("C"), ...others(9));
  chain.block(...spends(20), ...others(80));
  chain.block();
  chain.block({ kind: "other-spend", sharing: "A" }, ...others(60));
  chain.block({ kind: "spend", chain: "A" }, ...spends(10));
  chain.block(...others(150));
  chain.block({ kind: "other-spend", sharing: "C" }, ...others(100));
  chain.block({ kind: "spend", chain: "A" }, { kind: "spend", chain: "B" }, ...others(40));
  chain.block(...spends(5), ...others(200));
  chain.block();
  chain.block(...others(1), wallet("D"), ...others(1), { kind: "other-spend", sharing: "A" }, { kind: "spend", chain: "B" });
  return chain;
}
