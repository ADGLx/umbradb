/**
 * The decoder of MIP-0002 events: a contract log's stored `data` read into the logged value's bytes and the fields of
 * its event type, on the main thread, without the ledger. Two functions, {@link decodeEvent} (the bytes and the
 * fields) and {@link decodeEventFields} (the fields), pure and total: neither throws on stored data.
 *
 * **What `data` holds.** The ledger's tagged serialization of the logged value. Compact logs each event type's struct
 * as one cell holding one atom of the type's size (MIP-0002 Appendix A; `compact/compiler/midnight-events.ss`), its
 * trailing zero bytes dropped by the ledger's normal form. The cell's atom is read as `token-metadata`'s log reader
 * reads it (`cellAtom`, `../token-metadata/log-reader.ts`), with no bound on its length.
 *
 * **How it is read.** The atom is padded with zero bytes to the type's size and sliced into the type's fields, in
 * order ({@link EVENT_LAYOUTS}):
 * - `Bytes<N>`: N bytes, as `0x` hex of all N;
 * - `Uint<128>`: 16 bytes, little-endian, a `bigint`;
 * - `Maybe<T>`: a tag byte, then `T`'s bytes; null when the tag is 0, else `T`;
 * - `Either<ZswapCoinPublicKey, ContractAddress>`: a byte `is_left`, then both 32-byte slots; `{ kind: "user", value }`
 *   with the left slot when `is_left` is not 0, `{ kind: "contract", value }` with the right slot when it is 0.
 *
 * Since the ledger drops trailing zero bytes, a shorter atom is a value whose last bytes are zero: every length up to
 * the size is read, except below the shortest length of the three unshielded types with an `Either` (the size less a
 * `Uint<128>`, as the official indexer reads them), which refuses the layouts from before `domainSep`.
 *
 * **When it gives no fields** ({@link FieldsError}), `fields` is null and the reason is given:
 * - `unknown-version`: a log version other than 1, for every type (the version selects a future payload decoder);
 * - `unknown-serialization`: data that is not the tagged state-value serialization under a tag this build knows;
 * - `not-a-cell`: a value that is not a cell of one atom;
 * - `too-long`: an atom longer than the type's size; `too-short`: one shorter than its shortest read.
 *
 * `Paused` and `Unpaused` of version 1 have no field: they decode to `{}` whatever their `data` holds.
 *
 * **The logged value's bytes** ({@link decodeEvent}'s `data`) are the cell's atom as the ledger stores it, its trailing
 * zero bytes dropped: the struct as Compact lays it out, which a reader pads with zero bytes to the type's size. They
 * are given for every type and log version, whether or not the fields decode, and are null when the stored data is
 * not the tagged serialization of one cell of one atom (the `unknown-serialization` and `not-a-cell` cases above).
 * The stored serialization itself is not served: only the ledger's own code reads it.
 */

import type { LogEventType } from "../../ledger/types.js";
import { cellAtom, UnknownLogSerialization } from "../token-metadata/log-reader.js";

/** The MIP-0002 log version this decoder reads. */
export const EVENT_LOG_VERSION = 1;

/** Why an event's data gives no fields (see the module comment). */
export const FIELDS_ERRORS = Object.freeze(["unknown-version", "unknown-serialization", "not-a-cell", "too-long", "too-short"] as const);
export type FieldsError = (typeof FIELDS_ERRORS)[number];

/** An `Either<ZswapCoinPublicKey, ContractAddress>`: a user's coin public key, or a contract's address. */
export interface EitherValue {
  readonly kind: "user" | "contract";
  /** The slot's 32 bytes, as `0x` hex. */
  readonly value: string;
}

/** A field's value: bytes as `0x` hex, a `Uint<128>`, an `Either`, or a `Maybe` with no value (null). */
export type FieldValue = string | bigint | EitherValue | null;

/** An event's fields, by name. */
export type EventFields = Readonly<Record<string, FieldValue>>;

/** What {@link decodeEventFields} gives: the fields, or null and the reason. */
export type DecodedFields = { readonly fields: EventFields } | { readonly fields: null; readonly fieldsError: FieldsError };

/** The kinds of field a layout slices. */
type FieldKind = { readonly bytes: number } | "uint128" | "either" | { readonly maybe: { readonly bytes: number } | "uint128" };

/** A type's layout: its size, its shortest atom read, and its fields in order. */
export interface EventLayout {
  readonly size: number;
  readonly shortest: number;
  readonly fields: readonly (readonly [name: string, kind: FieldKind])[];
}

const B32 = { bytes: 32 } as const;
const EITHER_BYTES = 65;
const UINT128_BYTES = 16;

const layout = (fields: EventLayout["fields"], shortest = 0): EventLayout => {
  const size = fields.reduce((total, [, kind]) => total + widthOf(kind), 0);
  return Object.freeze({ size, shortest, fields: Object.freeze(fields) });
};

function widthOf(kind: FieldKind): number {
  if (kind === "uint128") return UINT128_BYTES;
  if (kind === "either") return EITHER_BYTES;
  if ("maybe" in kind) return 1 + widthOf(kind.maybe);
  return kind.bytes;
}

/** The size of an unshielded type with an `Either`, less a `Uint<128>`: its shortest atom read. */
const unshieldedShortest = (size: number): number => size - UINT128_BYTES;

const UNSHIELDED_SPEND = layout([["sender", "either"], ["domainSep", B32], ["tokenType", B32], ["amount", "uint128"]], unshieldedShortest(145));
const UNSHIELDED_RECEIVE = layout([["recipient", "either"], ["domainSep", B32], ["tokenType", B32], ["amount", "uint128"]], unshieldedShortest(145));
const UNSHIELDED_BURN = layout([["sender", "either"], ["tokenType", B32], ["amount", "uint128"]], unshieldedShortest(113));

/** Each event type's layout but `Paused` and `Unpaused`, which have no field (see the module comment). */
export const EVENT_LAYOUTS: Readonly<Record<Exclude<LogEventType, "Paused" | "Unpaused">, EventLayout>> = Object.freeze({
  ShieldedSpend: layout([["nullifier", B32]]),
  ShieldedReceive: layout([["commitment", B32], ["ciphertext", { maybe: { bytes: 512 } }], ["contractAddress", { maybe: B32 }]]),
  ShieldedMint: layout([["commitment", B32], ["domainSep", B32], ["amount", { maybe: "uint128" }]]),
  ShieldedBurn: layout([["nullifier", B32], ["amount", { maybe: "uint128" }]]),
  UnshieldedSpend: UNSHIELDED_SPEND,
  UnshieldedReceive: UNSHIELDED_RECEIVE,
  UnshieldedMint: layout([["domainSep", B32], ["tokenType", B32], ["amount", "uint128"]]),
  UnshieldedBurn: UNSHIELDED_BURN,
  Misc: layout([["name", B32], ["payload", { bytes: 256 }]]),
});

const hex0x = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** A little-endian unsigned integer. */
function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
}

/** Reads fields from a padded atom, in order. */
class Slicer {
  #offset = 0;
  constructor(private readonly atom: Uint8Array) {}

  take(length: number): Uint8Array {
    const out = this.atom.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return out;
  }

  read(kind: FieldKind): FieldValue {
    if (kind === "uint128") return littleEndian(this.take(UINT128_BYTES));
    if (kind === "either") {
      const isLeft = this.take(1)[0] !== 0;
      const left = this.take(32);
      const right = this.take(32);
      return isLeft ? { kind: "user", value: hex0x(left) } : { kind: "contract", value: hex0x(right) };
    }
    if ("maybe" in kind) {
      const some = this.take(1)[0] !== 0;
      const value = this.read(kind.maybe);
      return some ? value : null;
    }
    return hex0x(this.take(kind.bytes));
  }
}

const NO_FIELDS: DecodedFields = Object.freeze({ fields: Object.freeze({}) });
const refused = (fieldsError: FieldsError): DecodedFields => ({ fields: null, fieldsError });

/** The fields of an atom of `layout`'s type: padded to its size and sliced (see the module comment). */
export function fieldsOfAtom(layout: EventLayout, atom: Uint8Array): DecodedFields {
  if (atom.length > layout.size) return refused("too-long");
  if (atom.length < layout.shortest) return refused("too-short");
  const padded = new Uint8Array(layout.size);
  padded.set(atom);
  const slicer = new Slicer(padded);
  const fields: Record<string, FieldValue> = {};
  for (const [name, kind] of layout.fields) fields[name] = slicer.read(kind);
  return { fields: Object.freeze(fields) };
}

/** The atom of a log's stored data, or why it has none. */
type StoredAtom = { readonly atom: Uint8Array } | { readonly atom: null; readonly why: "unknown-serialization" | "not-a-cell" };

function storedAtom(stored: Uint8Array): StoredAtom {
  try {
    const atom = cellAtom(stored);
    return atom === null ? { atom: null, why: "not-a-cell" } : { atom };
  } catch (error) {
    if (error instanceof UnknownLogSerialization) return { atom: null, why: "unknown-serialization" };
    throw error;
  }
}

function fieldsOf(eventType: LogEventType, version: number | bigint, read: StoredAtom): DecodedFields {
  if (BigInt(version) !== BigInt(EVENT_LOG_VERSION)) return refused("unknown-version");
  if (eventType === "Paused" || eventType === "Unpaused") return NO_FIELDS;
  const layout = EVENT_LAYOUTS[eventType];
  if (layout === undefined) return refused("unknown-serialization");
  if (read.atom === null) return refused(read.why);
  return fieldsOfAtom(layout, read.atom);
}

/** What {@link decodeEvent} gives: the logged value's bytes (null without one cell of one atom), and its fields. */
export type DecodedEvent = DecodedFields & { readonly data: Uint8Array | null };

/**
 * An event's logged bytes and its fields, from its type, its log version and its stored data (see the module comment).
 * Never throws.
 */
export function decodeEvent(eventType: LogEventType, version: number | bigint, stored: Uint8Array): DecodedEvent {
  const read = storedAtom(stored);
  return { data: read.atom, ...fieldsOf(eventType, version, read) };
}

/** An event's fields from its type, its log version and its stored data (see the module comment). Never throws. */
export function decodeEventFields(eventType: LogEventType, version: number | bigint, data: Uint8Array): DecodedFields {
  return fieldsOf(eventType, version, storedAtom(data));
}
