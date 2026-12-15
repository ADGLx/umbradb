import type { ChainEvent, EventPhase } from "../../src/backbone/core-chain-events/events.js";
import type { ScaleValue } from "../../src/backbone/core-chain-events/scale-value.js";
import { CONTRACT_ADDRESS_TAG } from "../../src/backbone/core-chain-events/shapes.js";

/**
 * Decoded chain events of every shape the chain event tables take, written as the decoder renders them
 * (`scale-value.ts`: byte arrays as bytes, integers up to `u32` as numbers, wider ones as bigints, unit variants as
 * names). The shape matchers' tests change them one field at a time; the writer's and the position tests store them.
 */

export const fill = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);
export const tagged = (tag: string, address: Uint8Array): Uint8Array =>
  Uint8Array.from([...new TextEncoder().encode(tag), ...address]);
export const ADDRESS = fill(0x22);
export const CONTRACT = tagged(CONTRACT_ADDRESS_TAG, ADDRESS);

export type Phase = { readonly phase: EventPhase; readonly phaseIndex: number | null };
export const UNDER = (index: number): Phase => ({ phase: "apply-extrinsic", phaseIndex: index });
export const INITIALIZATION: Phase = { phase: "initialization", phaseIndex: null };
export const FINALIZATION: Phase = { phase: "finalization", phaseIndex: null };

/** A decoded event: the decoder's fields, at index 4 under extrinsic 2 unless given. */
export function event(
  pallet: string,
  name: string,
  fields: ScaleValue,
  phase: Phase = UNDER(2),
  topics: readonly Uint8Array[] = [],
): ChainEvent {
  return Object.freeze({
    index: 4,
    ...phase,
    pallet,
    palletIndex: 0,
    name,
    eventIndex: 0,
    fields,
    topics,
  });
}

export const info = (ref: bigint, proof: bigint, dispatchClass: string, pays: string): ScaleValue => ({
  weight: { ref_time: ref, proof_size: proof },
  class: dispatchClass,
  pays_fee: pays,
});
export const utxo = (byte: number, value: bigint, outputNo: number): ScaleValue => ({
  address: fill(byte),
  token_type: fill(byte + 1),
  intent_hash: fill(byte + 2),
  value,
  output_no: outputNo,
});

/** A valid event of each shape, by a short name. */
export const VALID = {
  success: event("System", "ExtrinsicSuccess", { dispatch_info: info(185_012_000n, 1_493n, "Mandatory", "Yes") }),
  failed: event("System", "ExtrinsicFailed", {
    dispatch_error: { Module: { index: 5, error: Uint8Array.of(3, 0, 0, 0) } },
    dispatch_info: info(1n, 2n, "Operational", "No"),
  }),
  contractCall: event("Midnight", "ContractCall", { tx_hash: fill(0x11), contract_address: CONTRACT }),
  systemApplied: event("MidnightSystem", "SystemTransactionApplied", {
    hash: fill(0x33),
    serialized_system_transaction: Uint8Array.of(9, 9),
  }),
  cnightOld: event("CNightObservation", "SystemTransactionApplied", {
    header: { block_hash: fill(0x44), tx_index_in_block: 12 },
    system_transaction_hash: fill(0x45),
  }),
  cnightNew: event("CNightObservation", "SystemTransactionApplied", {
    header: { block_hash: fill(0x44), tx_index_in_block: 2, utxo_offset: 110 },
    system_transaction_hash: fill(0x45),
  }),
  registration: event("CNightObservation", "Registration", {
    cardano_reward_address: fill(0x55, 29),
    dust_public_key: fill(0x56, 33),
  }),
  mappingOld: event("CNightObservation", "MappingAdded", {
    cardano_reward_address: fill(0x55, 29),
    dust_public_key: fill(0x56, 33),
    utxo_tx_hash: fill(0x57),
    utxo_index: 3,
  }),
  mappingNew: event("CNightObservation", "MappingRemoved", {
    cardano_reward_address: fill(0x55, 29),
    dust_public_key: fill(0x56, 33),
    utxo_id: { tx_hash: fill(0x57), index: 65_535 },
  }),
  authorities: event(
    "Grandpa",
    "NewAuthorities",
    {
      authority_set: [
        [fill(0x66), 1n],
        [fill(0x67), 2n ** 64n - 1n],
      ],
    },
    FINALIZATION,
  ),
  session: event("Session", "NewSession", { session_index: 7 }, INITIALIZATION),
  txApplied: event("Midnight", "TxApplied", { tx_hash: fill(0x77) }),
  txPartial: event("Midnight", "TxPartialSuccess", { tx_hash: fill(0x78) }),
  unshielded: event("Midnight", "UnshieldedTokens", {
    spent: [utxo(0x80, 1n, 0)],
    created: [utxo(0x90, 2n ** 128n - 1n, 4_294_967_295), utxo(0xa0, 0n, 1)],
  }),
} as const;
