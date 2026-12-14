import { describe, expect, it } from "vitest";
import type { ChainEvent, EventPhase } from "../../src/backbone/core-chain-events/events.js";
import type { ScaleValue } from "../../src/backbone/core-chain-events/scale-value.js";
import {
  authoritySetRowOf,
  CONTRACT_ADDRESS_TAG,
  cnightObservationRowOf,
  cnightTransactionRowOf,
  contractActionRowOf,
  contractAddressOf,
  extrinsicRowOf,
  NOT_STORED_EVENTS,
  routeChainEvent,
  sessionRowOf,
  systemTransactionRowOf,
  TYPED_EVENTS,
  txOutcomeOf,
  unshieldedTokensOf,
} from "../../src/backbone/core-chain-events/shapes.js";

/**
 * The shape matchers of the chain event tables, on decoded events written as the decoder renders them
 * (`scale-value.ts`: byte arrays as bytes, integers up to `u32` as numbers, wider ones as bigints, unit variants as
 * names). Each protocol shape gives its row; every refusal is checked one change at a time from a valid event:
 * - generated: every struct at every depth with an extra field and with each field removed, and every leaf replaced by
 *   a value of another kind;
 * - written out: each length, range, variant name, phase, topic and contract address tag the protocol fixes.
 *
 * The real-tape guard (`chain-event-shapes-tapes.test.ts`) runs the same matchers on every event of the recorded tapes.
 */

const fill = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);
const tagged = (tag: string, address: Uint8Array): Uint8Array =>
  Uint8Array.from([...new TextEncoder().encode(tag), ...address]);
const ADDRESS = fill(0x22);
const CONTRACT = tagged(CONTRACT_ADDRESS_TAG, ADDRESS);

type Phase = { readonly phase: EventPhase; readonly extrinsicIndex: number | null };
const UNDER = (index: number): Phase => ({ phase: "apply-extrinsic", extrinsicIndex: index });
const INITIALIZATION: Phase = { phase: "initialization", extrinsicIndex: null };
const FINALIZATION: Phase = { phase: "finalization", extrinsicIndex: null };

/** A decoded event: the decoder's fields, at index 4 under extrinsic 2 unless given. */
function event(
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
    bytes: new Uint8Array(0),
  });
}

const info = (ref: bigint, proof: bigint, dispatchClass: string, pays: string): ScaleValue => ({
  weight: { ref_time: ref, proof_size: proof },
  class: dispatchClass,
  pays_fee: pays,
});
const utxo = (byte: number, value: bigint, outputNo: number): ScaleValue => ({
  address: fill(byte),
  token_type: fill(byte + 1),
  intent_hash: fill(byte + 2),
  value,
  output_no: outputNo,
});

/** A valid event of each shape, by a short name. */
const VALID = {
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

type Name = keyof typeof VALID;

/** Each valid event's matcher. */
const MATCHER: Readonly<Record<Name, (event: ChainEvent) => object | null>> = {
  success: extrinsicRowOf,
  failed: extrinsicRowOf,
  contractCall: contractActionRowOf,
  systemApplied: systemTransactionRowOf,
  cnightOld: cnightTransactionRowOf,
  cnightNew: cnightTransactionRowOf,
  registration: cnightObservationRowOf,
  mappingOld: cnightObservationRowOf,
  mappingNew: cnightObservationRowOf,
  authorities: authoritySetRowOf,
  session: sessionRowOf,
  txApplied: txOutcomeOf,
  txPartial: txOutcomeOf,
  unshielded: unshieldedTokensOf,
};

const NAMES = Object.keys(VALID) as Name[];

/** `value` with the item at `path` replaced by `replace`'s result (`undefined` removes it), as a copy. */
function changed(
  value: ScaleValue,
  path: readonly (string | number)[],
  replace: (old: ScaleValue | undefined) => ScaleValue | undefined,
): ScaleValue {
  if (path.length === 0) return replace(value) as ScaleValue;
  const [head, ...rest] = path as [string | number, ...(string | number)[]];
  if (Array.isArray(value)) {
    const copy = [...(value as readonly ScaleValue[])];
    const next =
      rest.length === 0 ? replace(copy[head as number]) : changed(copy[head as number] as ScaleValue, rest, replace);
    if (next === undefined) copy.splice(head as number, 1);
    else copy[head as number] = next;
    return copy;
  }
  const copy: Record<string, ScaleValue> = { ...(value as Record<string, ScaleValue>) };
  const next =
    rest.length === 0 ? replace(copy[head as string]) : changed(copy[head as string] as ScaleValue, rest, replace);
  if (next === undefined) delete copy[head as string];
  else copy[head as string] = next;
  return copy;
}

const isStruct = (value: ScaleValue): value is Record<string, ScaleValue> =>
  typeof value === "object" && !(value instanceof Uint8Array) && !Array.isArray(value);

/** A value of another kind than `value`'s. */
function otherKind(value: ScaleValue): ScaleValue {
  if (value instanceof Uint8Array) return 1;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return 0;
  return Uint8Array.of(1);
}

/**
 * Every generated change of `fields` (see the module comment), each named by its path. `dispatch_error` is any variant,
 * so only its own kind is changed, not its inside.
 */
function generatedChanges(fields: ScaleValue): [string, ScaleValue][] {
  const out: [string, ScaleValue][] = [];
  const walk = (value: ScaleValue, path: (string | number)[]): void => {
    const at = path.length === 0 ? "fields" : path.join(".");
    if (path.at(-1) === "dispatch_error") {
      out.push([`${at} of another kind`, changed(fields, path, () => 0)]);
      return;
    }
    if (isStruct(value)) {
      out.push([`${at} with an extra field`, changed(fields, path, (old) => ({ ...(old as object), extra: 0 }))]);
      for (const key of Object.keys(value)) {
        out.push([`${at} without ${key}`, changed(fields, [...path, key], () => undefined)]);
        walk(value[key] as ScaleValue, [...path, key]);
      }
      return;
    }
    if (Array.isArray(value)) {
      (value as readonly ScaleValue[]).forEach((item, index) => walk(item, [...path, index]));
      out.push([`${at} not a list`, changed(fields, path, () => 0)]);
      return;
    }
    out.push([`${at} of another kind`, changed(fields, path, (old) => otherKind(old as ScaleValue))]);
  };
  walk(fields, []);
  return out;
}

const withFields = (base: ChainEvent, fields: ScaleValue): ChainEvent =>
  event(base.pallet, base.name, fields, base, base.topics);
const setField = (name: Name, path: readonly (string | number)[], value: ScaleValue | undefined): ChainEvent =>
  withFields(
    VALID[name],
    changed(VALID[name].fields, path, () => value),
  );

/** The written-out refusals: one change of a valid event each. */
const WRITTEN: readonly (readonly [Name, string, ChainEvent])[] = [
  ["success", "ref_time of 2^64", setField("success", ["dispatch_info", "weight", "ref_time"], 2n ** 64n)],
  ["success", "a negative proof_size", setField("success", ["dispatch_info", "weight", "proof_size"], -1n)],
  ["success", "a class no DispatchClass has", setField("success", ["dispatch_info", "class"], "Free")],
  ["success", "a pays_fee no Pays has", setField("success", ["dispatch_info", "pays_fee"], "Maybe")],
  ["failed", "an empty dispatch_error name", setField("failed", ["dispatch_error"], "")],
  ["failed", "a dispatch_error with no variant", setField("failed", ["dispatch_error"], {})],
  ["failed", "a dispatch_error with two variants", setField("failed", ["dispatch_error"], { Module: 1, Other: 2 })],
  ["failed", "a dispatch_error list", setField("failed", ["dispatch_error"], ["BadOrigin"])],
  ["failed", "a dispatch_error of one byte", setField("failed", ["dispatch_error"], Uint8Array.of(2))],
  ["contractCall", "a tx_hash of 32 characters", setField("contractCall", ["tx_hash"], "x".repeat(32))],
  ["contractCall", "a 31-byte tx_hash", setField("contractCall", ["tx_hash"], fill(0x11, 31))],
  ["contractCall", "a 33-byte tx_hash", setField("contractCall", ["tx_hash"], fill(0x11, 33))],
  [
    "contractCall",
    "a [v3] address",
    setField("contractCall", ["contract_address"], tagged("midnight:contract-address[v3]:", ADDRESS)),
  ],
  [
    "contractCall",
    "a [v1] address",
    setField("contractCall", ["contract_address"], tagged("midnight:contract-address[v1]:", ADDRESS)),
  ],
  [
    "contractCall",
    "an address tag with another last byte",
    setField("contractCall", ["contract_address"], tagged("midnight:contract-address[v2];", ADDRESS)),
  ],
  [
    "contractCall",
    "an address tag with another first byte",
    setField("contractCall", ["contract_address"], tagged("Midnight:contract-address[v2]:", ADDRESS)),
  ],
  [
    "contractCall",
    "a tagged 31-byte address",
    setField("contractCall", ["contract_address"], tagged(CONTRACT_ADDRESS_TAG, fill(0x22, 31))),
  ],
  [
    "contractCall",
    "a tagged 33-byte address",
    setField("contractCall", ["contract_address"], tagged(CONTRACT_ADDRESS_TAG, fill(0x22, 33))),
  ],
  ["contractCall", "an untagged 32-byte address", setField("contractCall", ["contract_address"], ADDRESS)],
  ["systemApplied", "a 31-byte hash", setField("systemApplied", ["hash"], fill(0x33, 31))],
  ["cnightOld", "a 33-byte block_hash", setField("cnightOld", ["header", "block_hash"], fill(0x44, 33))],
  ["cnightOld", "a tx_index_in_block of 2^32", setField("cnightOld", ["header", "tx_index_in_block"], 2 ** 32)],
  ["cnightOld", "a negative tx_index_in_block", setField("cnightOld", ["header", "tx_index_in_block"], -1)],
  ["cnightOld", "a tx_index_in_block that is no integer", setField("cnightOld", ["header", "tx_index_in_block"], 1.5)],
  [
    "cnightOld",
    "a 31-byte system_transaction_hash",
    setField("cnightOld", ["system_transaction_hash"], fill(0x45, 31)),
  ],
  ["cnightNew", "a utxo_offset of 2^32", setField("cnightNew", ["header", "utxo_offset"], 2 ** 32)],
  ["cnightNew", "a negative utxo_offset", setField("cnightNew", ["header", "utxo_offset"], -1)],
  [
    "registration",
    "a 28-byte cardano_reward_address",
    setField("registration", ["cardano_reward_address"], fill(0x55, 28)),
  ],
  [
    "registration",
    "a 30-byte cardano_reward_address",
    setField("registration", ["cardano_reward_address"], fill(0x55, 30)),
  ],
  ["registration", "a 34-byte dust_public_key", setField("registration", ["dust_public_key"], fill(0x56, 34))],
  ["registration", "a dust_public_key of text", setField("registration", ["dust_public_key"], "x")],
  ["registration", "the old mapping's UTXO", setField("registration", ["utxo_tx_hash"], fill(0x57))],
  ["mappingOld", "a utxo_index of 2^16", setField("mappingOld", ["utxo_index"], 65_536)],
  ["mappingOld", "a 31-byte utxo_tx_hash", setField("mappingOld", ["utxo_tx_hash"], fill(0x57, 31))],
  ["mappingOld", "both UTXO shapes", setField("mappingOld", ["utxo_id"], { tx_hash: fill(0x57), index: 3 })],
  [
    "mappingOld",
    "a 30-byte cardano_reward_address",
    setField("mappingOld", ["cardano_reward_address"], fill(0x55, 30)),
  ],
  ["mappingOld", "a 34-byte dust_public_key", setField("mappingOld", ["dust_public_key"], fill(0x56, 34))],
  ["mappingNew", "a utxo_id.index of 2^16", setField("mappingNew", ["utxo_id", "index"], 65_536)],
  ["mappingNew", "a 33-byte utxo_id.tx_hash", setField("mappingNew", ["utxo_id", "tx_hash"], fill(0x57, 33))],
  ["mappingNew", "no UTXO", setField("mappingNew", ["utxo_id"], undefined)],
  ["authorities", "a weight of 2^64", setField("authorities", ["authority_set", 0, 1], 2n ** 64n)],
  ["authorities", "a 31-byte key", setField("authorities", ["authority_set", 1, 0], fill(0x67, 31))],
  ["authorities", "an authority of three items", setField("authorities", ["authority_set", 0, 2], 3n)],
  ["authorities", "an authority of one item", setField("authorities", ["authority_set", 0, 1], undefined)],
  ["session", "a session_index of 2^32", setField("session", ["session_index"], 2 ** 32)],
  ["txApplied", "a 31-byte tx_hash", setField("txApplied", ["tx_hash"], fill(0x77, 31))],
  ["txPartial", "a 33-byte tx_hash", setField("txPartial", ["tx_hash"], fill(0x78, 33))],
  ["unshielded", "a value of 2^128", setField("unshielded", ["created", 0, "value"], 2n ** 128n)],
  ["unshielded", "a negative value", setField("unshielded", ["spent", 0, "value"], -1n)],
  ["unshielded", "an output_no of 2^32", setField("unshielded", ["created", 1, "output_no"], 2 ** 32)],
  ["unshielded", "a 31-byte address", setField("unshielded", ["spent", 0, "address"], fill(0x80, 31))],
  ["unshielded", "a 31-byte token_type", setField("unshielded", ["spent", 0, "token_type"], fill(0x81, 31))],
  ["unshielded", "a 31-byte intent_hash", setField("unshielded", ["created", 0, "intent_hash"], fill(0x92, 31))],
];

/** The generated changes that give the table's other protocol shape: accepted, not refused. */
const ANOTHER_SHAPE = new Set(["cnightNew: header without utxo_offset"]);

/** The phases each valid event must not be in, with and without an index: the phase alone decides. */
function otherPhases(base: ChainEvent): Phase[] {
  const all: Phase[] = [
    UNDER(0),
    INITIALIZATION,
    FINALIZATION,
    { phase: "initialization", extrinsicIndex: 2 },
    { phase: "finalization", extrinsicIndex: 2 },
  ];
  return all.filter((phase) => phase.phase !== base.phase);
}

describe("the shape matchers: each protocol shape gives its row", () => {
  it("System::ExtrinsicSuccess and ExtrinsicFailed: class and pays_fee mapped, weights as text, error as JSON", () => {
    expect(extrinsicRowOf(VALID.success)).toEqual({
      eventIndex: 4,
      extrinsicIndex: 2,
      class: "mandatory",
      paysFee: true,
      refTime: "185012000",
      proofSize: "1493",
      error: null,
    });
    expect(extrinsicRowOf(VALID.failed)).toEqual({
      eventIndex: 4,
      extrinsicIndex: 2,
      class: "operational",
      paysFee: false,
      refTime: "1",
      proofSize: "2",
      error: '{"Module":{"error":"0x03000000","index":5}}',
    });
    const normal = setField("success", ["dispatch_info", "class"], "Normal");
    expect(extrinsicRowOf(normal)?.class).toBe("normal");
    // A unit DispatchError (Mainnet 508,884) and the largest weights.
    const unit = setField("failed", ["dispatch_error"], "BadOrigin");
    expect(extrinsicRowOf(unit)?.error).toBe('"BadOrigin"');
    const largest = withFields(VALID.success, { dispatch_info: info(2n ** 64n - 1n, 0n, "Normal", "Yes") });
    expect(extrinsicRowOf(largest)).toMatchObject({ refTime: "18446744073709551615", proofSize: "0" });
  });

  it("Midnight::ContractCall, ContractMaintain and ContractDeploy: the kind by name, the address untagged", () => {
    expect(contractActionRowOf(VALID.contractCall)).toEqual({
      eventIndex: 4,
      phaseIndex: 2,
      txHash: fill(0x11),
      kind: "call",
      contractAddress: ADDRESS,
    });
    for (const [name, kind] of [
      ["ContractMaintain", "maintain"],
      ["ContractDeploy", "deploy"],
    ] as const) {
      expect(contractActionRowOf(event("Midnight", name, VALID.contractCall.fields))?.kind).toBe(kind);
    }
    expect(contractAddressOf(CONTRACT)).toEqual(ADDRESS);
    expect(CONTRACT_ADDRESS_TAG).toHaveLength(30);
  });

  it("MidnightSystem::SystemTransactionApplied: the hash and the body, of any length", () => {
    expect(systemTransactionRowOf(VALID.systemApplied)).toEqual({
      eventIndex: 4,
      phaseIndex: 2,
      txHash: fill(0x33),
      body: Uint8Array.of(9, 9),
    });
    const empty = setField("systemApplied", ["serialized_system_transaction"], new Uint8Array(0));
    expect(systemTransactionRowOf(empty)?.body).toEqual(new Uint8Array(0));
  });

  it("CNightObservation::SystemTransactionApplied: both header shapes; an absent utxo_offset is null, never 0", () => {
    expect(cnightTransactionRowOf(VALID.cnightOld)).toEqual({
      eventIndex: 4,
      phaseIndex: 2,
      txHash: fill(0x45),
      cardanoBlockHash: fill(0x44),
      cardanoTxIndex: 12,
      utxoOffset: null,
    });
    expect(cnightTransactionRowOf(VALID.cnightNew)).toMatchObject({ cardanoTxIndex: 2, utxoOffset: 110 });
    expect(cnightTransactionRowOf(setField("cnightNew", ["header", "utxo_offset"], 0))?.utxoOffset).toBe(0);
    const largest = setField("cnightNew", ["header", "utxo_offset"], 4_294_967_295);
    expect(
      cnightTransactionRowOf(
        withFields(
          largest,
          changed(largest.fields, ["header", "tx_index_in_block"], () => 4_294_967_295),
        ),
      ),
    ).toMatchObject({
      cardanoTxIndex: 4_294_967_295,
      utxoOffset: 4_294_967_295,
    });
  });

  it("CNightObservation's registrations and mappings: both UTXO shapes; no UTXO for a registration", () => {
    expect(cnightObservationRowOf(VALID.registration)).toEqual({
      eventIndex: 4,
      phaseIndex: 2,
      kind: "registration",
      dustPublicKey: fill(0x56, 33),
      cardanoRewardAddress: fill(0x55, 29),
      utxoTxHash: null,
      utxoIndex: null,
    });
    expect(cnightObservationRowOf(event("CNightObservation", "Deregistration", VALID.registration.fields))?.kind).toBe(
      "deregistration",
    );
    expect(cnightObservationRowOf(VALID.mappingOld)).toMatchObject({
      kind: "mapping-added",
      utxoTxHash: fill(0x57),
      utxoIndex: 3,
    });
    expect(cnightObservationRowOf(VALID.mappingNew)).toMatchObject({
      kind: "mapping-removed",
      utxoTxHash: fill(0x57),
      utxoIndex: 65_535,
    });
    // BoundedVec<u8, 33>: any length up to 33.
    for (const length of [0, 32, 33]) {
      expect(
        cnightObservationRowOf(setField("registration", ["dust_public_key"], fill(0x56, length)))?.dustPublicKey,
      ).toHaveLength(length);
    }
  });

  it("Grandpa::NewAuthorities and Session::NewSession", () => {
    expect(authoritySetRowOf(VALID.authorities)).toEqual({
      eventIndex: 4,
      authorities: [fill(0x66), fill(0x67)],
      weights: ["1", "18446744073709551615"],
    });
    expect(authoritySetRowOf(setField("authorities", ["authority_set"], []))).toEqual({
      eventIndex: 4,
      authorities: [],
      weights: [],
    });
    expect(sessionRowOf(VALID.session)).toEqual({ eventIndex: 4, sessionIndex: 7 });
    expect(sessionRowOf(setField("session", ["session_index"], 4_294_967_295))?.sessionIndex).toBe(4_294_967_295);
  });

  it("Midnight::TxApplied, TxPartialSuccess and UnshieldedTokens: their values, which are not stored as events", () => {
    expect(txOutcomeOf(VALID.txApplied)).toEqual({
      eventIndex: 4,
      phaseIndex: 2,
      txHash: fill(0x77),
      outcome: "success",
    });
    expect(txOutcomeOf(VALID.txPartial)).toEqual({
      eventIndex: 4,
      phaseIndex: 2,
      txHash: fill(0x78),
      outcome: "partial",
    });
    expect(unshieldedTokensOf(VALID.unshielded)).toEqual({
      eventIndex: 4,
      phaseIndex: 2,
      spent: [{ address: fill(0x80), tokenType: fill(0x81), intentHash: fill(0x82), value: 1n, outputNo: 0 }],
      created: [
        {
          address: fill(0x90),
          tokenType: fill(0x91),
          intentHash: fill(0x92),
          value: 2n ** 128n - 1n,
          outputNo: 4_294_967_295,
        },
        { address: fill(0xa0), tokenType: fill(0xa1), intentHash: fill(0xa2), value: 0n, outputNo: 1 },
      ],
    });
    expect(unshieldedTokensOf(setField("unshielded", ["spent"], []))?.spent).toEqual([]);
  });
});

describe("the shape matchers: every other shape is refused, and goes to other_events", () => {
  for (const name of NAMES) {
    const base = VALID[name];
    const match = MATCHER[name];

    it(`${name}: refused in another phase, with a topic, as another pallet's event or another name`, () => {
      expect(match(base)).not.toBeNull();
      for (const phase of otherPhases(base)) {
        expect(match(event(base.pallet, base.name, base.fields, phase)), phase.phase).toBeNull();
        expect(routeChainEvent(event(base.pallet, base.name, base.fields, phase)).table).toBe("other_events");
      }
      const topic = event(base.pallet, base.name, base.fields, base, [fill(0xaa)]);
      expect(match(topic)).toBeNull();
      expect(routeChainEvent(topic).table).toBe("other_events");
      expect(match(event("Remark", base.name, base.fields, base))).toBeNull();
      expect(match(event(base.pallet, `${base.name}V2`, base.fields, base))).toBeNull();
    });

    it(`${name}: refused with any field added, removed or of another kind, at any depth`, () => {
      const changes = generatedChanges(base.fields);
      expect(changes.length).toBeGreaterThan(2);
      for (const [what, fields] of changes) {
        if (ANOTHER_SHAPE.has(`${name}: ${what}`)) {
          expect(match(withFields(base, fields)), what).not.toBeNull();
          continue;
        }
        expect(match(withFields(base, fields)), what).toBeNull();
        expect(routeChainEvent(withFields(base, fields)).table, what).toBe("other_events");
      }
    });
  }

  it.each(WRITTEN)("%s: refused with %s", (name, _what, changedEvent) => {
    expect(MATCHER[name](VALID[name])).not.toBeNull();
    expect(MATCHER[name](changedEvent)).toBeNull();
    expect(routeChainEvent(changedEvent).table).toBe("other_events");
  });

  it("refuses fields that are no struct, and a matcher refuses every other table's events", () => {
    for (const name of NAMES) {
      const base = VALID[name];
      for (const fields of [[], Uint8Array.of(1), 1, 1n, "x"] as ScaleValue[]) {
        expect(MATCHER[name](withFields(base, fields))).toBeNull();
      }
      for (const other of NAMES) {
        if (MATCHER[other] !== MATCHER[name]) expect(MATCHER[name](VALID[other]), `${name} given ${other}`).toBeNull();
      }
    }
  });
});

describe("routing an event", () => {
  it("sends each typed event of the protocol's shape to its table with the matcher's row", () => {
    const expected: [Name, string][] = [
      ["success", "extrinsics"],
      ["failed", "extrinsics"],
      ["contractCall", "contract_actions"],
      ["systemApplied", "system_transactions"],
      ["cnightOld", "cnight_transactions"],
      ["cnightNew", "cnight_transactions"],
      ["registration", "cnight_observations"],
      ["mappingOld", "cnight_observations"],
      ["mappingNew", "cnight_observations"],
      ["authorities", "authority_sets"],
      ["session", "sessions"],
    ];
    for (const [name, table] of expected) {
      expect(routeChainEvent(VALID[name])).toEqual({ table, row: MATCHER[name](VALID[name]) });
    }
  });

  it("stores the three outcome events of the protocol's shape nowhere, and any other shape in other_events", () => {
    for (const name of ["txApplied", "txPartial", "unshielded"] as const) {
      expect(routeChainEvent(VALID[name])).toEqual({ table: null });
      expect(routeChainEvent(withFields(VALID[name], { ...(VALID[name].fields as object), extra: 0 }))).toEqual({
        table: "other_events",
      });
    }
  });

  it("sends an event of a name no table takes to other_events, whatever its fields", () => {
    for (const unknown of [
      event("System", "Remarked", { sender: fill(1), hash: fill(2) }),
      event("CNightObservation", "DustReapplyStarted", [], INITIALIZATION),
      event("MultiBlockMigrations", "MigrationSkipped", { index: 0 }),
      event("Midnight", "PayoutMinted", VALID.txApplied.fields),
      event("MidnightSystem", "TxApplied", VALID.txApplied.fields),
    ]) {
      expect(routeChainEvent(unknown)).toEqual({ table: "other_events" });
    }
  });

  it("lists each typed table's events and the three not stored, each name once", () => {
    const typed = Object.values(TYPED_EVENTS).flat();
    expect(typed).toHaveLength(13);
    expect(new Set([...typed, ...NOT_STORED_EVENTS]).size).toBe(16);
    expect(NOT_STORED_EVENTS).toEqual([
      "Midnight::TxApplied",
      "Midnight::TxPartialSuccess",
      "Midnight::UnshieldedTokens",
    ]);
    for (const name of NAMES) {
      const full = `${VALID[name].pallet}::${VALID[name].name}`;
      expect(typed.includes(full) || NOT_STORED_EVENTS.includes(full), full).toBe(true);
    }
  });
});
