import { describe, expect, it } from "vitest";
import { decodeExtrinsics } from "../../src/backbone/core-block-fetch/extrinsics.js";
import { readRuntimeMetadata, readTypeRegistry } from "../../src/backbone/core-block-fetch/metadata.js";
import { ScaleReader } from "../../src/backbone/core-block-fetch/scale.js";
import { decodeChainEvents } from "../../src/backbone/core-chain-events/events.js";
import { canonicalJson, type ScaleValue, ValueReader } from "../../src/backbone/core-chain-events/scale-value.js";
import {
  editChainEvents,
  editRuntimeMetadata,
  encodeChainEvents,
  encodeScaleValue,
  type EventRecordSpec,
  field,
  readTapeEvents,
  type TapeRecord,
  TransformError,
} from "../../tools/tape/index.js";
import {
  ev,
  eventsRead,
  eventsRuntime,
  eventsValue,
  finalizedWithEvents,
  moduleError,
  Registry,
  RUNTIME_2_0,
  V2_0,
} from "../backbone/events-fixtures.js";
import {
  branchOf,
  chainOf,
  compact,
  content,
  FINALIZED,
  hex,
  MAINNET_PALLETS,
  metadataOf,
  runtimeVersion,
  subscriptions,
} from "../backbone/fetch-fixtures.js";
import { MANIFEST, tapeTest } from "./real/real-tapes.js";

/**
 * The chain events of a tape, decoded and re-encoded with the tape's runtime metadata, and the transform that gives
 * recorded blocks other events (`tools/tape/chain-events.ts`):
 *
 * - **values**: every type kind of a registry encodes to the bytes the decoder reads back as the same value, with
 *   known SCALE bytes for integers, compacts and strings; every value of the wrong form is refused with its path;
 * - **events**: a `System::Events` value of every event of the test runtime re-encodes byte for byte; records the
 *   runtime cannot hold are refused;
 * - **reading a tape**: blocks by height, each decoded with its runtime; a block whose parent's runtime the tape lacks
 *   is read from the version the others confirmed;
 * - **runtime edits**: types added of every kind, events added and given other fields; a replaced type reached from a
 *   call, an error, storage, a constant, the extrinsic or the runtime type is refused; every other byte is kept;
 * - **the transform**: only the selected blocks' `System::Events` answers and, with a type edit, the runtime's
 *   `state_getMetadata` answers change; edits that would change an unselected block are refused;
 * - **on the recorded tapes** (skipped by name without `UMBRADB_TAPES`): every block's events re-encode to the
 *   recorded bytes; a runtime edit leaves every block's extrinsics and events as they decode; an edit of one real block
 *   changes that block only.
 */

const fill = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);

/** `fn`'s `TransformError`, which it must throw. */
function refusal(fn: () => unknown): TransformError {
  try {
    fn();
  } catch (error) {
    if (error instanceof TransformError) return error;
    throw error;
  }
  throw new Error("no refusal");
}

async function refusalOf(promise: Promise<unknown>): Promise<TransformError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TransformError) return error;
    throw error;
  }
  throw new Error("no refusal");
}

// ── a registry of every type kind ───────────────────────────────────────────────────────────────────────────────

const t = new Registry();
const T = (() => {
  const u8 = t.primitive("u8");
  const u16 = t.primitive("u16");
  const u32 = t.primitive("u32");
  const u64 = t.primitive("u64");
  const str = t.primitive("str");
  const bool = t.primitive("bool");
  const i32 = t.primitive("i32");
  const order = t.composite(["Lsb0"], []);
  return {
    bool,
    char: t.primitive("char"),
    str,
    u8,
    u16,
    u32,
    u64,
    u128: t.primitive("u128"),
    u256: t.add([], [5, 8]),
    i8: t.primitive("i8"),
    i16: t.primitive("i16"),
    i32,
    i64: t.primitive("i64"),
    i128: t.primitive("i128"),
    i256: t.add([], [5, 14]),
    compactU64: t.compactOf(u64),
    compactU32: t.compactOf(u32),
    compactWrapped: t.compactOf(t.composite(["Wrapped"], [[null, t.composite(["Inner"], [[null, u64]])]])),
    compactSigned: t.compactOf(i32),
    compactText: t.compactOf(str),
    compactList: t.compactOf(t.sequence(u8)),
    bytes: t.sequence(u8),
    list: t.sequence(u16),
    array4: t.array(4, u8),
    arrayU32: t.array(2, u32),
    tuple: t.tuple([u8, str]),
    named: t.composite(
      ["Named"],
      [
        ["a", u8],
        ["b", str],
      ],
    ),
    newtype: t.composite(["Newtype"], [[null, u32]]),
    pair: t.composite(
      ["Pair"],
      [
        [null, u8],
        [null, u8],
      ],
    ),
    empty: t.composite(["Empty"], []),
    variant: t.variant(
      ["Choice"],
      [
        { name: "Unit", index: 0 },
        { name: "Named", index: 3, fields: [["x", u8]] },
        { name: "Wrapped", index: 5, fields: [[null, u32]] },
      ],
    ),
    bitsU8: t.bits(u8, order),
    bitsU32: t.bits(u32, order),
    bitsBool: t.bits(bool, order),
    bitsStruct: t.bits(order, order),
    dangling: t.sequence(9_999),
  };
})();
const TYPES = readTypeRegistry(new ScaleReader(Uint8Array.from(t.bytes()), "the test registry"));

/** `value` encoded as `id`, read back by the decoder: the same value, every byte read. */
function roundTrip(id: number, value: ScaleValue): Uint8Array {
  const bytes = encodeScaleValue(TYPES, id, value);
  const r = new ScaleReader(bytes, "the encoded value");
  expect(canonicalJson(new ValueReader(TYPES).value(r, id))).toBe(canonicalJson(value));
  expect(r.remaining).toBe(0);
  return bytes;
}

describe("values: encodeScaleValue is the decoder's inverse", () => {
  it("encodes every type kind to bytes the decoder reads back as the same value", () => {
    const cases: readonly (readonly [number, ScaleValue])[] = [
      [T.bool, true],
      [T.bool, false],
      [T.char, "é"],
      [T.char, "\u{1f600}"],
      [T.str, ""],
      [T.str, "héllo"],
      [T.u8, 255],
      [T.u16, 65_535],
      [T.u32, 4_294_967_295],
      [T.u64, 2n ** 64n - 1n],
      [T.u128, 2n ** 128n - 1n],
      [T.u256, 2n ** 256n - 1n],
      [T.i8, -128],
      [T.i16, -32_768],
      [T.i32, 2_147_483_647],
      [T.i64, -(2n ** 63n)],
      [T.i128, 2n ** 127n - 1n],
      [T.i256, -(2n ** 255n)],
      [T.compactU64, 0n],
      [T.compactU64, 2n ** 64n - 1n],
      [T.compactU32, 4_294_967_295],
      [T.compactWrapped, 1n << 40n],
      [T.bytes, new Uint8Array([1, 2, 3])],
      [T.bytes, new Uint8Array(0)],
      [T.list, [1, 65_535]],
      [T.array4, new Uint8Array([9, 8, 7, 6])],
      [T.arrayU32, [1, 2]],
      [T.tuple, [7, "x"]],
      [T.named, { a: 1, b: "two" }],
      [T.newtype, 42],
      [T.pair, [1, 2]],
      [T.empty, []],
      [T.variant, "Unit"],
      [T.variant, { Named: { x: 7 } }],
      [T.variant, { Wrapped: 9 }],
      [T.bitsU8, { bits: 9, data: new Uint8Array([0xff, 0x01]) }],
      [T.bitsU32, { bits: 33, data: new Uint8Array(8) }],
    ];
    for (const [id, value] of cases) roundTrip(id, value);
  });

  it("writes SCALE's own bytes: little-endian integers, two's complement, compact modes, UTF-8 strings", () => {
    expect([...roundTrip(T.u16, 0x1234)]).toEqual([0x34, 0x12]);
    expect([...roundTrip(T.i8, -1)]).toEqual([0xff]);
    expect([...roundTrip(T.i16, -2)]).toEqual([0xfe, 0xff]);
    expect([...roundTrip(T.compactU64, 63n)]).toEqual([0xfc]);
    expect([...roundTrip(T.compactU64, 64n)]).toEqual([0x01, 0x01]);
    expect([...roundTrip(T.compactU64, (1n << 30n) - 1n)]).toEqual([0xfe, 0xff, 0xff, 0xff]);
    expect([...roundTrip(T.compactU64, 1n << 30n)]).toEqual([0x03, 0x00, 0x00, 0x00, 0x40]);
    expect([...roundTrip(T.compactU64, 1n << 32n)]).toEqual([0x07, 0x00, 0x00, 0x00, 0x00, 0x01]);
    expect([...roundTrip(T.str, "é")]).toEqual([0x08, 0xc3, 0xa9]);
    expect([...roundTrip(T.char, "A")]).toEqual([0x41, 0, 0, 0]);
    expect([...roundTrip(T.variant, { Named: { x: 7 } })]).toEqual([3, 7]);
    expect([...roundTrip(T.bytes, new Uint8Array([5]))]).toEqual([0x04, 5]);
    expect([...roundTrip(T.array4, new Uint8Array([1, 2, 3, 4]))]).toEqual([1, 2, 3, 4]);
    expect([...roundTrip(T.bitsU8, { bits: 3, data: new Uint8Array([5]) })]).toEqual([0x0c, 5]);
  });

  it("refuses every value of another form, naming the path", () => {
    const cases: readonly (readonly [number, ScaleValue, string])[] = [
      [T.bool, 1, "is not a bool"],
      [T.char, "ab", "not one Unicode scalar value"],
      [T.char, "", "not one Unicode scalar value"],
      [T.char, "\ud800", "not one Unicode scalar value"],
      [T.char, "\udfff", "not one Unicode scalar value"],
      [T.char, 65, "not one Unicode scalar value"],
      [T.str, 5, "is not a string"],
      [T.u8, 256, "is 256, outside u8"],
      [T.u8, -1, "is -1, outside u8"],
      [T.u8, 1.5, "is not an integer number"],
      [T.u8, 1n, "is not an integer number"],
      [T.u64, 5, "is not a bigint"],
      [T.u64, 2n ** 64n, "outside u64"],
      [T.u64, -1n, "outside u64"],
      [T.i8, -129, "outside i8"],
      [T.i8, 128, "outside i8"],
      [T.i256, 2n ** 255n, "outside i256"],
      [T.compactU64, -1n, "outside its compact"],
      [T.compactU64, 2n ** 64n, "outside its compact"],
      [T.compactU32, 4_294_967_296, "outside its compact"],
      [T.compactU32, 1n, "is not an integer number"],
      [T.compactSigned, 1, "a compact of no unsigned integer"],
      [T.compactText, 1, "a compact of no unsigned integer"],
      [T.compactList, 1, "a compact of no unsigned integer"],
      [T.bytes, [1, 2], "is not bytes"],
      [T.list, new Uint8Array(2), "is not a list"],
      [T.array4, new Uint8Array(3), "has 3 items, where the array has 4"],
      [T.arrayU32, [1], "has 1 items, where the array has 2"],
      [T.tuple, [1], "is not a list of 2"],
      [T.tuple, "x", "is not a list of 2"],
      [T.named, { a: 1 }, "has the fields a, where the type has a, b"],
      [T.named, { a: 1, b: "x", c: 2 }, "has the fields a, b, c"],
      [T.named, { a: 1, c: "x" }, "has the fields a, c"],
      [T.named, [1, "x"], "has the fields of no struct"],
      [T.pair, [1], "is not a list of 2"],
      [T.variant, "Nope", "is not a variant of Unit, Named, Wrapped"],
      [T.variant, 5, "is not a variant of"],
      [T.variant, { Named: { x: 1 }, Unit: [] }, "is not a variant of"],
      [T.variant, { Unit: [] }, "gives the variant Unit fields, where it has 0"],
      [T.variant, "Named", "gives the variant Named no fields, where it has 1"],
      [T.bitsU8, { bits: 9, data: new Uint8Array(1) }, "has 1 bytes for 9 bits"],
      [T.bitsU8, { bits: 1 }, "is not a bit sequence"],
      [T.bitsU8, { bits: -1, data: new Uint8Array(0) }, "is not a bit sequence"],
      [T.bitsU8, { bits: 1.5, data: new Uint8Array(1) }, "is not a bit sequence"],
      [T.bitsU8, { bits: 1, data: [1] }, "is not a bit sequence"],
      [T.bitsU8, { bits: 1, data: new Uint8Array(1), more: 1 }, "is not a bit sequence"],
      [T.bitsU8, "x", "is not a bit sequence"],
      [T.bitsBool, { bits: 1, data: new Uint8Array(1) }, "no u8, u16, u32 or u64 store"],
      [T.bitsStruct, { bits: 1, data: new Uint8Array(1) }, "no u8, u16, u32 or u64 store"],
      [T.dangling, [], "is of the type 9999, which the registry lacks"],
      [9_998, 1, "is of the type 9998, which the registry lacks"],
    ];
    for (const [id, value, says] of cases) {
      const error = refusal(() => encodeScaleValue(TYPES, id, value));
      expect([error.reason, error.message]).toEqual(["bad-events", expect.stringContaining(says)]);
    }
    expect(refusal(() => encodeScaleValue(TYPES, T.named, { a: 1, b: 2 })).message).toContain("the value at value.b");
    expect(refusal(() => encodeScaleValue(TYPES, T.list, [1, "x"])).message).toContain("the value at value[1]");
    expect(refusal(() => encodeScaleValue(TYPES, T.variant, { Named: { x: "y" } })).message).toContain("value.Named.x");
  });
});

// ── the test runtime's events ───────────────────────────────────────────────────────────────────────────────────

const VIEW = readRuntimeMetadata(RUNTIME_2_0.metadata);

/** A `System::Events` value with every event of the test runtime, in every phase. */
const ALL_EVENTS = eventsValue([
  ev.newSession("initialization", 7),
  ev.success(0, [...compact(5n), ...compact(6n), 1, 1]),
  ev.failed(1, moduleError(5, [1, 2, 3, 4])),
  ev.failed(1, [2]),
  ev.codeUpdated(1),
  ev.remarked(2, fill(1), fill(2), [fill(3), fill(4)]),
  ev.txApplied(2, fill(5)),
  ev.txPartial(2, fill(6)),
  ev.contractCall(2, fill(7), fill(8, 62)),
  ev.payout(2, 2n ** 128n - 1n, fill(9, 3)),
  ev.systemApplied(3, fill(10), fill(11, 100)),
  ev.cnightApplied(3, fill(12)),
  ev.newAuthorities("finalization", [
    [fill(13), 1n],
    [fill(14), 2n ** 64n - 1n],
  ]),
]);

describe("events: encodeChainEvents is decodeChainEvents' inverse", () => {
  it("re-encodes a System::Events value of every event and phase byte for byte", () => {
    const events = decodeChainEvents(VIEW, ALL_EVENTS, 5n);
    expect(events).toHaveLength(13);
    expect(encodeChainEvents(VIEW, events)).toEqual(ALL_EVENTS);
    expect(encodeChainEvents(VIEW, [])).toEqual(Uint8Array.of(0));
  });

  it("refuses records the runtime cannot hold", () => {
    const [success] = decodeChainEvents(VIEW, eventsValue([ev.success(0)]), 5n) as readonly EventRecordSpec[];
    const one = success as EventRecordSpec;
    const cases: readonly (readonly [Partial<EventRecordSpec>, string])[] = [
      [{ pallet: "Nope" }, "event 0 (Nope::ExtrinsicSuccess): the runtime has no such event"],
      [{ name: "Nope" }, "event 0 (System::Nope): the runtime has no such event"],
      [{ pallet: "Timestamp" }, "the runtime has no such event"],
      [{ extrinsicIndex: null }, "the phase apply-extrinsic with the index null"],
      [{ extrinsicIndex: -1 }, "the phase apply-extrinsic with the index -1"],
      [{ extrinsicIndex: 2 ** 32 }, "with the index 4294967296"],
      [{ extrinsicIndex: 1.5 }, "with the index 1.5"],
      [{ phase: "initialization" }, "the phase initialization with the index 0"],
      [{ phase: "finalization", extrinsicIndex: 3 }, "the phase finalization with the index 3"],
      [{ fields: { dispatch_info: 1 } }, "the value at event 0 (System::ExtrinsicSuccess).fields.dispatch_info"],
      [{ topics: [fill(1, 31)] }, "has 31 items, where the array has 32"],
    ];
    for (const [change, says] of cases) {
      const error = refusal(() => encodeChainEvents(VIEW, [{ ...one, ...change }]));
      expect([error.reason, error.message]).toEqual(["bad-events", expect.stringContaining(says)]);
    }
  });

  it("refuses a runtime whose System::Events is not a list of records, or that lacks a phase", () => {
    const noEvents = readRuntimeMetadata(eventsRuntime(1, { ...V2_0, noEventsEntry: true }).metadata);
    expect(refusal(() => encodeChainEvents(noEvents, [])).message).toContain(
      "is not a list of { phase, event, topics }",
    );
    const noFinalization = readRuntimeMetadata(layoutMetadata().bytes);
    const record: EventRecordSpec = {
      phase: "finalization",
      extrinsicIndex: null,
      pallet: "Test",
      name: "Paid",
      fields: { amount: 1n },
      topics: [],
    };
    expect(refusal(() => encodeChainEvents(noFinalization, [record])).message).toContain(
      "event 0 (Test::Paid): the runtime has no phase finalization",
    );
  });
});

// ── a runtime with every part of the metadata ───────────────────────────────────────────────────────────────────

/** Version 14 metadata whose every part names a type (storage maps, calls, events, constants, errors, extensions). */
function layoutMetadata() {
  const text = (value: string): number[] => [...compact(Buffer.byteLength(value)), ...Buffer.from(value)];
  const r = new Registry();
  const u8 = r.primitive("u8");
  const u32 = r.primitive("u32");
  const u64 = r.primitive("u64");
  const h256 = r.array(32, u8);
  const order = r.composite(["Lsb0"], []);
  const ids = {
    callArg: r.composite(["CallArg"], [["value", u32]]),
    stored: r.composite(
      ["Stored"],
      [
        ["value", u64],
        ["pair", r.tuple([u32, u64])],
        ["flags", r.bits(u8, order)],
      ],
    ),
    storedKey: r.composite(["StoredKey"], [[null, h256]]),
    constant: r.composite(["Limit"], [["limit", u32]]),
    error: r.variant(["Error"], [{ name: "Bad", index: 0 }]),
    extension: r.composite(["CheckNonce"], [[null, u32]]),
    additional: r.composite(["Additional"], [[null, u64]]),
    extrinsic: r.composite(["UncheckedExtrinsic"], []),
    runtime: r.composite(["Runtime"], []),
    payload: r.composite(["Payload"], [["amount", u64]]),
    u64,
    u32,
  };
  const testEvent = r.variant(
    ["Event"],
    [
      { name: "Paid", index: 0, fields: [[null, ids.payload]] },
      { name: "Called", index: 4, fields: [["arg", ids.callArg]] },
    ],
  );
  const runtimeEvent = r.variant(["RuntimeEvent"], [{ name: "Test", index: 7, fields: [[null, testEvent]] }]);
  const phase = r.variant(
    ["Phase"],
    [
      { name: "ApplyExtrinsic", index: 0, fields: [[null, u32]] },
      { name: "Initialization", index: 2 },
    ],
  );
  const eventRecord = r.composite(
    ["EventRecord"],
    [
      ["phase", phase],
      ["event", runtimeEvent],
      ["topics", r.sequence(h256)],
    ],
  );
  const records = r.sequence(eventRecord);
  const call = r.variant(["Call"], [{ name: "go", index: 0, fields: [["arg", ids.callArg]] }]);
  // One more type, written here: a generic type (a type parameter) with a field that has a type name.
  const generic = readTypeRegistry(new ScaleReader(Uint8Array.from(r.bytes()), "the registry")).size;
  const registry = r.bytes();
  const genericType = [
    ...compact(generic),
    ...[...compact(1), ...text("Generic")],
    ...[...compact(1), ...text("T"), 1, ...compact(u32)],
    ...[0, ...compact(1), 1, ...text("inner"), ...compact(u32), 1, ...text("T"), ...compact(0)],
    ...compact(0),
  ];
  const bytes = Uint8Array.from([
    ...[0x6d, 0x65, 0x74, 0x61, 14],
    ...compact(generic + 1),
    ...registry.slice(compact(generic).length),
    ...genericType,
    ...compact(2),
    // System: Events (plain) and Account (a map), no calls or events.
    ...text("System"),
    1,
    ...text("System"),
    ...compact(2),
    ...[...text("Events"), 1, 0, ...compact(records), ...compact(1), 0, ...compact(0)],
    ...[...text("Account"), 0, 1, ...compact(2), 0, 1, ...compact(ids.storedKey), ...compact(ids.stored)],
    ...[...compact(0), ...compact(1), ...text("An account.")],
    0,
    0,
    ...compact(0),
    0,
    0,
    // Test: calls, events, a constant and errors.
    ...text("Test"),
    0,
    ...[1, ...compact(call)],
    ...[1, ...compact(testEvent)],
    ...compact(1),
    ...[...text("Limit"), ...compact(ids.constant), ...compact(4), 1, 0, 0, 0, ...compact(0)],
    ...[1, ...compact(ids.error)],
    7,
    // The extrinsic with one signed extension, then the runtime type.
    ...compact(ids.extrinsic),
    4,
    ...compact(1),
    ...[...text("CheckNonce"), ...compact(ids.extension), ...compact(ids.additional)],
    ...compact(ids.runtime),
  ]);
  return { bytes, ids: { ...ids, generic }, testEvent, records };
}

/** The offset where the type registry of `bytes` ends: read independently of the code under test. */
function registryEnd(bytes: Uint8Array): number {
  const r = new ScaleReader(bytes, "metadata");
  r.bytes(5);
  readTypeRegistry(r);
  return r.offset;
}

describe("runtime edits: editRuntimeMetadata", () => {
  const { bytes, ids, testEvent } = layoutMetadata();
  const before = readRuntimeMetadata(bytes);

  it("adds types of every kind and events, keeps every other byte, and the edited metadata reads back", () => {
    const added: Record<string, number> = {};
    const out = editRuntimeMetadata(bytes, (editor) => {
      added.composite = editor.add({ kind: "composite", fields: [field("refund", ids.u64), field(null, ids.u32)] }, [
        "Refund",
      ]);
      added.variant = editor.add({
        kind: "variant",
        variants: [{ name: "A", index: 2, fields: [field(null, ids.u32)] }],
      });
      added.sequence = editor.add({ kind: "sequence", type: ids.u32 });
      added.array = editor.add({ kind: "array", length: 3, type: ids.u64 });
      added.tuple = editor.add({ kind: "tuple", types: [ids.u32, ids.u64] });
      added.primitive = editor.add({ kind: "primitive", primitive: "i128" });
      added.compact = editor.add({ kind: "compact", type: ids.u64 });
      added.bits = editor.add({ kind: "bitSequence", store: ids.u32, order: ids.runtime });
      editor.addEvent("Test", "Refunded", [field("refund", added.composite as number)]);
      editor.setEventFields("Test", "Paid", [field(null, ids.payload), field("memo", added.sequence as number)]);
      expect(editor.eventFields("Test", "Paid")).toEqual([
        field(null, ids.payload),
        field("memo", added.sequence as number),
      ]);
      editor.replace(added.primitive as number, { kind: "primitive", primitive: "u128" });
      editor.replace(ids.generic, { kind: "composite", fields: [field("inner", ids.u64)] });
    });
    const after = readRuntimeMetadata(out);
    expect(Object.values(added)).toEqual([...Array(8).keys()].map((index) => before.types.size + index));
    expect(after.types.get(added.bits as number)?.def).toEqual({
      kind: "bitSequence",
      store: ids.u32,
      order: ids.runtime,
    });
    expect(after.types.get(added.primitive as number)?.def).toEqual({ kind: "primitive", primitive: "u128" });
    expect(after.types.get(added.composite as number)?.path).toEqual(["Refund"]);
    expect(after.types.get(testEvent)?.def).toEqual({
      kind: "variant",
      variants: [
        { name: "Paid", index: 0, fields: [field(null, ids.payload), field("memo", added.sequence as number)] },
        { name: "Called", index: 4, fields: [field("arg", ids.callArg)] },
        { name: "Refunded", index: 5, fields: [field("refund", added.composite as number)] },
      ],
    });
    expect(after.types.get(ids.generic)).toEqual({
      id: ids.generic,
      path: ["Generic"],
      params: [{ name: "T", type: ids.u32 }],
      def: { kind: "composite", fields: [field("inner", ids.u64)] },
    });
    expect(before.types.get(ids.generic)?.def).toEqual({
      kind: "composite",
      fields: [{ name: "inner", type: ids.u32, typeName: "T" }],
    });
    for (const [id, type] of before.types) {
      if (id !== testEvent && id !== ids.generic) expect(after.types.get(id)).toEqual(type);
    }
    expect(after.pallets).toEqual(before.pallets);
    const tail = bytes.length - registryEnd(bytes);
    expect(out.subarray(out.length - tail)).toEqual(bytes.subarray(bytes.length - tail));
    expect(out.subarray(0, 5)).toEqual(bytes.subarray(0, 5));
  });

  it("gives back the same bytes for an edit that changes nothing", () => {
    expect(editRuntimeMetadata(bytes, () => {})).toBe(bytes);
  });

  it("replaces a type only the events reach; refuses one that anything else reaches", () => {
    const payload = editRuntimeMetadata(bytes, (editor) =>
      editor.replace(ids.payload, { kind: "composite", fields: [field("amount", ids.u32)] }),
    );
    expect(readRuntimeMetadata(payload).types.get(ids.payload)?.def).toEqual({
      kind: "composite",
      fields: [field("amount", ids.u32)],
    });
    for (const id of [
      ids.callArg,
      ids.stored,
      ids.storedKey,
      ids.constant,
      ids.error,
      ids.extension,
      ids.additional,
      ids.extrinsic,
      ids.runtime,
    ]) {
      const error = refusal(() =>
        editRuntimeMetadata(bytes, (editor) => editor.replace(id, { kind: "composite", fields: [] })),
      );
      expect([error.reason, error.message]).toEqual([
        "bad-type-edit",
        `bad-transform: the types ${id} are reached from more than the events ` +
          "(a call, an error, storage, a constant or the extrinsic): add types instead",
      ]);
    }
  });

  it("refuses an event or a type the runtime lacks, an event added twice, and a metadata version other than 14", () => {
    const cases: readonly (readonly [
      (editor: Parameters<Parameters<typeof editRuntimeMetadata>[1]>[0]) => void,
      string,
    ])[] = [
      [(editor) => editor.eventFields("System", "Paid"), "the runtime has no pallet System with events"],
      [(editor) => editor.eventFields("Nope", "Paid"), "the runtime has no pallet Nope with events"],
      [(editor) => editor.setEventFields("Test", "Nope", []), "the runtime's Test has no event Nope"],
      [(editor) => editor.addEvent("Test", "Paid", []), "the runtime's Test has an event Paid already"],
      [
        (editor) => editor.replace(9_999, { kind: "composite", fields: [] }),
        "the registry has no type 9999 to replace",
      ],
    ];
    for (const [edit, says] of cases) {
      const error = refusal(() => editRuntimeMetadata(bytes, edit));
      expect([error.reason, error.message]).toEqual(["bad-type-edit", `bad-transform: ${says}`]);
    }
    const v15 = metadataOf(MAINNET_PALLETS, 15);
    expect(refusal(() => editRuntimeMetadata(v15, () => {})).message).toBe(
      "bad-transform: the metadata is version 15; only version 14 is edited",
    );
  });

  it("adds an event at index 0 to a pallet whose events are empty", () => {
    const out = editRuntimeMetadata(bytes, (editor) => {
      editor.replace(testEvent, { kind: "variant", variants: [] });
      editor.addEvent("Test", "First", []);
    });
    expect(readRuntimeMetadata(out).types.get(testEvent)?.def).toEqual({
      kind: "variant",
      variants: [{ name: "First", index: 0, fields: [] }],
    });
  });
});

// ── a test chain on a tape ──────────────────────────────────────────────────────────────────────────────────────

const RUNTIME = RUNTIME_2_0;
const CHAIN = chainOf(3n);
const EVENTS = [
  null,
  eventsValue([ev.success(0), ev.txApplied(1, fill(1)), ev.success(1)]),
  eventsValue([ev.success(0), ev.txApplied(1, fill(2)), ev.success(1)]),
  eventsValue([ev.newSession("initialization", 4), ev.success(0)]),
];
const FORK = branchOf(CHAIN[1] as (typeof CHAIN)[number], 2n, "b")[0] as (typeof CHAIN)[number];

/** The test chain's tape: blocks 0 to 3, the metadata at block 0, the subscriptions and a notification. */
function chainTape(): TapeRecord[] {
  return [
    ...subscriptions(),
    ...CHAIN.flatMap((block, height) => finalizedWithEvents(block, RUNTIME, EVENTS[height] ?? null, height === 0)),
    { notify: FINALIZED, result: (CHAIN[3] as (typeof CHAIN)[number]).header },
  ];
}

/** `records` without the answers at `hash` that the cache would ask for. */
const sameRecords = (a: readonly TapeRecord[], b: readonly TapeRecord[]): number[] =>
  a.flatMap((record, index) => (JSON.stringify(record) === JSON.stringify(b[index]) ? [] : [index]));

describe("reading a tape: readTapeEvents", () => {
  it("gives every block with a System::Events answer, by height, decoded with its runtime", async () => {
    const blocks = await readTapeEvents(chainTape());
    expect(blocks.map((block) => [block.height, block.hash, block.specVersion, block.events === null])).toEqual(
      CHAIN.map((block) => [block.height, block.hex, RUNTIME.specVersion, block.height === 0n]),
    );
    expect(blocks[0]?.chainEvents).toEqual([]);
    expect(blocks[1]?.metadataBytes).toEqual(RUNTIME.metadata);
    expect(blocks[1]?.extrinsics).toEqual(CHAIN[1]?.extrinsics);
    expect(blocks.map((block) => block.chainEvents.map((event) => `${event.pallet}::${event.name}`))).toEqual([
      [],
      ["System::ExtrinsicSuccess", "Midnight::TxApplied", "System::ExtrinsicSuccess"],
      ["System::ExtrinsicSuccess", "Midnight::TxApplied", "System::ExtrinsicSuccess"],
      ["Session::NewSession", "System::ExtrinsicSuccess"],
    ]);
  });

  it("reads a block whose parent's runtime the tape lacks from the version the next block confirms", async () => {
    const [, one, two] = CHAIN as readonly (typeof CHAIN)[number][];
    const records = [
      ...finalizedWithEvents(one as (typeof CHAIN)[number], RUNTIME, EVENTS[1] ?? null, false),
      ...finalizedWithEvents(two as (typeof CHAIN)[number], RUNTIME, EVENTS[2] ?? null, true),
    ];
    const blocks = await readTapeEvents(records);
    expect(blocks.map((block) => [block.height, block.chainEvents.length])).toEqual([
      [1n, 3],
      [2n, 3],
    ]);
  });

  it("orders two blocks of one height by hash, keeps a call's first answer, skips what it does not use", async () => {
    const records = [
      // Another storage read at block 2's hash, before its System::Events read: not its events.
      { method: "state_getStorage", params: ["0x1234", (CHAIN[2] as (typeof CHAIN)[number]).hex], result: "0xff" },
      ...chainTape(),
      ...content(FORK, RUNTIME, false),
      eventsRead(FORK, EVENTS[2] ?? null),
      eventsRead(CHAIN[1] as (typeof CHAIN)[number], EVENTS[3] ?? null),
      { method: "chain_getBlock", params: [hex(fill(0xee))], result: null },
      { method: "state_getMetadata", params: [hex(fill(0xee))], result: null },
      { method: "chain_getBlock", params: [hex(fill(0xef))], error: { code: -32_000, message: "no block" } },
    ] as TapeRecord[];
    const blocks = await readTapeEvents(records);
    const twos = blocks.filter((block) => block.height === 2n).map((block) => block.hash);
    expect(twos).toEqual([FORK.hex, (CHAIN[2] as (typeof CHAIN)[number]).hex].sort());
    expect(blocks.find((block) => block.height === 1n)?.chainEvents).toHaveLength(3);
  });

  it("stops at a block neither of whose runtimes has its MNSV version, though a later block confirms it", async () => {
    // Blocks 1 and 2 carry the upgrade's version. Block 1's parent and own state both have runtime 2.0, so neither has
    // that version. Block 2's own state has the upgrade (a delayed upgrade), which confirms the version.
    const upgrade = eventsRuntime(RUNTIME.specVersion + 100, V2_0);
    type Block = (typeof CHAIN)[number];
    const chain = chainOf(2n, (height) => (height === 0n ? {} : { specVersion: upgrade.specVersion }));
    const [zero, one, two] = chain as [Block, Block, Block];
    const stateOf = (block: Block, runtime: typeof RUNTIME, metadata: boolean): TapeRecord[] => [
      { method: "state_getRuntimeVersion", params: [block.hex], result: runtimeVersion(runtime.specVersion) },
      ...(metadata ? [{ method: "state_getMetadata", params: [block.hex], result: hex(runtime.metadata) }] : []),
    ];
    const blockOne = finalizedWithEvents(one, RUNTIME, EVENTS[1] ?? null);
    const rest = [
      ...stateOf(one, RUNTIME, false),
      ...finalizedWithEvents(two, upgrade, EVENTS[2] ?? null),
      ...stateOf(two, upgrade, true),
    ];
    const start = finalizedWithEvents(zero, RUNTIME, null, true);
    // Without block 1, block 2 is read with the upgrade's metadata.
    const without = await readTapeEvents([...start, ...rest]);
    expect(without.map((block) => [block.height, block.specVersion])).toEqual([
      [0n, RUNTIME.specVersion],
      [2n, upgrade.specVersion],
    ]);
    expect(without[1]?.metadataBytes).toEqual(upgrade.metadata);
    await expect(readTapeEvents([...start, ...blockOne, ...rest])).rejects.toMatchObject({
      code: "metadata-mismatch",
      details: {
        height: 1n,
        specVersion: upgrade.specVersion,
        runtimeSpecVersion: RUNTIME.specVersion,
        stateSpecVersion: RUNTIME.specVersion,
      },
    });
  });

  it("throws when a block's runtime is nowhere on the tape, or its events do not decode", async () => {
    const one = CHAIN[1] as (typeof CHAIN)[number];
    await expect(readTapeEvents(finalizedWithEvents(one, RUNTIME, EVENTS[1] ?? null, false))).rejects.toThrow(
      `block 1's runtime cannot be chosen from the tape: ` +
        `the tape holds no state_getRuntimeVersion at ${hex(one.parentHash)}`,
    );
    const broken = eventsValue([[0, 0, 0, 0, 0, 99, 0]]);
    await expect(readTapeEvents(finalizedWithEvents(one, RUNTIME, broken, true))).rejects.toThrow(/pallet index 99/);
    const deferred = [
      ...finalizedWithEvents(one, RUNTIME, broken, false),
      ...finalizedWithEvents(CHAIN[2] as (typeof CHAIN)[number], RUNTIME, EVENTS[2] ?? null, true),
    ];
    await expect(readTapeEvents(deferred)).rejects.toThrow(/pallet index 99/);
  });
});

describe("the transform: editChainEvents", () => {
  const records = chainTape();
  const success = (index: number): EventRecordSpec => ({
    phase: "apply-extrinsic",
    extrinsicIndex: index,
    pallet: "System",
    name: "ExtrinsicSuccess",
    fields: { dispatch_info: { weight: { ref_time: 0n, proof_size: 0n }, class: "Normal", pays_fee: "Yes" } },
    topics: [],
  });

  it("replaces the selected block's System::Events answer only; the tape reads back with the new events", async () => {
    const topic = fill(0x44);
    const out = await editChainEvents(records, {
      blocks: [2],
      events: (block) => block.chainEvents.map((event) => ({ ...event, topics: [topic] })),
    });
    const changed = sameRecords(records, out);
    expect(changed).toHaveLength(1);
    expect(out[changed[0] as number]).toMatchObject({
      method: "state_getStorage",
      params: [expect.any(String), CHAIN[2]?.hex],
    });
    const back = await readTapeEvents(out);
    expect(back[2]?.chainEvents.map((event) => event.topics)).toEqual([[topic], [topic], [topic]]);
    expect(back[1]?.chainEvents).toEqual((await readTapeEvents(records))[1]?.chainEvents);
  });

  it("selects blocks by a test, and gives back the same tape when the records are the recorded ones", async () => {
    const out = await editChainEvents(records, {
      blocks: (block) => block.height >= 1n,
      events: (block) => block.chainEvents,
    });
    expect(out).toEqual(records);
    const one = await editChainEvents(records, { blocks: [1n, 3], events: () => [success(0)] });
    expect(sameRecords(records, one)).toHaveLength(2);
  });

  it("refuses a selection of nothing, or of a height without one block with events", async () => {
    const none = () => [];
    expect((await refusalOf(editChainEvents(records, { blocks: [], events: none }))).reason).toBe("selects-nothing");
    expect((await refusalOf(editChainEvents(records, { blocks: () => false, events: none }))).reason).toBe(
      "selects-nothing",
    );
    for (const height of [9, 0]) {
      const error = await refusalOf(editChainEvents(records, { blocks: [height], events: none }));
      expect([error.reason, error.message]).toEqual([
        "no-such-block",
        `bad-transform: the tape holds 0 blocks with events at height ${height}, not one`,
      ]);
    }
    const forked = [...records, ...content(FORK, RUNTIME, false), eventsRead(FORK, EVENTS[2] ?? null)];
    expect((await refusalOf(editChainEvents(forked, { blocks: [2], events: none }))).message).toContain(
      "the tape holds 2 blocks with events at height 2",
    );
  });

  it("refuses records the block's runtime cannot hold", async () => {
    const error = await refusalOf(
      editChainEvents(records, { blocks: [1], events: () => [{ ...success(0), name: "Nope" }] }),
    );
    expect([error.reason, error.message]).toEqual([
      "bad-events",
      "bad-transform: event 0 (System::Nope): the runtime has no such event",
    ]);
  });

  it("edits the selected blocks' runtime: its metadata answers change; the new event reads back", async () => {
    let calls = 0;
    const out = await editChainEvents(records, {
      blocks: [1, 2],
      types: (editor, specVersion) => {
        calls += 1;
        expect(specVersion).toBe(RUNTIME.specVersion);
        editor.addEvent("Midnight", "ContractAudited", [
          field("tx_hash", editor.eventFields("Midnight", "TxApplied")[0]?.type as number),
        ]);
      },
      events: (block) => [
        ...block.chainEvents,
        { ...success(1), pallet: "Midnight", name: "ContractAudited", fields: { tx_hash: { tx_hash: fill(0x55) } } },
      ],
    });
    expect(calls).toBe(1);
    const changed = sameRecords(records, out).map((index) => (out[index] as { method: string }).method);
    expect(changed).toEqual(["state_getMetadata", "state_getStorage", "state_getStorage"]);
    const back = await readTapeEvents(out);
    expect(back[1]?.chainEvents.at(-1)).toMatchObject({
      pallet: "Midnight",
      name: "ContractAudited",
      phase: "apply-extrinsic",
    });
    expect(back[3]?.chainEvents).toEqual((await readTapeEvents(records))[3]?.chainEvents);
    expect(back[3]?.metadataBytes).not.toEqual(RUNTIME.metadata);
  });

  it("keeps the metadata when the type edit changes nothing", async () => {
    const out = await editChainEvents(records, { blocks: [1], types: () => {}, events: () => [success(0)] });
    expect(sameRecords(records, out).map((index) => (out[index] as { method: string }).method)).toEqual([
      "state_getStorage",
    ]);
    // Every record not changed is the recorded one itself.
    const changed = new Set(sameRecords(records, out));
    out.forEach((record, index) => {
      if (!changed.has(index)) expect(record).toBe(records[index]);
    });
  });

  it("refuses a type edit that would change a block it does not select", async () => {
    const txHash = (editor: Parameters<NonNullable<Parameters<typeof editChainEvents>[1]["types"]>>[0]) =>
      editor.eventFields("Midnight", "TxApplied")[0]?.type as number;
    const asVec = await refusalOf(
      editChainEvents(records, {
        blocks: [1],
        types: (editor) => {
          const bytes = editor.add({ kind: "sequence", type: editor.add({ kind: "primitive", primitive: "u8" }) });
          editor.setEventFields("Midnight", "TxApplied", [
            field(null, editor.add({ kind: "composite", fields: [field("tx_hash", bytes)] })),
          ]);
        },
        events: () => [success(0)],
      }),
    );
    expect([asVec.reason, asVec.message]).toEqual([
      "bad-type-edit",
      "bad-transform: the type edit changes the events of block 2, which the edit does not select",
    ]);
    const extraField = await refusalOf(
      editChainEvents(records, {
        blocks: [1],
        types: (editor) => {
          const old = editor.types.get(txHash(editor))?.def;
          const fields = old?.kind === "composite" ? old.fields : [];
          const memo = editor.add({ kind: "primitive", primitive: "u8" });
          editor.setEventFields("Midnight", "TxApplied", [
            field(null, editor.add({ kind: "composite", fields: [...fields, field("memo", memo)] })),
          ]);
        },
        events: () => [success(0)],
      }),
    );
    expect(extraField.message).toBe(
      "bad-transform: the type edit changes the events of block 2, which the edit does not select",
    );
  });
});

// ── on the recorded tapes ───────────────────────────────────────────────────────────────────────────────────────

/** A whole tape decoded and re-encoded: up to 10,001 blocks; the budget allows a heavily loaded machine. */
const TAPE_MS = 600_000;

describe.runIf(MANIFEST.tapes.length > 0)("on the recorded tapes (UMBRADB_TAPES)", () => {
  for (const tape of MANIFEST.tapes) {
    tapeTest(
      tape.name,
      `${tape.name}: every block's events re-encode to the recorded bytes, also after a runtime edit`,
      async (found) => {
        const blocks = await readTapeEvents(found.read().records);
        // Each runtime of the tape, edited once: a new event in a pallet every runtime has.
        const runtimes = new Map<Uint8Array, ReturnType<typeof readRuntimeMetadata>>();
        for (const block of blocks) {
          if (!runtimes.has(block.metadataBytes)) {
            const bytes = editRuntimeMetadata(block.metadataBytes, (editor) => {
              const note = editor.add({ kind: "primitive", primitive: "u32" });
              const payload = editor.add({ kind: "composite", fields: [field("note", note)] });
              editor.addEvent("CNightObservation", "Noted", [field(null, payload)]);
            });
            const view = readRuntimeMetadata(bytes);
            expect(view.pallets).toEqual(block.metadata.pallets);
            // Every type as it was but the cNIGHT event enum, which has one more event; two types added.
            const enumId = block.metadata.pallets.find((pallet) => pallet.name === "CNightObservation")
              ?.event as number;
            const before = block.metadata.types.get(enumId)?.def;
            const after = view.types.get(enumId)?.def;
            expect(before?.kind === "variant" && after?.kind === "variant").toBe(true);
            const variants = (def: typeof before) => (def?.kind === "variant" ? def.variants : []);
            expect(variants(after).slice(0, -1)).toEqual(variants(before));
            expect(variants(after).at(-1)?.name).toBe("Noted");
            expect(view.types.size).toBe(block.metadata.types.size + 2);
            for (const [id, type] of block.metadata.types) if (id !== enumId) expect(view.types.get(id)).toEqual(type);
            runtimes.set(block.metadataBytes, view);
          }
          const edited = runtimes.get(block.metadataBytes) as ReturnType<typeof readRuntimeMetadata>;
          if (block.events === null) continue;
          expect(encodeChainEvents(block.metadata, block.chainEvents)).toEqual(block.events);
          expect(encodeChainEvents(edited, block.chainEvents)).toEqual(block.events);
          expect(decodeExtrinsics(edited, block.extrinsics, block.height)).toEqual(
            decodeExtrinsics(block.metadata, block.extrinsics, block.height),
          );
        }
        for (const [bytes] of runtimes) {
          const calls = readRuntimeMetadata(bytes).pallets.find((pallet) => pallet.name === "Midnight")
            ?.calls as number;
          const error = refusal(() =>
            editRuntimeMetadata(bytes, (editor) => editor.replace(calls, { kind: "variant", variants: [] })),
          );
          expect(error.reason).toBe("bad-type-edit");
        }
      },
      { timeoutMs: TAPE_MS },
    );
  }

  tapeTest(
    "preprod-3695265-3695285",
    "preprod-3695265-3695285: an edit of block 3,695,275 changes that block's events answer only",
    async (found) => {
      const records = found.read().records;
      const blocks = await readTapeEvents(records);
      const out = await editChainEvents(records, {
        blocks: [3_695_275],
        events: (block) =>
          block.chainEvents.map((event) =>
            event.name === "Registration" ? { ...event, topics: [fill(0x99)] } : event,
          ),
      });
      const changed = sameRecords(records, out);
      expect(changed).toHaveLength(1);
      const edited = await readTapeEvents(out);
      edited.forEach((block, index) => {
        const recorded = blocks[index] as (typeof blocks)[number];
        if (block.height !== 3_695_275n) expect(block.chainEvents).toEqual(recorded.chainEvents);
      });
      const block = edited.find((candidate) => candidate.height === 3_695_275n);
      expect(block?.chainEvents.filter((event) => event.topics.length > 0).map((event) => event.name)).toEqual([
        "Registration",
      ]);
      expect(
        await editChainEvents(records, { blocks: [3_695_275], events: (recorded) => recorded.chainEvents }),
      ).toEqual(records);
    },
    { timeoutMs: TAPE_MS },
  );
});
