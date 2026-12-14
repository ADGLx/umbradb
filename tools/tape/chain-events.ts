/**
 * A tape's chain events, decoded and re-encoded with the runtime metadata the tape holds, and the transform
 * {@link editChainEvents}, which gives recorded blocks other events: the event shapes a runtime upgrade can bring, made
 * on a real recorded chain.
 *
 * **Reading** ({@link readTapeEvents}): each block the tape holds (`chain_getBlock`) with a `System::Events` answer
 * (`state_getStorage` at its hash) is decoded as the sync decodes it:
 * - the runtime that built it is chosen by `RuntimeMetadata.forBlock` (`src/ledger/metadata.ts`) from the block's
 *   `MNSV` digest, over the tape's own `state_getRuntimeVersion` and `state_getMetadata` answers;
 * - its events are read with that runtime's metadata by `decodeChainEvents`
 *   (`src/backbone/core-chain-events/events.ts`).
 * Blocks are read by height, then hash (two branches' blocks at one height). A block whose parent's runtime version
 * the tape does not hold (a tape's first height) is read after the others, from the version they confirmed, as the
 * sync's runtime cache gives it. Any other failure stops the reading at once.
 *
 * **Encoding** ({@link encodeScaleValue}, {@link encodeChainEvents}): the exact inverse of the decoder's values
 * (`scale-value.ts`): a value decoded with a registry encodes back to the same bytes. A value of any other form is
 * refused with `bad-events`, naming the path of the part that does not fit.
 *
 * **Editing a runtime** ({@link editRuntimeMetadata}): with a runtime's metadata unchanged, an event record can only
 * take a shape that metadata defines: another phase, a topic, another of the runtime's events, other bytes in a field.
 * A field added or removed, or an event the runtime does not have, needs a runtime that defines it. That is what an
 * upgrade brings, and every block of that runtime then carries the new shape. So the edit may also change the runtime's
 * type registry ({@link RegistryEditor}: a new type, a type's definition replaced, an event's fields set, an event
 * added). Only the registry's bytes change: an edited type is written without documentation, and every other type and
 * the rest of the metadata are kept byte for byte. A replaced type must not be reached from anything but the events: a
 * call, an error, a storage entry other than `System::Events`, a constant, the extrinsic or its signed extensions, or
 * the runtime type. So the blocks' extrinsics, every other state read and every constant decode as before. Version 14
 * only: `state_getMetadata` gives it.
 *
 * **The transform** ({@link editChainEvents}): the selected blocks' events are replaced with the records its function
 * gives. With a type edit, the runtime of each selected block is edited: its `state_getMetadata` answers are
 * re-encoded, and so is every block it decodes. The edit is refused (`TransformError`) when:
 * - a selected height has no single block with events (`no-such-block`), or nothing is selected (`selects-nothing`);
 * - a record does not fit the block's runtime (`bad-events`);
 * - a type edit cannot be made, or it would change a block that is not selected (`bad-type-edit`).
 * Every other record of the tape is kept as it was, and the output is checked as a tape.
 */

import { systemEventsKey } from "../../src/backbone/core-block-fetch/events.js";
import {
  type MetadataField,
  type MetadataType,
  type MetadataVariant,
  PRIMITIVES,
  type Primitive,
  readRuntimeMetadata,
  type RuntimeMetadataView,
  type TypeDef,
} from "../../src/backbone/core-block-fetch/metadata.js";
import { concatBytes, encodeCompact, ScaleReader } from "../../src/backbone/core-block-fetch/scale.js";
import { type ChainEvent, decodeChainEvents, type EventPhase } from "../../src/backbone/core-chain-events/events.js";
import type { ScaleValue } from "../../src/backbone/core-chain-events/scale-value.js";
import { type MetadataNode, RuntimeMetadata } from "../../src/ledger/metadata.js";
import { mnsvSpecVersion } from "../../src/ledger/version-table.js";
import { blockAnswer, runtimeVersionAnswer, toHex } from "../../src/node/decode.js";
import { TransformError } from "./errors.js";
import { type CallRecord, checkTape, recordKind, type TapeRecord } from "./records.js";

// ── reading a tape's blocks and events ──────────────────────────────────────────────────────────────────────────

/** A block of a tape with its events, decoded as the sync decodes them. */
export interface TapeEventsBlock {
  readonly height: bigint;
  /** Its hash, as `0x` lowercase hex. */
  readonly hash: string;
  /** The `spec_version` of its `MNSV` digest: the runtime that built it, whose metadata decodes its events. */
  readonly specVersion: number;
  /** Its extrinsics, as `chain_getBlock` gives them. */
  readonly extrinsics: readonly Uint8Array[];
  /** Its `System::Events` value; null when the node holds none. */
  readonly events: Uint8Array | null;
  /** That runtime's metadata, read. */
  readonly metadata: RuntimeMetadataView;
  /** That runtime's metadata as the tape holds it (`state_getMetadata`'s answer). */
  readonly metadataBytes: Uint8Array;
  /** Its events, decoded. */
  readonly chainEvents: readonly ChainEvent[];
}

const EVENTS_KEY = toHex(systemEventsKey());

function hexBytes(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text.slice(2), "hex"));
}

/** The answers of a tape that the reading uses, by block hash (lowercase hex); a call's first answer is kept. */
interface TapeAnswers {
  readonly blocks: Map<string, ReturnType<typeof blockAnswer>>;
  readonly events: Map<string, Uint8Array | null>;
  readonly versions: Map<string, number>;
  readonly metadata: Map<string, Uint8Array>;
}

/** An answered call of a tape: what it asks (`System::Events` for that storage read), at which hash, the answer. */
interface Use {
  readonly method: string;
  readonly at: string;
  readonly result: unknown;
}

/** The answered call `record` is, when it names a block hash; null for any other record. */
function useOf(record: TapeRecord): Use | null {
  if (recordKind(record) !== "call" || !("result" in record)) return null;
  const call = record as CallRecord & { readonly result: unknown };
  // Named (object) parameters have no index 0 or 1, so such a call names no block here.
  const params = call.params as readonly unknown[];
  const events = call.method === "state_getStorage" && params[0] === EVENTS_KEY;
  const at = events ? params[1] : params[0];
  if (typeof at !== "string") return null;
  return { method: events ? "System::Events" : call.method, at: at.toLowerCase(), result: call.result };
}

function answersOf(records: readonly TapeRecord[]): TapeAnswers {
  const answers: TapeAnswers = { blocks: new Map(), events: new Map(), versions: new Map(), metadata: new Map() };
  const keep = <T>(map: Map<string, T>, at: string, value: () => T): void => {
    if (!map.has(at)) map.set(at, value());
  };
  for (const record of records) {
    const use = useOf(record);
    if (use === null) continue;
    const { method, at, result } = use;
    if (method === "chain_getBlock" && result !== null)
      keep(answers.blocks, at, () => blockAnswer("chain_getBlock", result));
    else if (method === "System::Events")
      keep(answers.events, at, () => (typeof result === "string" ? hexBytes(result) : null));
    else if (method === "state_getRuntimeVersion") {
      keep(answers.versions, at, () => runtimeVersionAnswer("state_getRuntimeVersion", result).specVersion);
    } else if (method === "state_getMetadata" && typeof result === "string")
      keep(answers.metadata, at, () => hexBytes(result));
  }
  return answers;
}

/** A node call the tape does not hold. */
class NotOnTape extends Error {}

/** The runtime cache's two node calls, answered from the tape. */
function tapeNode(answers: TapeAnswers): MetadataNode {
  const answer = <T>(map: Map<string, T>, method: string, at: Uint8Array): T => {
    const found = map.get(toHex(at));
    if (found === undefined) throw new NotOnTape(`the tape holds no ${method} at ${toHex(at)}`);
    return found;
  };
  return {
    runtimeVersion: async (at) => ({ specVersion: answer(answers.versions, "state_getRuntimeVersion", at) }),
    metadata: async (at) => answer(answers.metadata, "state_getMetadata", at),
  };
}

/**
 * Every block of `records` with a `System::Events` answer, by height, its events decoded as the sync decodes them (see
 * the module comment). Throws when a block's runtime cannot be chosen from the tape or its events do not decode.
 */
export async function readTapeEvents(records: readonly TapeRecord[]): Promise<readonly TapeEventsBlock[]> {
  return (await readTape(records)).blocks;
}

async function readTape(
  records: readonly TapeRecord[],
): Promise<{ readonly answers: TapeAnswers; readonly blocks: readonly TapeEventsBlock[] }> {
  const answers = answersOf(records);
  const cache = new RuntimeMetadata(tapeNode(answers));
  const views = new Map<Uint8Array, RuntimeMetadataView>();
  const entries = [...answers.blocks]
    .filter(([hash]) => answers.events.has(hash))
    .map(([hash, block]) => ({
      hash,
      block,
      height: block.header.number,
      key: `${block.header.number.toString().padStart(20, "0")}${hash}`,
    }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const read = async ({ hash, block, height }: (typeof entries)[number]): Promise<TapeEventsBlock> => {
    const hashBytes = hexBytes(hash);
    const specVersion = mnsvSpecVersion({ height, hash: hashBytes, digest: block.header.digest });
    const runtime = await cache.forBlock({ height, hash: hashBytes, parentHash: block.header.parentHash, specVersion });
    const metadata = views.get(runtime.metadata) ?? readRuntimeMetadata(runtime.metadata);
    views.set(runtime.metadata, metadata);
    const events = answers.events.get(hash) as Uint8Array | null;
    return Object.freeze({
      height,
      hash,
      specVersion,
      extrinsics: block.extrinsics,
      events,
      metadata,
      metadataBytes: runtime.metadata,
      chainEvents: decodeChainEvents(metadata, events, height),
    });
  };
  const out = new Map<string, TapeEventsBlock>();
  const later: (typeof entries)[number][] = [];
  // Only a block whose parent's runtime the tape lacks is read again after the others, from the version they
  // confirmed. Any other failure stops here: once a later block confirms a version, the runtime cache gives that
  // version's metadata without its check, so a block that failed the check would be read again without it.
  for (const entry of entries) {
    try {
      out.set(entry.hash, await read(entry));
    } catch (error) {
      if (!(error instanceof NotOnTape)) throw error;
      later.push(entry);
    }
  }
  for (const entry of later) {
    try {
      out.set(entry.hash, await read(entry));
    } catch (error) {
      if (!(error instanceof NotOnTape)) throw error;
      throw new Error(`block ${entry.height}'s runtime cannot be chosen from the tape: ${error.message}`, {
        cause: error,
      });
    }
  }
  return { answers, blocks: Object.freeze(entries.map((entry) => out.get(entry.hash) as TapeEventsBlock)) };
}

// ── encoding values ─────────────────────────────────────────────────────────────────────────────────────────────

/** Each integer primitive's byte width, whether it is signed, and whether the decoder reads it as a `number`. */
const INTEGERS: Readonly<Partial<Record<Primitive, readonly [width: number, signed: boolean, small: boolean]>>> =
  Object.freeze({
    u8: [1, false, true],
    u16: [2, false, true],
    u32: [4, false, true],
    u64: [8, false, false],
    u128: [16, false, false],
    u256: [32, false, false],
    i8: [1, true, true],
    i16: [2, true, true],
    i32: [4, true, true],
    i64: [8, true, false],
    i128: [16, true, false],
    i256: [32, true, false],
  });

/** The store types of a bit sequence, by their byte width. */
const BIT_STORES: Readonly<Partial<Record<Primitive, number>>> = Object.freeze({ u8: 1, u16: 2, u32: 4, u64: 8 });

function refuse(at: string, why: string): TransformError {
  return new TransformError("bad-events", `the value at ${at} ${why}`);
}

function isStruct(value: ScaleValue): value is { readonly [name: string]: ScaleValue } {
  return typeof value === "object" && !(value instanceof Uint8Array) && !Array.isArray(value);
}

/** `value` as `width` little-endian bytes: two's complement for a negative one (`bigint`'s bit operations give it). */
function littleEndian(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  for (let index = 0; index < width; index++) out[index] = Number((value >> BigInt(index * 8)) & 0xffn);
  return out;
}

/** Writes values of a type registry's types: the inverse of `scale-value.ts`'s `ValueReader`. */
class ValueWriter {
  readonly #types: ReadonlyMap<number, MetadataType>;
  readonly #out: Uint8Array[] = [];

  constructor(types: ReadonlyMap<number, MetadataType>) {
    this.#types = types;
  }

  bytes(): Uint8Array {
    return concatBytes(this.#out);
  }

  #def(id: number, at: string): TypeDef {
    const type = this.#types.get(id);
    if (type === undefined) throw refuse(at, `is of the type ${id}, which the registry lacks`);
    return type.def;
  }

  value(id: number, value: ScaleValue, at: string): void {
    const def = this.#def(id, at);
    switch (def.kind) {
      case "composite":
        return this.fields(def.fields, value, at);
      case "variant":
        return this.#variant(def.variants, value, at);
      case "sequence":
        return this.#items(def.type, value, null, at);
      case "array":
        return this.#items(def.type, value, def.length, at);
      case "tuple":
        return this.#list(def.types, value, at);
      case "primitive":
        return this.#primitive(def.primitive, value, at);
      case "compact":
        return this.#compact(def.type, value, at);
      case "bitSequence":
        return this.#bits(def.store, value, at);
    }
  }

  /** A list of one value per type of `types`, in order. */
  #list(types: readonly number[], value: ScaleValue, at: string): void {
    if (!Array.isArray(value) || value.length !== types.length) throw refuse(at, `is not a list of ${types.length}`);
    types.forEach((type, index) =>
      this.value(type, (value as readonly ScaleValue[])[index] as ScaleValue, `${at}[${index}]`),
    );
  }

  /** The value of `fields`: an object when every field is named, the one value of one unnamed field, else a list. */
  fields(fields: readonly MetadataField[], value: ScaleValue, at: string): void {
    if (fields.length > 0 && fields.every((field) => field.name !== null)) {
      const names = fields.map((field) => field.name as string);
      const own = isStruct(value) ? Object.keys(value) : null;
      if (own === null || own.length !== names.length || !names.every((name) => own.includes(name))) {
        throw refuse(at, `has the fields ${own?.join(", ") ?? "of no struct"}, where the type has ${names.join(", ")}`);
      }
      for (const field of fields)
        this.value(
          field.type,
          (value as Record<string, ScaleValue>)[field.name as string] as ScaleValue,
          `${at}.${field.name}`,
        );
      return;
    }
    if (fields.length === 1) return this.value((fields[0] as MetadataField).type, value, at);
    this.#list(
      fields.map((field) => field.type),
      value,
      at,
    );
  }

  #variant(variants: readonly MetadataVariant[], value: ScaleValue, at: string): void {
    const keys = isStruct(value) ? Object.keys(value) : [];
    const name = typeof value === "string" ? value : keys.length === 1 ? (keys[0] as string) : undefined;
    const variant = variants.find((candidate) => candidate.name === name);
    if (variant === undefined)
      throw refuse(at, `is not a variant of ${variants.map((candidate) => candidate.name).join(", ")}`);
    if ((typeof value === "string") !== (variant.fields.length === 0)) {
      throw refuse(
        at,
        `gives the variant ${variant.name} ${typeof value === "string" ? "no fields" : "fields"}, ` +
          `where it has ${variant.fields.length}`,
      );
    }
    this.#out.push(Uint8Array.of(variant.index));
    if (typeof value !== "string")
      this.fields(
        variant.fields,
        (value as Record<string, ScaleValue>)[variant.name] as ScaleValue,
        `${at}.${variant.name}`,
      );
  }

  #items(type: number, value: ScaleValue, length: number | null, at: string): void {
    const inner = this.#def(type, at);
    const bytes = inner.kind === "primitive" && inner.primitive === "u8";
    if (bytes ? !(value instanceof Uint8Array) : !Array.isArray(value))
      throw refuse(at, `is not ${bytes ? "bytes" : "a list"}`);
    const items = value as Uint8Array | readonly ScaleValue[];
    if (length !== null && items.length !== length)
      throw refuse(at, `has ${items.length} items, where the array has ${length}`);
    if (length === null) this.#out.push(encodeCompact(BigInt(items.length)));
    if (items instanceof Uint8Array) this.#out.push(items.slice());
    else items.forEach((item, index) => this.value(type, item, `${at}[${index}]`));
  }

  #primitive(primitive: Primitive, value: ScaleValue, at: string): void {
    switch (primitive) {
      case "bool":
        if (typeof value !== "boolean") throw refuse(at, "is not a bool");
        return void this.#out.push(Uint8Array.of(value ? 1 : 0));
      case "char": {
        const points = typeof value === "string" ? [...value] : [];
        const code = points.length === 1 ? ((points[0] as string).codePointAt(0) as number) : 0xd800;
        if (code >= 0xd800 && code <= 0xdfff) throw refuse(at, "is not one Unicode scalar value");
        return void this.#out.push(littleEndian(BigInt(code), 4));
      }
      case "str": {
        if (typeof value !== "string") throw refuse(at, "is not a string");
        const text = new TextEncoder().encode(value);
        return void this.#out.push(encodeCompact(BigInt(text.length)), text);
      }
      default: {
        const [width, signed, small] = INTEGERS[primitive] as readonly [number, boolean, boolean];
        const integer = this.#integer(value, small, at, primitive);
        const bits = BigInt(width * 8);
        const [min, max] = signed ? [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n] : [0n, (1n << bits) - 1n];
        if (integer < min || integer > max) throw refuse(at, `is ${integer}, outside ${primitive}`);
        return void this.#out.push(littleEndian(integer, width));
      }
    }
  }

  /** `value` as an integer: a safe-integer `number` for the primitives the decoder reads as one, else a `bigint`. */
  #integer(value: ScaleValue, small: boolean, at: string, type: string): bigint {
    if (small ? !Number.isSafeInteger(value) : typeof value !== "bigint") {
      throw refuse(at, `is not ${small ? "an integer number" : "a bigint"}, as a ${type} is read`);
    }
    return BigInt(value as number | bigint);
  }

  /** `Compact<T>`: `T` is an unsigned primitive, or single-field composites over one. */
  #compact(type: number, value: ScaleValue, at: string): void {
    let def = this.#def(type, at);
    while (def.kind === "composite" && def.fields.length === 1)
      def = this.#def((def.fields[0] as MetadataField).type, at);
    const integer = def.kind === "primitive" ? INTEGERS[def.primitive] : undefined;
    if (integer === undefined || integer[1]) throw refuse(at, "is of a compact of no unsigned integer");
    const unsigned = this.#integer(value, integer[2], at, "compact");
    if (unsigned < 0n || unsigned >= 1n << BigInt(integer[0] * 8))
      throw refuse(at, `is ${unsigned}, outside its compact`);
    this.#out.push(encodeCompact(unsigned));
  }

  #bits(store: number, value: ScaleValue, at: string): void {
    const def = this.#def(store, at);
    const width = def.kind === "primitive" ? BIT_STORES[def.primitive] : undefined;
    if (width === undefined) throw refuse(at, "is of a bit sequence of no u8, u16, u32 or u64 store");
    const fields = isStruct(value) ? value : {};
    const { bits, data } = fields;
    if (
      Object.keys(fields).length !== 2 ||
      !Number.isSafeInteger(bits) ||
      (bits as number) < 0 ||
      !(data instanceof Uint8Array)
    ) {
      throw refuse(at, "is not a bit sequence { bits, data }");
    }
    if (data.length !== Math.ceil((bits as number) / (width * 8)) * width)
      throw refuse(at, `has ${data.length} bytes for ${bits} bits`);
    this.#out.push(encodeCompact(BigInt(bits as number)), data.slice());
  }
}

/** `value` encoded as the type `id` of `types`: the bytes the decoder reads it from (see the module comment). */
export function encodeScaleValue(types: ReadonlyMap<number, MetadataType>, id: number, value: ScaleValue): Uint8Array {
  const writer = new ValueWriter(types);
  writer.value(id, value, "value");
  return writer.bytes();
}

// ── encoding events ─────────────────────────────────────────────────────────────────────────────────────────────

/** An event record to encode: a decoded {@link ChainEvent} is one. */
export interface EventRecordSpec {
  readonly phase: EventPhase;
  /** Under `ApplyExtrinsic(i)`, `i`; null otherwise. */
  readonly extrinsicIndex: number | null;
  readonly pallet: string;
  readonly name: string;
  readonly fields: ScaleValue;
  readonly topics: readonly Uint8Array[];
}

const PHASE_NAMES: Readonly<Record<EventPhase, string>> = Object.freeze({
  initialization: "Initialization",
  "apply-extrinsic": "ApplyExtrinsic",
  finalization: "Finalization",
});

/** The types of `System::Events`' records in `metadata`: its phases, its pallets' events, its topics. */
function recordTypes(metadata: RuntimeMetadataView) {
  const system = metadata.pallets.find((pallet) => pallet.storage?.prefix === "System");
  const entry = system?.storage?.entries.find((candidate) => candidate.name === "Events");
  const value = entry?.kind === "plain" ? metadata.types.get(entry.value)?.def : undefined;
  const record = value?.kind === "sequence" ? metadata.types.get(value.type)?.def : undefined;
  const fields = record?.kind === "composite" ? record.fields : [];
  const field = (name: string): MetadataField | undefined => fields.find((candidate) => candidate.name === name);
  const phase = metadata.types.get(field("phase")?.type ?? -1)?.def;
  const event = metadata.types.get(field("event")?.type ?? -1)?.def;
  const topics = field("topics");
  if (phase?.kind !== "variant" || event?.kind !== "variant" || topics === undefined) {
    throw new TransformError(
      "bad-events",
      "the metadata's System::Events is not a list of { phase, event, topics } records",
    );
  }
  return { phases: phase.variants, pallets: event.variants, topics: topics.type };
}

/** `specs` as a `System::Events` value of `metadata`: a compact count, then each record. */
export function encodeChainEvents(metadata: RuntimeMetadataView, specs: readonly EventRecordSpec[]): Uint8Array {
  const types = recordTypes(metadata);
  const parts: Uint8Array[] = [encodeCompact(BigInt(specs.length))];
  specs.forEach((spec, index) => {
    const at = `event ${index} (${spec.pallet}::${spec.name})`;
    const phase = types.phases.find((variant) => variant.name === PHASE_NAMES[spec.phase]);
    const pallet = types.pallets.find((variant) => variant.name === spec.pallet);
    const events = metadata.types.get((pallet?.fields[0] as MetadataField | undefined)?.type ?? -1)?.def;
    const event =
      events?.kind === "variant" ? events.variants.find((variant) => variant.name === spec.name) : undefined;
    if (phase === undefined || event === undefined) {
      throw new TransformError(
        "bad-events",
        `${at}: the runtime has no ${phase === undefined ? `phase ${spec.phase}` : "such event"}`,
      );
    }
    const extrinsic = spec.extrinsicIndex;
    if (
      (spec.phase === "apply-extrinsic") !== (extrinsic !== null) ||
      (extrinsic !== null && !(Number.isSafeInteger(extrinsic) && extrinsic >= 0 && extrinsic <= 0xffff_ffff))
    ) {
      throw new TransformError("bad-events", `${at}: the phase ${spec.phase} with the index ${extrinsic}`);
    }
    const fields = new ValueWriter(metadata.types);
    fields.fields(event.fields, spec.fields, `${at}.fields`);
    parts.push(
      Uint8Array.of(phase.index),
      extrinsic === null ? new Uint8Array(0) : littleEndian(BigInt(extrinsic), 4),
      Uint8Array.of((pallet as MetadataVariant).index, event.index),
      fields.bytes(),
      encodeScaleValue(metadata.types, types.topics, spec.topics as readonly ScaleValue[]),
    );
  });
  return concatBytes(parts);
}

// ── editing a runtime's type registry ───────────────────────────────────────────────────────────────────────────

/** An edit of a runtime's type registry (see the module comment). */
export interface RegistryEditor {
  /** The registry's types by id, with the edits made so far. */
  readonly types: ReadonlyMap<number, MetadataType>;
  /** Adds a type of `def`, returning its id: one more than the largest so far. */
  add(def: TypeDef, path?: readonly string[]): number;
  /** Gives the type `id` the definition `def`. */
  replace(id: number, def: TypeDef): void;
  /** The fields of `pallet`'s event `name`. */
  eventFields(pallet: string, name: string): readonly MetadataField[];
  /** Gives `pallet`'s event `name` the fields `fields`, keeping its index. */
  setEventFields(pallet: string, name: string, fields: readonly MetadataField[]): void;
  /** Adds the event `name` with `fields` to `pallet`'s events, at the index after its largest. */
  addEvent(pallet: string, name: string, fields: readonly MetadataField[]): void;
}

/** A field of a type, without a type name. */
export function field(name: string | null, type: number): MetadataField {
  return Object.freeze({ name, type, typeName: null });
}

const text = (value: string): Uint8Array[] => {
  const bytes = new TextEncoder().encode(value);
  return [encodeCompact(BigInt(bytes.length)), bytes];
};
const vec = <T>(items: readonly T[], each: (item: T) => Uint8Array[]): Uint8Array[] => [
  encodeCompact(BigInt(items.length)),
  ...items.flatMap(each),
];
const option = <T>(value: T | null, each: (item: T) => Uint8Array[]): Uint8Array[] =>
  value === null ? [Uint8Array.of(0)] : [Uint8Array.of(1), ...each(value)];
const typeId = (value: number): Uint8Array[] => [encodeCompact(BigInt(value))];
const fieldBytes = (entry: MetadataField): Uint8Array[] => [
  ...option(entry.name, text),
  ...typeId(entry.type),
  ...option(entry.typeName, text),
  ...vec([], text),
];

/** `type` as `scale-info`'s portable registry writes it, without documentation. */
function typeBytes(type: MetadataType): Uint8Array {
  const def = type.def;
  const body: Record<TypeDef["kind"], () => Uint8Array[]> = {
    composite: () => [Uint8Array.of(0), ...vec((def as Extract<TypeDef, { kind: "composite" }>).fields, fieldBytes)],
    variant: () => [
      Uint8Array.of(1),
      ...vec((def as Extract<TypeDef, { kind: "variant" }>).variants, (variant) => [
        ...text(variant.name),
        ...vec(variant.fields, fieldBytes),
        Uint8Array.of(variant.index),
        ...vec([], text),
      ]),
    ],
    sequence: () => [Uint8Array.of(2), ...typeId((def as Extract<TypeDef, { kind: "sequence" }>).type)],
    array: () => [
      Uint8Array.of(3),
      littleEndian(BigInt((def as Extract<TypeDef, { kind: "array" }>).length), 4),
      ...typeId((def as Extract<TypeDef, { kind: "array" }>).type),
    ],
    tuple: () => [Uint8Array.of(4), ...vec((def as Extract<TypeDef, { kind: "tuple" }>).types, typeId)],
    primitive: () => [Uint8Array.of(5, PRIMITIVES.indexOf((def as Extract<TypeDef, { kind: "primitive" }>).primitive))],
    compact: () => [Uint8Array.of(6), ...typeId((def as Extract<TypeDef, { kind: "compact" }>).type)],
    bitSequence: () => [
      Uint8Array.of(7),
      ...typeId((def as Extract<TypeDef, { kind: "bitSequence" }>).store),
      ...typeId((def as Extract<TypeDef, { kind: "bitSequence" }>).order),
    ],
  };
  return concatBytes([
    ...typeId(type.id),
    ...vec(type.path, text),
    ...vec(type.params, (param) => [...text(param.name), ...option(param.type, typeId)]),
    ...body[def.kind](),
    ...vec([], text),
  ]);
}

/** Every type id `def` names directly. */
function namedTypes(def: TypeDef): readonly number[] {
  switch (def.kind) {
    case "composite":
      return def.fields.map((entry) => entry.type);
    case "variant":
      return def.variants.flatMap((variant) => variant.fields.map((entry) => entry.type));
    case "tuple":
      return def.types;
    case "bitSequence":
      return [def.store, def.order];
    case "primitive":
      return [];
    default:
      return [def.type];
  }
}

/**
 * Version 14 metadata's layout: each type's bytes in the registry, where the registry starts and ends, and every type
 * id the rest of the metadata names, except the `System::Events` entry and the pallets' event enums.
 */
function layoutOf(bytes: Uint8Array): {
  readonly spans: Map<number, Uint8Array>;
  readonly start: number;
  readonly end: number;
  readonly roots: number[];
} {
  const r = new ScaleReader(bytes, "the runtime metadata");
  r.bytes(5);
  const start = r.offset;
  const strings = (): void => void r.vector(() => r.string());
  const fields = (): void =>
    void r.vector(() => {
      r.option(() => r.string());
      r.count();
      r.option(() => r.string());
      strings();
    });
  // Each definition's bytes after its tag, by tag: the registry was read already, so every tag is one of these.
  const definitions: readonly (() => void)[] = [
    fields,
    () =>
      void r.vector(() => {
        r.string();
        fields();
        r.u8();
        strings();
      }),
    () => r.count(),
    () => {
      r.u32();
      r.count();
    },
    () => void r.vector(() => r.count()),
    () => r.u8(),
    () => r.count(),
    () => {
      r.count();
      r.count();
    },
  ];
  const spans = new Map<number, Uint8Array>();
  r.vector(() => {
    const at = r.offset;
    const id = r.count();
    strings();
    r.vector(() => {
      r.string();
      r.option(() => r.count());
    });
    (definitions[r.u8()] as () => void)();
    strings();
    spans.set(id, bytes.subarray(at, r.offset));
  });
  const end = r.offset;
  const roots: number[] = [];
  r.vector(() => {
    r.string();
    r.option(() => {
      const prefix = r.string();
      r.vector(() => {
        const name = r.string();
        r.u8();
        const types = r.u8() === 0 ? [r.count()] : (r.vector(() => r.u8()), [r.count(), r.count()]);
        if (prefix !== "System" || name !== "Events") roots.push(...types);
        r.bytes(r.count());
        strings();
      });
    });
    r.option(() => roots.push(r.count()));
    r.option(() => r.count());
    r.vector(() => {
      r.string();
      roots.push(r.count());
      r.bytes(r.count());
      strings();
    });
    r.option(() => roots.push(r.count()));
    r.u8();
  });
  roots.push(r.count());
  r.u8();
  r.vector(() => {
    r.string();
    roots.push(r.count(), r.count());
  });
  roots.push(r.count());
  r.end();
  return { spans, start, end, roots };
}

/** Every type id reachable from `roots` in `types`. */
function reachable(types: ReadonlyMap<number, MetadataType>, roots: readonly number[]): Set<number> {
  const seen = new Set<number>();
  const next = [...roots];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    next.push(...namedTypes((types.get(id) as MetadataType).def));
  }
  return seen;
}

/**
 * The runtime metadata `bytes` with its type registry edited by `edit` (see the module comment); `bytes` itself when
 * `edit` changes nothing. Refused (`bad-type-edit`): a metadata version other than 14, an event or a type the registry
 * lacks, and a replaced type reached from anything but the events.
 */
export function editRuntimeMetadata(bytes: Uint8Array, edit: (editor: RegistryEditor) => void): Uint8Array {
  const view = readRuntimeMetadata(bytes);
  if (view.version !== 14)
    throw new TransformError("bad-type-edit", `the metadata is version ${view.version}; only version 14 is edited`);
  const types = new Map(view.types);
  const replaced = new Set<number>();
  const added = new Set<number>();
  const eventEnum = (pallet: string): { readonly id: number; readonly variants: readonly MetadataVariant[] } => {
    const id = view.pallets.find((candidate) => candidate.name === pallet)?.event ?? null;
    const def = id === null ? undefined : types.get(id)?.def;
    if (def?.kind !== "variant")
      throw new TransformError("bad-type-edit", `the runtime has no pallet ${pallet} with events`);
    return { id: id as number, variants: def.variants };
  };
  const eventOf = (pallet: string, name: string) => {
    const events = eventEnum(pallet);
    const event = events.variants.find((variant) => variant.name === name);
    if (event === undefined) throw new TransformError("bad-type-edit", `the runtime's ${pallet} has no event ${name}`);
    return { events, event };
  };
  const editor: RegistryEditor = {
    types,
    add(def, path = []) {
      const id = Math.max(...types.keys()) + 1;
      types.set(id, Object.freeze({ id, path: Object.freeze([...path]), params: Object.freeze([]), def }));
      added.add(id);
      return id;
    },
    replace(id, def) {
      const type = types.get(id);
      if (type === undefined) throw new TransformError("bad-type-edit", `the registry has no type ${id} to replace`);
      types.set(id, Object.freeze({ ...type, def }));
      replaced.add(id);
    },
    eventFields: (pallet, name) => eventOf(pallet, name).event.fields,
    setEventFields(pallet, name, fields) {
      const { events, event } = eventOf(pallet, name);
      const variants = events.variants.map((variant) =>
        variant === event ? Object.freeze({ ...event, fields: Object.freeze([...fields]) }) : variant,
      );
      editor.replace(events.id, Object.freeze({ kind: "variant", variants: Object.freeze(variants) }));
    },
    addEvent(pallet, name, fields) {
      const events = eventEnum(pallet);
      if (events.variants.some((variant) => variant.name === name))
        throw new TransformError("bad-type-edit", `the runtime's ${pallet} has an event ${name} already`);
      const index = Math.max(-1, ...events.variants.map((variant) => variant.index)) + 1;
      const variants = [...events.variants, Object.freeze({ name, index, fields: Object.freeze([...fields]) })];
      editor.replace(events.id, Object.freeze({ kind: "variant", variants: Object.freeze(variants) }));
    },
  };
  edit(editor);
  if (replaced.size === 0 && added.size === 0) return bytes;
  const layout = layoutOf(bytes);
  const outside = reachable(view.types, layout.roots);
  const shared = [...replaced].filter((id) => outside.has(id));
  if (shared.length > 0) {
    throw new TransformError(
      "bad-type-edit",
      `the types ${shared.join(", ")} are reached from more than the events ` +
        "(a call, an error, storage, a constant or the extrinsic): add types instead",
    );
  }
  const registry = [
    encodeCompact(BigInt(layout.spans.size + added.size)),
    ...[...layout.spans].map(([id, span]) => (replaced.has(id) ? typeBytes(types.get(id) as MetadataType) : span)),
    ...[...added].map((id) => typeBytes(types.get(id) as MetadataType)),
  ];
  return concatBytes([bytes.subarray(0, layout.start), ...registry, bytes.subarray(layout.end)]);
}

// ── the transform ───────────────────────────────────────────────────────────────────────────────────────────────

/** What {@link editChainEvents} changes. */
export interface ChainEventsEdit {
  /** The blocks whose events change: their heights (each held once, with events), or a test of each such block. */
  readonly blocks: readonly (number | bigint)[] | ((block: TapeEventsBlock) => boolean);
  /** Each selected block's new events, given the block as the tape holds it. */
  readonly events: (block: TapeEventsBlock) => readonly EventRecordSpec[];
  /** An edit of the type registry of each runtime that decodes a selected block, given with its `spec_version`. */
  readonly types?: (editor: RegistryEditor, specVersion: number) => void;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** The blocks `edit` selects of `blocks`. */
function selectedOf(blocks: readonly TapeEventsBlock[], edit: ChainEventsEdit): Set<TapeEventsBlock> {
  const withEvents = blocks.filter((block) => block.events !== null);
  if (typeof edit.blocks === "function") {
    const test = edit.blocks;
    const selected = new Set(withEvents.filter((block) => test(block)));
    if (selected.size === 0) throw new TransformError("selects-nothing", "the edit selects no block");
    return selected;
  }
  if (edit.blocks.length === 0) throw new TransformError("selects-nothing", "the edit selects no block");
  return new Set(
    edit.blocks.map((height) => {
      const at = withEvents.filter((block) => block.height === BigInt(height));
      if (at.length !== 1)
        throw new TransformError(
          "no-such-block",
          `the tape holds ${at.length} blocks with events at height ${height}, not one`,
        );
      return at[0] as TapeEventsBlock;
    }),
  );
}

/**
 * The tape `records` with the selected blocks' events replaced and, with `edit.types`, their runtimes' metadata edited
 * (see the module comment).
 */
export async function editChainEvents(
  records: readonly TapeRecord[],
  edit: ChainEventsEdit,
): Promise<readonly TapeRecord[]> {
  checkTape(records);
  const { answers, blocks } = await readTape(records);
  const selected = selectedOf(blocks, edit);
  // Each edited runtime by its spec_version.
  const edited = new Map<number, { readonly bytes: Uint8Array; readonly view: RuntimeMetadataView }>();
  const types = edit.types;
  for (const block of types === undefined ? [] : selected) {
    if (edited.has(block.specVersion)) continue;
    const bytes = editRuntimeMetadata(block.metadataBytes, (editor) => types?.(editor, block.specVersion));
    if (bytes !== block.metadataBytes) edited.set(block.specVersion, { bytes, view: readRuntimeMetadata(bytes) });
  }
  const newEvents = new Map<string, Uint8Array>();
  for (const block of blocks) {
    const runtime = edited.get(block.specVersion);
    const metadata = runtime?.view ?? block.metadata;
    if (selected.has(block)) {
      newEvents.set(block.hash, encodeChainEvents(metadata, edit.events(block)));
    } else if (runtime !== undefined && block.events !== null) {
      let same: boolean;
      try {
        same = sameBytes(encodeChainEvents(metadata, block.chainEvents), block.events);
      } catch {
        same = false;
      }
      if (!same)
        throw new TransformError(
          "bad-type-edit",
          `the type edit changes the events of block ${block.height}, which the edit does not select`,
        );
    }
  }
  const out = records.map((record): TapeRecord => {
    const use = useOf(record);
    const bytes =
      use?.method === "System::Events"
        ? newEvents.get(use.at)
        : use?.method === "state_getMetadata"
          ? edited.get(answers.versions.get(use.at) as number)?.bytes
          : undefined;
    return bytes === undefined ? record : { ...(record as CallRecord), result: toHex(bytes) };
  });
  checkTape(out);
  return Object.freeze(out);
}
