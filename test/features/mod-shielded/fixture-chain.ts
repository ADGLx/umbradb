import { CHAIN_START_MS } from "../../backbone/fetch-fixtures.js";
import { type LedgerScenario, ledgerScenario, type LedgerTx } from "../../backbone/ledger-tapes.js";
import { contractFixture, fixtureGas, hex, NETWORK_ID, RAW, VERIFIER_KEY } from "../../ledger/adapter-fixtures.js";
import type * as V9 from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";

/**
 * The fixture chain of `mod-shielded`'s submodules: a synthetic tape from genesis (`test/backbone/ledger-tapes.ts`)
 * whose blocks hold proof-erased v9 transactions built with the vendored package's own API, so that `core-ledger-state`
 * applies them as the node would and stores real `zswap-output` rows (with their ciphertexts, and one a contract owns,
 * without) and `zswap-input` rows. Two wallets, A and B, keep a `ZswapLocalState` that applies every offer in chain
 * order, so a spend is made from a state whose tree is the chain's; `zswap` is the chain's Zswap state after the last
 * block, a post-block update after each, for checking that a spend made elsewhere is one the chain accepts.
 *
 * Blocks (positions are tree positions; an offer's outputs take the ledger's order within it, so which of a block's
 * positions is whose follows from the stored commitments, `received`):
 * 1. A gets 100, 200, 300; B gets 50, 60.                         → positions 0 to 4
 * 2. A contract is deployed.                                      → none
 * 3. An output the contract owns (claimed by a call); A gets 70.  → 5, 6: the contract's has no ciphertext
 * 4. A spends its 100: 40 to B, 60 back to A.                     → 7, 8; one nullifier
 * 5. B spends its 50 to A; B gets 1.                              → 9, 10; one nullifier
 * 6. A gets 7, 8, 9.                                              → 11 to 13
 * 7. A spends its 200 to B.                                       → 14; one nullifier
 *
 * So 15 outputs (14 with a ciphertext), 3 spends. Every other shielded submodule's tests use this same file: keep its
 * bytes equal to the copy in the plan's resources folder.
 */

type Raw = typeof RAW.v9;
type Offer = V9.ZswapOffer<V9.PreProof>;

/** A test wallet: its keys (from a fixed stream of 32 bytes), its local state, and its encryption secret as a scalar. */
export interface FixtureWallet {
  readonly name: "A" | "B";
  readonly keys: V9.ZswapSecretKeys;
  local: V9.ZswapLocalState;
  /** The encryption secret key's scalar, 32 bytes little-endian: what a scan takes. */
  readonly secret: Uint8Array;
}

/** The fixture chain and what it gave to whom. */
export interface FixtureChain {
  readonly scenario: LedgerScenario;
  readonly wallets: { readonly A: FixtureWallet; readonly B: FixtureWallet };
  /** The contract that owns one output. */
  readonly contract: Uint8Array;
  /** The commitments (hex) of the outputs each wallet received, and of the one the contract owns. */
  readonly received: { readonly A: readonly string[]; readonly B: readonly string[]; readonly contract: readonly string[] };
  /** Every spend: its height, the wallet that spent and the nullifier (hex). */
  readonly spends: readonly { readonly height: number; readonly wallet: "A" | "B"; readonly nullifier: string }[];
  /** The Zswap chain state after the last block. */
  readonly zswap: V9.ZswapChainState;
}

/** The fixture chain's head. */
export const FIXTURE_HEAD = 7;

/** Its shielded outputs, the one without a ciphertext among them, and its spends. */
export const FIXTURE_COUNTS = Object.freeze({ outputs: 15, withoutCiphertext: 1, spends: 3 });

/**
 * The 32-byte little-endian scalar of a serialized `EncryptionSecretKey`: its `Serializable` form is one SCALE big
 * integer of the scalar's little-endian bytes (the low 2 bits of the first byte give the mode; `11`: `(first >> 2) + 4`
 * value bytes follow).
 */
export function encryptionSecretScalar(serialized: Uint8Array): Uint8Array {
  const tag = Buffer.from("midnight:encryption-secret-key[v1]:", "latin1");
  const body = Buffer.from(serialized).subarray(0, tag.length).equals(tag) ? serialized.subarray(tag.length) : serialized;
  const first = body[0];
  if (first === undefined) throw new Error("an empty encryption secret key");
  let value: Uint8Array;
  let used: number;
  if ((first & 3) === 3) {
    used = 1 + (first >> 2) + 4;
    value = body.subarray(1, used);
  } else {
    used = [1, 2, 4][first & 3]!;
    let v = 0n;
    for (let i = used - 1; i >= 0; i--) v = (v << 8n) | BigInt(body[i] ?? 0);
    v >>= 2n;
    value = Uint8Array.from({ length: used }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));
  }
  if (used !== body.length || value.length > 32) throw new Error("not one encryption secret key");
  const scalar = new Uint8Array(32);
  scalar.set(value);
  return scalar;
}

function wallet(raw: Raw, name: "A" | "B", fill: number): FixtureWallet {
  const stream = new Uint8Array(32).fill(fill);
  const keys = raw.ZswapSecretKeys.fromSeed(stream);
  const secret = encryptionSecretScalar(keys.encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize());
  return { name, keys, local: new raw.ZswapLocalState(), secret };
}

const merge = (offers: readonly Offer[]): Offer => offers.reduce((a, b) => a.merge(b as never) as Offer);

const erased = (raw: Raw, offer: Offer, intent?: V9.Intent<V9.SignatureEnabled, V9.PreProof, V9.PreBinding>): Uint8Array =>
  raw.Transaction.fromParts(NETWORK_ID, offer as never, undefined, intent as never).eraseProofs().serialize();

/** Builds the chain of the module comment. */
export async function fixtureChain(): Promise<FixtureChain> {
  const raw = RAW.v9;
  const token = raw.shieldedToken().raw;
  const A = wallet(raw, "A", 0xa1);
  const B = wallet(raw, "B", 0xb2);
  const wallets = [A, B];
  const received = { A: [] as string[], B: [] as string[], contract: [] as string[] };
  const contract = await contractFixture(raw);
  const blocks: LedgerTx[][] = [[]];
  const spends: { height: number; wallet: "A" | "B"; nullifier: string }[] = [];
  const ttlAt = (height: number): number => Number(CHAIN_START_MS) + height * 6_000 + 60_000;
  let zswap = new raw.ZswapChainState();
  const seal = (): void => {
    zswap = zswap.postBlockUpdate(new Date(Number(CHAIN_START_MS) + (blocks.length - 1) * 6_000), 3_600n);
  };
  /** Adds a block of transactions, each an offer, and applies every offer to both wallets in order. */
  const add = (txs: readonly { readonly offer: Offer; readonly bytes?: Uint8Array }[]): void => {
    blocks.push(txs.map((tx) => ({ bytes: tx.bytes ?? erased(raw, tx.offer), kind: "regular" as const })));
    for (const tx of txs) {
      for (const w of wallets) w.local = w.local.apply(w.keys, tx.offer as never);
      [zswap] = zswap.tryApply(tx.offer as never);
    }
    seal();
  };
  const pay = (to: FixtureWallet, value: bigint): Offer => {
    const out = raw.ZswapOutput.new(raw.createShieldedCoinInfo(token, value), 0, to.keys.coinPublicKey, to.keys.encryptionPublicKey);
    received[to.name].push(out.commitment);
    return raw.ZswapOffer.fromOutput(out, token, value);
  };
  /** A spend of `from`'s coin of `value` with outputs, made from the wallet's state at the block's start. */
  const spend = (from: FixtureWallet, value: bigint, outputs: readonly Offer[], height: number): Offer => {
    const coin = [...from.local.coins].find((c) => c.value === value);
    if (coin === undefined) throw new Error(`${from.name} holds no coin of ${value}`);
    const [, input] = from.local.spend(from.keys, coin, 0);
    spends.push({ height, wallet: from.name, nullifier: input.nullifier });
    return merge([raw.ZswapOffer.fromInput(input, token, value), ...outputs]);
  };
  /** An output the contract owns, claimed by a call of the contract as a receive. */
  const owned = (ttlMs: number): { offer: Offer; bytes: Uint8Array } => {
    const out = raw.ZswapOutput.newContractOwned(raw.createShieldedCoinInfo(token, 5n), 0, hex(contract.address));
    received.contract.push(out.commitment);
    const offer = raw.ZswapOffer.fromOutput(out, token, 5n);
    // The ledger refuses an atom with trailing zero bytes; a random commitment ends in one 1 time in 256.
    const bytesAtom = (bytes: Uint8Array, length: number) => ({
      value: [bytes.subarray(0, bytes.findLastIndex((byte) => byte !== 0) + 1)],
      alignment: [{ tag: "atom" as const, value: { tag: "bytes" as const, length } }],
    });
    const program = [
      { swap: { n: 0 } },
      { idx: { cached: true, pushPath: true, path: [{ tag: "value" as const, value: bytesAtom(Uint8Array.of(1), 1) }] } },
      { push: { storage: false, value: { tag: "cell" as const, content: bytesAtom(Buffer.from(out.commitment, "hex"), 32) } } },
      { push: { storage: false, value: { tag: "null" as const } } },
      { ins: { cached: true, n: 2 } },
      { swap: { n: 0 } },
    ];
    const effects = {
      claimedNullifiers: [],
      claimedShieldedReceives: [out.commitment],
      claimedShieldedSpends: [],
      claimedContractCalls: [],
      shieldedMints: new Map(),
      unshieldedMints: new Map(),
      unshieldedInputs: new Map(),
      unshieldedOutputs: new Map(),
      claimedUnshieldedSpends: new Map(),
    };
    const operation = new raw.ContractOperation();
    operation.verifierKey = VERIFIER_KEY;
    const empty = { value: [], alignment: [] };
    const call = new raw.ContractCallPrototype(
      hex(contract.address),
      "emit",
      operation,
      { gas: fixtureGas(raw), effects, program } as never,
      undefined,
      [],
      empty,
      empty,
      raw.communicationCommitmentRandomness(),
      "emit",
    );
    const intent = raw.Intent.new(new Date(ttlMs)).addCall(call);
    return { offer, bytes: erased(raw, offer, intent as never) };
  };
  const plain = (offer: Offer) => ({ offer });

  add([plain(merge([pay(A, 100n), pay(A, 200n), pay(A, 300n)])), plain(merge([pay(B, 50n), pay(B, 60n)]))]);
  blocks.push([{ bytes: contract.deploy, kind: "regular" }]);
  seal();
  add([owned(ttlAt(3)), plain(pay(A, 70n))]);
  add([plain(spend(A, 100n, [pay(B, 40n), pay(A, 60n)], 4))]);
  add([plain(spend(B, 50n, [pay(A, 50n)], 5)), plain(pay(B, 1n))]);
  add([plain(merge([pay(A, 7n), pay(A, 8n), pay(A, 9n)]))]);
  add([plain(spend(A, 200n, [pay(B, 200n)], 7))]);
  const scenario = await ledgerScenario({ ledger: "v9", genesis: raw.LedgerState.blank(NETWORK_ID).serialize(), includesBlockZero: false, blocks });
  for (const [h, height] of scenario.heights.entries()) {
    const failed = height.types.filter((type) => type !== "success");
    if (failed.length > 0) throw new Error(`fixtureChain: block ${h} has ${failed.join(", ")} transactions: a fixture problem`);
  }
  return { scenario, wallets: { A, B }, contract: contract.address, received, spends, zswap };
}
