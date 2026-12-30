/**
 * The ledger's `AlignedValue`, read from and written to its tagged serialization, without the ledger package: a value
 * with its type, such as a field of a contract's state or the key of one of its maps.
 *
 * **The bytes** are the text {@link ALIGNED_VALUE_TAG}, then the value, then its alignment (`midnight-ledger`
 * `base-crypto/src/fab/serialize.rs`):
 * - **a flagged integer** starts everything: two flags in the top bits of its first byte, and an integer in its other
 *   bits and at most two more bytes;
 * - **the value** is a list of atoms, a list of one being the atom itself. An atom is little-endian bytes without their
 *   trailing zero bytes; one byte of 1 to 31 is in the flagged integer, any other atom is its length and its bytes;
 * - **the alignment** gives each atom its type: a length in bytes (`Bytes<n>`, `Uint<n>`), a field element, a
 *   compressed value, or a choice between alignments, whose atom says which.
 *
 * {@link readAlignedValue} refuses what the ledger's own reader refuses: an integer or an atom written longer than it
 * needs, bytes left at the end, and a value its alignment does not fit. So one value has one spelling, and its bytes
 * can be compared and hashed as they are, as the ledger does with a map's keys.
 *
 * Pure: no Node.js import.
 */

/** What the serialization of an `AlignedValue` starts with. */
export const ALIGNED_VALUE_TAG = "midnight:fab-aligned-value[v1]:";

const TAG_BYTES = new TextEncoder().encode(ALIGNED_VALUE_TAG);

/** An `AlignedValue` read from its serialization. */
export interface AlignedValue {
  /** The serialization without its tag: what the ledger hashes for a map's key, and what it stores for a cell. */
  readonly body: Uint8Array;
  /** The value's atoms. */
  readonly atoms: readonly Uint8Array[];
}

/** The most bytes an atom of a field element has (`base-crypto` `FIELD_BYTE_LIMIT`). */
const FIELD_BYTES = 64;

/** The most bytes the atom that says which alignment of a choice a value has: a `u16`. */
const CHOICE_BYTES = 2;

/** An alignment: for each atom the most bytes it may have, or the alignments a choice is between. */
type Alignment = readonly (number | readonly Alignment[])[];

/** The refusal of bytes that are no `AlignedValue`; never leaves this file. */
class NotAligned extends Error {}

class Reader {
  readonly #bytes: Uint8Array;
  #offset = 0;
  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get done(): boolean {
    return this.#offset === this.#bytes.length;
  }

  #byte(): number {
    const byte = this.#bytes[this.#offset++];
    if (byte === undefined) throw new NotAligned();
    return byte;
  }

  /** A flagged integer: its flags, `x` the top bit and `y` the next one, and its integer. */
  #flagged(): { x: boolean; y: boolean; int: number } {
    const first = this.#byte();
    const flags = { x: (first & 0x80) !== 0, y: (first & 0x40) !== 0 };
    let int = first & 0x1f;
    if ((first & 0x20) === 0) return { ...flags, int };
    const second = this.#byte();
    int |= (second & 0x7f) << 5;
    let last = second;
    if ((second & 0x80) !== 0) {
      last = this.#byte();
      int |= last << 12;
    }
    // A last byte of 0 adds nothing: the integer is written longer than it needs. Its top bit is reserved.
    if (last === 0 || (last & 0x80) !== 0) throw new NotAligned();
    return { ...flags, int };
  }

  #atom({ x, y, int }: { x: boolean; y: boolean; int: number }): Uint8Array {
    if (x) throw new NotAligned();
    if (!y) {
      if (int < 1 || int > 31) throw new NotAligned();
      return Uint8Array.of(int);
    }
    const end = this.#offset + int;
    if (end > this.#bytes.length) throw new NotAligned();
    const atom = this.#bytes.subarray(this.#offset, end);
    this.#offset = end;
    if (atom.at(-1) === 0 || (int === 1 && (atom[0] as number) < 32)) throw new NotAligned();
    return atom;
  }

  value(): Uint8Array[] {
    const head = this.#flagged();
    if (!head.x) return [this.#atom(head)];
    if (head.y || head.int === 1) throw new NotAligned();
    return Array.from({ length: head.int }, () => this.#atom(this.#flagged()));
  }

  alignment(): Alignment {
    const head = this.#flagged();
    if (!head.x || !head.y) return [this.#segment(head)];
    if (head.int === 1) throw new NotAligned();
    return Array.from({ length: head.int }, () => this.#segment(this.#flagged()));
  }

  #segment({ x, y, int }: { x: boolean; y: boolean; int: number }): number | Alignment[] {
    if (x && y) throw new NotAligned();
    if (x) return Array.from({ length: int }, () => this.alignment());
    if (!y) return int;
    if (int > 1) throw new NotAligned();
    return int === 0 ? Number.POSITIVE_INFINITY : FIELD_BYTES;
  }
}

/** The unsigned integer of an atom's little-endian bytes. */
function littleEndian(atom: Uint8Array): bigint {
  let value = 0n;
  for (let i = atom.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(atom[i] as number);
  return value;
}

/** The index of the first atom after those `alignment` takes from `atoms` at `at`; undefined when they do not fit it. */
function after(alignment: Alignment, atoms: readonly Uint8Array[], at: number): number | undefined {
  let next: number | undefined = at;
  for (const segment of alignment) {
    const atom: Uint8Array | undefined = atoms[next++];
    if (atom === undefined || atom.length > (typeof segment === "number" ? segment : CHOICE_BYTES)) return undefined;
    if (typeof segment === "number") continue;
    const chosen: Alignment | undefined = segment[Number(littleEndian(atom))];
    next = chosen === undefined ? undefined : after(chosen, atoms, next);
    if (next === undefined) return undefined;
  }
  return next;
}

/** The `AlignedValue` whose tagged serialization `bytes` are; undefined when they are none. Views `bytes`, copying nothing. */
export function readAlignedValue(bytes: Uint8Array): AlignedValue | undefined {
  if (TAG_BYTES.some((byte, i) => bytes[i] !== byte)) return undefined;
  const body = bytes.subarray(TAG_BYTES.length);
  const reader = new Reader(body);
  try {
    const atoms = reader.value();
    const alignment = reader.alignment();
    return reader.done && after(alignment, atoms, 0) === atoms.length ? { body, atoms } : undefined;
  } catch (error) {
    if (error instanceof NotAligned) return undefined;
    throw error;
  }
}

/** The tagged serialization of the `AlignedValue` whose serialization without the tag is `body`. */
export function tagged(body: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(TAG_BYTES.length + body.length);
  bytes.set(TAG_BYTES);
  bytes.set(body, TAG_BYTES.length);
  return bytes;
}

const U64_MAX = 2n ** 64n - 1n;

/** `value` as the ledger reads a `u64` from it: undefined for one of several atoms, and for a larger number. */
export function u64Of(value: AlignedValue): bigint | undefined {
  const [atom, ...others] = value.atoms;
  if (atom === undefined || others.length > 0 || atom.length > 8) return undefined;
  const int = littleEndian(atom);
  return int <= U64_MAX ? int : undefined;
}

/** The untagged serialization of `hash`, 32 bytes, as the `Bytes<32>` the ledger makes of one. */
export function bytes32Body(hash: Uint8Array): Uint8Array {
  let length = hash.length;
  while (length > 0 && hash[length - 1] === 0) length--;
  const first = hash[0] as number;
  // The alignment `Bytes<32>` is the flagged integer 32; so is the length of an atom of 32 bytes, with its flag.
  if (length === 1 && first < 32) return Uint8Array.of(first, 0x20, 0x01);
  const head = length < 32 ? [0x40 | length] : [0x60, 0x01];
  return Uint8Array.of(...head, ...hash.subarray(0, length), 0x20, 0x01);
}
