import { createHash } from "node:crypto";

import { decodeSpendChunks, findSpendPrefix, type SpendChunk, spendPrefixOfElement } from "../../../src/private-sync/tables/index.js";
import * as ledger from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { blockTime, type DustCounts, type SpendRow, type StoredDust } from "./stored-spends.js";

/**
 * The Dust fixture world of the spend file: one wallet's Dust coins among other owners' spends, as the rows of
 * `core_dust_spends.spends` and the two Dust tree counts of `core-ledger-state`'s tree tables a chain would store, so that a
 * test wallet can follow its chains through the file the server writes. The wallet's key comes from a fixed test value
 * (32 bytes of 9, no real wallet's); its coins, nullifiers, successors and commitments are the vendored ledger
 * package's own functions (`dustFirstNonce`, `dustNullifier`, `successorDustUtxo`, `dustCommitment`). The roots of
 * the two trees are not computed: the states carry placeholder roots and the two counts the file is checked against.
 *
 * The era begins at block 5. Positions of the Dust commitment tree, from 0, in chain order (W the wallet's, O another
 * owner's):
 *
 * | Block | Events (position) |
 * |---|---|
 * | 5 | first coins: A (0, W), another (1, O), B (2, W), C (3, W) |
 * | 6 | spends: O with A's first coin's 4 bytes, a false match before A's own spend (4); O (5) |
 * | 7 | spends: A's first coin, becoming A1 (6); O (7) |
 * | 8 | spends: O with C's first coin's 4 bytes, a false match for a coin never spent (8); B's first coin, becoming B1 (9) |
 * | 9 | nothing |
 * | 10 | spend: A1, becoming A2 (10); first coin O (11); spend O (12) |
 * | 11 | spends: B1, becoming B2 (13); O with A2's 4 bytes, a false match after A's chain ends (14) |
 * | 12 | first coin O (15); spend O (16) |
 * | 13 | nothing |
 * | 14 | spend O (17) |
 *
 * So the file holds 12 entries (4 the wallet's), the chains end at A2 (two spends), B2 (two spends) and C (none), and
 * the wallet meets three false matches: two entries share A's first 4 bytes (one its own), one shares C's (none its
 * own), one shares A2's. Below the era the states hold an earlier era's counts.
 *
 * No Night is spent by default: every spend derives its new coin with the chain's generation record as created
 * (`dtime` unset). `nightsSpent` spends a chain's Night at a block, with its time: a spend of that chain at a later
 * block derives its new coin with the record's `dtime` set to that time, as the ledger does once the record is
 * rewritten; the coins it makes (and an entry sharing their 4 bytes) change with it.
 *
 * `twin` adds, right after A's own spend at block 7, another owner's spend sharing A's first coin's 4 bytes with the
 * same declared time and fee: the coin derived from it is A1 in every field but its position, so it fails at its own
 * position while the coins derived from it are the chain's own and pass. Every later position moves up by one.
 */

/** The era's first block. */
export const WORLD_FIRST = 5;
/** The last block. */
export const WORLD_HEAD = 14;

type Coin = ledger.QualifiedDustOutput;
type Generation = ledger.DustGenerationInfo;

/** A chain of the wallet: its first coin and generation record, and the coins its spends became, with their blocks. */
export interface WorldChain {
  readonly name: "A" | "B" | "C";
  readonly coin: Coin;
  /** The generation record as created, its Night unspent (`dtime` unset). */
  readonly generation: Generation;
  /** The coins each spend made, in order, with the block of the spend. */
  readonly spends: readonly { readonly height: number; readonly coin: Coin }[];
  /** When its Night was spent: the block and its time (seconds since 1970); absent while unspent. */
  readonly nightSpent?: NightSpent;
}

/** A Night spent: the block, and its time in seconds since 1970 (the record's new `dtime`). */
export interface NightSpent {
  readonly height: number;
  readonly time: number;
}

/** How the world is made (see the module comment). */
export interface DustWorldOptions {
  /** The chains whose Night is spent, and when; none by default. */
  readonly nightsSpent?: ReadonlyMap<WorldChain["name"], NightSpent>;
  /** Another owner's spend with A's first coin's 4 bytes and the declared time and fee of A's own spend of it; none by default. */
  readonly twin?: boolean;
}

/** The world (see the module comment). */
export interface DustWorld extends StoredDust {
  readonly secretKey: ledger.DustSecretKey;
  readonly parameters: ledger.DustParameters;
  readonly chains: readonly WorldChain[];
  /** The file's entries that share a wallet coin's 4 bytes and are another owner's: entry number, and which coin's. */
  readonly falseMatches: readonly { readonly entry: number; readonly of: string }[];
  /** The commitment stored at a position (32 bytes, little-endian); undefined past the tree. */
  commitmentAt(position: number): Uint8Array | undefined;
}

/** A field element as 32 bytes, little-endian. */
export function fieldBytes(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let rest = value;
  for (let i = 0; i < 32; i++, rest >>= 8n) out[i] = Number(rest & 0xffn);
  return out;
}

const drawn = (label: string): Uint8Array => Uint8Array.from(createHash("sha256").update(`dust world/${label}`).digest());

/** The world, made from the ledger package's functions (see the module comment). */
export function dustWorld(options: DustWorldOptions = {}): DustWorld {
  const secretKey = ledger.DustSecretKey.fromSeed(new Uint8Array(32).fill(9));
  const owner = secretKey.publicKey;
  const parameters = new ledger.DustParameters(5_000_000_000n, 8_267n, 10_800n);
  const firstCoin = (name: string, position: number): { coin: Coin; generation: Generation } => {
    const backingNight = Buffer.from(drawn(`night/${name}`)).toString("hex");
    return {
      coin: { initialValue: 0n, owner, nonce: ledger.dustFirstNonce(backingNight, owner), seq: 0, ctime: new Date(blockTime(WORLD_FIRST) * 1000), backingNight, mtIndex: BigInt(position) },
      generation: { value: 1_000_000_000n, owner, nonce: backingNight, dtime: undefined },
    };
  };
  const prefixOf = (coin: Coin): Uint8Array => spendPrefixOfElement(ledger.dustNullifier(coin, secretKey));
  const nightOf = (name: WorldChain["name"]): { nightSpent?: NightSpent } => {
    const spent = options.nightsSpent?.get(name);
    return spent === undefined ? {} : { nightSpent: spent };
  };
  /** Chain `name`'s generation record as a spend at `height` reads it: its `dtime` set once its Night was spent. */
  const recordAt = (name: WorldChain["name"], generation: Generation, height: number): Generation => {
    const spent = options.nightsSpent?.get(name);
    return spent !== undefined && spent.height < height ? { ...generation, dtime: new Date(spent.time * 1000) } : generation;
  };

  const rows = new Map<number, SpendRow[]>();
  const commitments = new Map<number, Uint8Array>();
  const coinsAt = new Map<number, number>();
  let position = 0;
  let coinCount = 0;
  const firstCoinAt = (height: number, commitment: Uint8Array): number => {
    commitments.set(position, commitment);
    coinsAt.set(height, (coinsAt.get(height) ?? 0) + 1);
    coinCount++;
    return position++;
  };
  /** A spend stored at `height`: the wallet's (its coin given) or another owner's (a prefix to share, or none). */
  const spendAt = (height: number, spend: { coin: Coin; generation: Generation } | { prefix?: Uint8Array; label: string; fee?: bigint }): Coin | undefined => {
    const list = rows.get(height) ?? [];
    rows.set(height, list);
    const declaredTime = blockTime(height) - 30;
    let row: SpendRow;
    let made: Coin | undefined;
    if ("coin" in spend) {
      const fee = 1_000n + BigInt(position);
      made = ledger.successorDustUtxo(spend.coin, new Date(declaredTime * 1000), fee, BigInt(position), spend.generation, secretKey, parameters);
      row = { height, txIndex: list.length, eventIndex: 0, nullifier: fieldBytes(ledger.dustNullifier(spend.coin, secretKey)), declaredTime, fee, commitment: fieldBytes(ledger.dustCommitment(made)), position };
    } else {
      const nullifier = drawn(`nullifier/${spend.label}`);
      nullifier[31] = 0;
      if (spend.prefix !== undefined) nullifier.set(spend.prefix);
      row = { height, txIndex: list.length, eventIndex: 0, nullifier, declaredTime, fee: spend.fee ?? 641_409_709_129_482n, commitment: drawn(`commitment/${spend.label}`), position };
    }
    list.push(row);
    commitments.set(position, row.commitment);
    position++;
    return made;
  };

  const A = firstCoin("A", firstCoinAt(5, new Uint8Array(0)));
  firstCoinAt(5, drawn("coin/other-5"));
  const B = firstCoin("B", firstCoinAt(5, new Uint8Array(0)));
  const C = firstCoin("C", firstCoinAt(5, new Uint8Array(0)));
  for (const c of [A, B, C]) commitments.set(Number(c.coin.mtIndex), fieldBytes(ledger.dustCommitment(c.coin)));

  const falseMatches: { entry: number; of: string }[] = [];
  let entry = 0;
  const other = (height: number, label: string, prefix?: Uint8Array, of?: string, fee?: bigint): void => {
    if (prefix !== undefined) falseMatches.push({ entry, of: of! });
    spendAt(height, prefix === undefined ? { label } : { label, prefix, ...(fee === undefined ? {} : { fee }) });
    entry++;
  };
  const own = (height: number, coin: Coin, generation: Generation): Coin => {
    entry++;
    return spendAt(height, { coin, generation })!;
  };

  other(6, "6/0", prefixOf(A.coin), "A");
  other(6, "6/1");
  const A1 = own(7, A.coin, recordAt("A", A.generation, 7));
  if (options.twin === true) other(7, "7/twin", prefixOf(A.coin), "A", rows.get(7)!.at(-1)!.fee);
  other(7, "7/1");
  other(8, "8/0", prefixOf(C.coin), "C");
  const B1 = own(8, B.coin, recordAt("B", B.generation, 8));
  const A2 = own(10, A1, recordAt("A", A.generation, 10));
  firstCoinAt(10, drawn("coin/other-10"));
  other(10, "10/1");
  const B2 = own(11, B1, recordAt("B", B.generation, 11));
  other(11, "11/1", prefixOf(A2), "A2");
  firstCoinAt(12, drawn("coin/other-12"));
  other(12, "12/0");
  other(14, "14/0");

  const counts = new Map<number, DustCounts>();
  for (let h = 0; h < WORLD_FIRST; h++) counts.set(h, { commitmentFirstFree: 500 + h, generationFirstFree: 200 + h });
  let free = 0;
  let generations = 0;
  for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
    generations += coinsAt.get(h) ?? 0;
    free += (coinsAt.get(h) ?? 0) + (rows.get(h)?.length ?? 0);
    counts.set(h, { commitmentFirstFree: free, generationFirstFree: generations });
  }
  if (free !== position || generations !== coinCount) throw new Error("the world's counts do not add up");

  return {
    first: WORLD_FIRST,
    head: WORLD_HEAD,
    rowsAt: (height) => rows.get(height) ?? [],
    countsAt: (height) => counts.get(height),
    secretKey,
    parameters,
    chains: [
      { name: "A", ...A, spends: [{ height: 7, coin: A1 }, { height: 10, coin: A2 }], ...nightOf("A") },
      { name: "B", ...B, spends: [{ height: 8, coin: B1 }, { height: 11, coin: B2 }], ...nightOf("B") },
      { name: "C", ...C, spends: [], ...nightOf("C") },
    ],
    falseMatches,
    commitmentAt: (p) => commitments.get(p),
  };
}

// ── a wallet's walk, as the client document describes it ──────────────────────────────────────────────────────────

/** One step of a chain: the file's entry a spend was found at, and the coin derived from it. */
export interface WalkStep {
  readonly entry: number;
  readonly coin: Coin;
}

/** A chain walked: the steps kept, and every candidate tried whose branch the check refused. */
export interface WalkedChain {
  readonly steps: readonly WalkStep[];
  /** Entries matching a coin's 4 bytes whose derived coin the check refused, in the order tried. */
  readonly dropped: readonly number[];
  /** Where each search began: the coin's 4 bytes and the first entry looked at. */
  readonly searches: readonly { readonly prefix: string; readonly from: number }[];
}

/** The file's chunks as one list of entries, for a walk. */
export class SpendFile {
  readonly chunks: readonly SpendChunk[];
  readonly entries: number;

  constructor(bytes: Uint8Array) {
    this.chunks = decodeSpendChunks(bytes, 0);
    this.entries = this.chunks.reduce((n, c) => n + c.count, 0);
  }

  #at(e: number): { chunk: SpendChunk; i: number } {
    const chunk = this.chunks.find((c) => c.first <= e && e < c.first + c.count);
    if (chunk === undefined) throw new RangeError(`the file has no entry ${e}`);
    return { chunk, i: e - chunk.first };
  }

  entry(e: number): { readonly declaredTime: number; readonly fee: bigint; readonly position: number } {
    const { chunk, i } = this.#at(e);
    return { declaredTime: chunk.declaredTimes[i]!, fee: chunk.fees[i]!, position: chunk.positions[i]! };
  }

  /** The first entry whose position is above `position` (positions rise), or `entries`. */
  firstAbove(position: number): number {
    let lo = 0;
    let hi = this.entries;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entry(mid).position <= position) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Every entry from `from` on whose 4 bytes are `prefix`: each a candidate. */
  matches(prefix: Uint8Array, from: number): number[] {
    return this.chunks.flatMap((c) => (c.first + c.count <= from ? [] : findSpendPrefix(c, prefix, Math.max(0, from - c.first)).map((i) => c.first + i)));
  }
}

/**
 * Follows a chain from its first coin through `file` as the client document describes it
 * (`docs/private-sync/dust/commitment-path.md`, "The check of a chain's last coin"). The walk needs no call: from the
 * first entry whose position is above a coin's, every entry matching the coin's nullifier's 4 bytes is a match; the
 * coin that spend would have made is derived from each, and walked on the same way from the entry after it, to the end
 * of the file. Every coin the walk reaches is checked in the sync's one call: `check` (is the coin's commitment the
 * one at its position?) stands for that call's outcome, asked of every coin reached. The chain goes from its first
 * coin to the coin derived from it that passed, and on from that one the same way; it ends at a coin from which no
 * coin passed. Nothing derived from a failed coin is followed, though the walk reached it and the call checked it;
 * two coins derived from one coin at different positions that both pass (two spends of one coin, which the ledger
 * refuses) keep the chain where it was.
 */
export function walkChain(world: Pick<DustWorld, "secretKey" | "parameters">, file: SpendFile, chain: Pick<WorldChain, "coin" | "generation">, check: (coin: Coin) => boolean): WalkedChain {
  interface Reached {
    readonly step: WalkStep;
    readonly passed: boolean;
    readonly next: readonly Reached[];
  }
  const searches: { prefix: string; from: number }[] = [];
  const dropped: number[] = [];
  // The walk, in the order of the entries tried: every match opens a branch, each coin reached checked.
  const reach = (coin: Coin, from: number): Reached[] => {
    const prefix = spendPrefixOfElement(ledger.dustNullifier(coin, world.secretKey));
    searches.push({ prefix: Buffer.from(prefix).toString("hex"), from });
    return file.matches(prefix, from).map((m) => {
      const e = file.entry(m);
      const next = ledger.successorDustUtxo(coin, new Date(e.declaredTime * 1000), e.fee, BigInt(e.position), chain.generation, world.secretKey, world.parameters);
      const passed = check(next);
      if (!passed) dropped.push(m);
      return { step: { entry: m, coin: next }, passed, next: reach(next, m + 1) };
    });
  };
  const derived = reach(chain.coin, file.firstAbove(Number(chain.coin.mtIndex)));
  // Where the chain ends: from its first coin, through the coins that passed.
  const steps: WalkStep[] = [];
  for (let next: readonly Reached[] = derived; ; ) {
    const passing = next.filter((r) => r.passed);
    if (passing.length === 0 || new Set(passing.map((r) => Number(r.step.coin.mtIndex))).size > 1) break;
    steps.push(passing[0]!.step);
    next = passing[0]!.next;
  }
  return { steps, dropped, searches };
}

/** The world's check: the commitment at the coin's position is the coin's. */
export function worldCheck(world: Pick<DustWorld, "commitmentAt">): (coin: Coin) => boolean {
  return (coin) => {
    const stored = world.commitmentAt(Number(coin.mtIndex));
    return stored !== undefined && Buffer.from(stored).equals(fieldBytes(ledger.dustCommitment(coin)));
  };
}
