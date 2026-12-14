import type * as v9 from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import type { ParsedTransaction, StateHandle, TransactionResult, UnshieldedChange } from "../../src/ledger/types.js";
import {
  block,
  type ContractFixture,
  contractFixture,
  emitCall,
  FAILING_PROGRAM,
  hex,
  type Ledger,
  NETWORK_ID,
  RAW,
  type RawPackage,
  systemTransaction,
  T0,
} from "./adapter-fixtures.js";

// Transactions with unshielded offers and claims for the adapter's unshielded tests, built and signed with the
// vendored packages' published API, never through the adapters under test. What each one does to the ledger's set of
// unspent outputs is read from the ledger's own state after it applied (`LedgerState.utxo.utxos`), which is what the
// adapters' extraction is compared with.

/** What the package verifies a signature with. */
type Verifying = v9.SignatureVerifyingKey;

/** A signing key with its verifying key and its address, as the package gives them. */
export interface Wallet {
  /** Each key is a hex string under ledger 8 and `{ tag, value }` under ledger 9: taken and given back as it is. */
  readonly signingKey: v9.SigningKey;
  readonly verifyingKey: Verifying;
  /** The address of the key: 32 bytes as hexadecimal. */
  readonly address: string;
}

/** A new wallet with a random key. */
export function wallet(raw: RawPackage): Wallet {
  const signingKey = raw.sampleSigningKey();
  const verifyingKey = raw.signatureVerifyingKey(signingKey);
  return { signingKey, verifyingKey, address: raw.addressFromKey(verifyingKey) };
}

/** NIGHT's token type as the packages write it. */
export const NIGHT_HEX = "00".repeat(32);

/** Another unshielded token type, which no rule ties to a supply while balancing is off. */
export const OTHER_TOKEN_HEX = "5c".repeat(32);

/** A claim of `value` of the block rewards `owner` is owed, signed by it, as a transaction's bytes. */
export function claimTransaction(raw: RawPackage, owner: Wallet, value: bigint, nonce: string): Uint8Array {
  const claim = raw.ClaimRewardsTransaction.new(NETWORK_ID, value, owner.verifyingKey, nonce, "Reward");
  const signed = claim.addSignature(raw.signData(owner.signingKey, claim.dataToSign));
  return raw.Transaction.fromRewards(signed).serialize();
}

/** An output of the ledger's set that a spend names, with the wallet that signs for it. */
export interface Spend {
  readonly utxo: v9.Utxo;
  readonly by: Wallet;
}

/** What one intent's unshielded offers hold: each a list of spends and a list of outputs. */
export interface IntentOffers {
  readonly guaranteed?: { readonly spends: readonly Spend[]; readonly outputs: readonly v9.UtxoOutput[] };
  readonly fallible?: { readonly spends: readonly Spend[]; readonly outputs: readonly v9.UtxoOutput[] };
  /** A call of `emit` on this contract whose fallible transcript fails, so the intent's segment fails. */
  readonly failingCallOn?: ContractFixture;
}

const spendOf = ({ utxo, by }: Spend): v9.UtxoSpend => ({
  value: utxo.value,
  owner: by.verifyingKey,
  type: utxo.type,
  intentHash: utxo.intentHash,
  outputNo: utxo.outputNo,
});

/**
 * A proof-erased transaction whose intent at each segment of `intents` holds the offers given, each spend signed by
 * its wallet over the intent's signature data for that segment.
 */
export function offersTransaction(raw: RawPackage, ledger: Ledger, intents: ReadonlyMap<number, IntentOffers>): Uint8Array {
  const built = new Map<number, v9.Intent<v9.SignatureEnabled, v9.PreProof, v9.PreBinding>>();
  for (const [segment, offers] of intents) {
    let intent = raw.Intent.new(new Date(T0 + 600_000));
    if (offers.failingCallOn !== undefined) intent = intent.addCall(emitCall(raw, offers.failingCallOn, undefined, FAILING_PROGRAM));
    for (const which of ["guaranteed", "fallible"] as const) {
      const offer = offers[which];
      if (offer === undefined) continue;
      const unsigned = raw.UnshieldedOffer.new(offer.spends.map(spendOf), [...offer.outputs], []);
      if (which === "guaranteed") intent.guaranteedUnshieldedOffer = unsigned;
      else intent.fallibleUnshieldedOffer = unsigned;
    }
    // Every signature is over the intent with all its offers set, for the intent's own segment.
    const data = intent.signatureData(segment);
    for (const which of ["guaranteed", "fallible"] as const) {
      const offer = offers[which];
      if (offer === undefined || offer.spends.length === 0) continue;
      const signatures = offer.spends.map(({ by }) => {
        const signature = raw.signData(by.signingKey, data);
        // Ledger 8 takes the bare signature, ledger 9 its `SignatureEnabled`.
        return (ledger === "v8" ? signature : new raw.SignatureEnabled(signature)) as v9.SignatureEnabled;
      });
      if (which === "guaranteed") intent.guaranteedUnshieldedOffer = intent.guaranteedUnshieldedOffer!.addSignatures(signatures);
      else intent.fallibleUnshieldedOffer = intent.fallibleUnshieldedOffer!.addSignatures(signatures);
    }
    built.set(segment, intent);
  }
  const first = [...built.values()][0]!;
  const unproven = raw.Transaction.fromParts(NETWORK_ID, undefined, undefined, first);
  unproven.intents = built;
  return unproven.eraseProofs().serialize();
}

/** An output as one text: its intent hash, output number, owner, token type and value. */
export const utxoText = (utxo: { intentHash: string; outputNo: number; owner: string; type: string; value: bigint }): string =>
  `${utxo.intentHash}:${utxo.outputNo}:${utxo.owner}:${utxo.type}:${utxo.value}`;

/** A change's output as {@link utxoText} writes the ledger's. */
export const changeText = (change: UnshieldedChange): string =>
  `${hex(change.intentHash)}:${change.outputNo}:${hex(change.owner)}:${hex(change.tokenType)}:${change.value}`;

/** The ledger's set of unspent outputs in `state`, each as {@link utxoText}, sorted. */
export function ledgerSet(state: v9.LedgerState): string[] {
  const utxo = state.utxo;
  try {
    return [...utxo.utxos].map(utxoText).sort();
  } finally {
    (utxo as unknown as { free(): void }).free();
  }
}

/**
 * The set after a block, from the set before it and what the adapter gave of the block: each transaction's changes in
 * order, taken when the part that holds it applied (an offer's change when its segment succeeded, a claim's when the
 * transaction's outcome is `success`). A spend of an output the set does not hold, and an output it holds already,
 * throw: the ledger accepted the block, so the changes would be wrong.
 */
export function setAfter(before: readonly string[], parsed: readonly ParsedTransaction[], results: readonly TransactionResult[]): string[] {
  const set = new Set(before);
  parsed.forEach((transaction, index) => {
    const result = results[index]!;
    if (!Array.isArray(transaction.unshielded)) throw new Error(`transaction ${index}'s changes were not read`);
    for (const change of transaction.unshielded as readonly UnshieldedChange[]) {
      const applies =
        change.source === "claim"
          ? result.outcome === "success"
          : result.segments.some((segment) => segment.segment === change.segment && segment.success);
      if (!applies) continue;
      const text = changeText(change);
      if (change.kind === "spent") {
        if (!set.delete(text)) throw new Error(`transaction ${index} spends ${text}, which the set does not hold`);
      } else {
        if (set.has(text)) throw new Error(`transaction ${index} creates ${text}, which the set holds already`);
        set.add(text);
      }
    }
  });
  return [...set].sort();
}

/** One block of {@link recordedChain}: what the adapter parsed and the ledger answered, and the ledger's set after it. */
export interface RecordedBlock {
  readonly height: bigint;
  readonly what: string;
  readonly transactions: readonly ParsedTransaction[];
  /** The ledger's result of each transaction (`segment-results`). */
  readonly results: readonly TransactionResult[];
  /** Each transaction's chain outcome (`tx-results`). */
  readonly outcomes: readonly ("success" | "partial" | "failure")[];
  /** The ledger's set of unspent outputs after the block, each as {@link utxoText}, sorted. */
  readonly set: readonly string[];
}

/**
 * A chain of seven blocks built with `ledger`'s package and applied through its adapter, each block with the
 * ledger's own set after it:
 * 1. two claims that apply, a deploy and a claim the ledger fails;
 * 2. outcome `success`: a guaranteed spend with two outputs and a fallible output;
 * 3. outcome `partial`: two intents, the second's fallible segment failing;
 * 4. a spend the ledger fails;
 * 5. a transaction the chain reports failed, and a system transaction;
 * 6. an output created and spent by two transactions of one block;
 * 7. no transaction.
 */
export async function recordedChain(ledger: Ledger): Promise<{ readonly a: Wallet; readonly b: Wallet; readonly blocks: readonly RecordedBlock[] }> {
  const raw = RAW[ledger];
  const adapter = await loadLedgerPackage(ledger, { networkId: NETWORK_ID });
  const a = wallet(raw);
  const b = wallet(raw);
  const contract = await contractFixture(raw, T0 + 600_000);
  const asRaw = (handle: StateHandle): v9.LedgerState => handle as unknown as v9.LedgerState;
  let state = asRaw(adapter.emptyState()).testingDistributeNight(a.address, 9_000_000n, new Date(T0)) as unknown as StateHandle;
  const blocks: RecordedBlock[] = [];
  const next = (what: string, bytes: Uint8Array[], given?: ("success" | "partial" | "failure")[]): RecordedBlock => {
    const height = BigInt(blocks.length + 1);
    const transactions = bytes.map((transaction, index) => adapter.parseTransaction(transaction, index));
    const applied = adapter.apply(
      state,
      block(bytes, {
        height,
        timestampMs: BigInt(T0) + height * 6_000n,
        parentTimestampMs: BigInt(T0) + (height - 1n) * 6_000n,
        ...(given === undefined ? {} : { outcomes: given }),
      }),
    );
    state = applied.state;
    const recorded: RecordedBlock = {
      height,
      what,
      transactions,
      results: applied.output.results,
      outcomes: given ?? applied.output.results.map((result) => result.outcome),
      set: ledgerSet(asRaw(state)),
    };
    blocks.push(recorded);
    return recorded;
  };
  const owned = (owner: Wallet): v9.Utxo[] => {
    const utxo = asRaw(state).utxo;
    return [...utxo.filter(owner.address)].sort((x, y) => Number(y.value - x.value));
  };
  const offers = (intents: [number, IntentOffers][]): Uint8Array => offersTransaction(raw, ledger, new Map(intents));

  next("claims", [
    claimTransaction(raw, a, 5_000_000n, "a1".repeat(32)),
    claimTransaction(raw, a, 4_000_000n, "a2".repeat(32)),
    contract.deploy,
    claimTransaction(raw, a, 6_000_000n, "a3".repeat(32)),
  ]);
  const [five, four] = owned(a) as [v9.Utxo, v9.Utxo];
  next("success", [
    offers([
      [
        1,
        {
          guaranteed: {
            spends: [{ utxo: five, by: a }],
            outputs: [
              { value: 2_000_000n, owner: b.address, type: NIGHT_HEX },
              { value: 3_000_000n, owner: a.address, type: NIGHT_HEX },
            ],
          },
          fallible: { spends: [], outputs: [{ value: 7n, owner: b.address, type: OTHER_TOKEN_HEX }] },
        },
      ],
    ]),
  ]);
  const three = owned(a).find((utxo) => utxo.value === 3_000_000n) as v9.Utxo;
  next("partial", [
    offers([
      [
        1,
        {
          guaranteed: { spends: [{ utxo: four, by: a }], outputs: [{ value: 4_000_000n, owner: b.address, type: NIGHT_HEX }] },
          fallible: { spends: [{ utxo: three, by: a }], outputs: [{ value: 3_000_000n, owner: b.address, type: NIGHT_HEX }] },
        },
      ],
      [
        2,
        {
          guaranteed: { spends: [], outputs: [{ value: 5n, owner: a.address, type: OTHER_TOKEN_HEX }] },
          fallible: { spends: [], outputs: [{ value: 9n, owner: b.address, type: OTHER_TOKEN_HEX }] },
          failingCallOn: contract,
        },
      ],
    ]),
  ]);
  next("failure by the ledger", [
    offers([[1, { guaranteed: { spends: [{ utxo: five, by: a }], outputs: [{ value: 5_000_000n, owner: b.address, type: NIGHT_HEX }] } }]]),
  ]);
  next(
    "failure on chain",
    [offers([[1, { guaranteed: { spends: [], outputs: [{ value: 1n, owner: b.address, type: OTHER_TOKEN_HEX }] } }]]), systemTransaction(ledger)],
    ["failure", "success"],
  );
  // The second transaction spends the output the first creates: its identity is read from the first's parsed changes.
  const creating = offers([[1, { guaranteed: { spends: [], outputs: [{ value: 11n, owner: a.address, type: OTHER_TOKEN_HEX }] } }]]);
  const [made] = adapter.parseTransaction(creating, 0).unshielded as readonly UnshieldedChange[];
  const madeUtxo = { value: 11n, owner: a.address, type: OTHER_TOKEN_HEX, intentHash: hex((made as UnshieldedChange).intentHash), outputNo: 0 } as unknown as v9.Utxo;
  next("created and spent in one block", [
    creating,
    offers([[1, { guaranteed: { spends: [{ utxo: madeUtxo, by: a }], outputs: [{ value: 11n, owner: b.address, type: OTHER_TOKEN_HEX }] } }]]),
  ]);
  next("no transaction", []);
  return { a, b, blocks };
}
