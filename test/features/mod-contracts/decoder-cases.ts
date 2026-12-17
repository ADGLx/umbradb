import * as v9 from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import type { DecodedFields } from "../../../src/features/mod-contracts/decode.js";
import type { LogEventType } from "../../../src/ledger/types.js";

/**
 * The recorded cases of `mod-contracts`' event decoder (`src/features/mod-contracts/decode.ts`): for each event type,
 * hand-built atoms with distinct non-zero bytes in every field, both `Either` branches, both states of each `Maybe`, a
 * `Uint<128>` with its top bit set, a value ending in a zero byte and an all-zero value; and a case of every
 * `fieldsError`. Each case gives the struct's bytes as Compact lays them out (full size), its log version, and the
 * fields and the logged bytes expected. {@link dataOf} writes the bytes as a log's stored data: one cell of one atom in the ledger's normal
 * form (trailing zero bytes dropped), serialized by the vendored v9 ledger package, as the ledger logs it.
 *
 * Kept apart from the tests so that a topic that decodes events (spec 00084) runs the same cases.
 */

/**
 * One case: the event's type, its log version, its stored data, and what the decoder gives: the fields, and the logged
 * value's bytes (`atom`: the struct's bytes in the ledger's normal form, null where the data holds no cell of one atom).
 */
export interface DecoderCase {
  readonly name: string;
  readonly eventType: LogEventType;
  readonly version: number;
  readonly data: Uint8Array;
  readonly atom: Uint8Array | null;
  readonly expected: DecodedFields;
}

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const fill = (length: number, byte: number): Uint8Array => new Uint8Array(length).fill(byte);
const cat = (...parts: (Uint8Array | number[])[]): Uint8Array => Uint8Array.from(parts.flatMap((part) => [...part]));
/** `value` as a `Uint<128>`: 16 bytes, little-endian. */
function u128(value: bigint): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
}
/** `bytes` in the ledger's normal form: no trailing zero byte. */
export function normal(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return bytes.slice(0, end);
}

/** A log's stored data for a struct of `bytes`: one cell of one atom, declared `Bytes<declared>`, as v9 serializes it. */
export function dataOf(bytes: Uint8Array, declared = Math.max(bytes.length, 1)): Uint8Array {
  const value = v9.StateValue.newCell({ value: [normal(bytes)], alignment: [{ tag: "atom", value: { tag: "bytes", length: declared } }] });
  return v9.serializeStateValue(value);
}

/** Bytes whose every byte differs from the one before: `start`, `start + 1`, …, never 0. */
const distinct = (length: number, start: number): Uint8Array => Uint8Array.from({ length }, (_, i) => ((start + i) % 255) + 1);

const TOP = (1n << 127n) | 0x0102030405060708090a0b0c0d0e0fn;
const AMOUNT = 400_000n;

/** A field case: the struct's bytes, laid out, and its fields. */
const ok = (name: string, eventType: LogEventType, bytes: Uint8Array, fields: Record<string, unknown>): DecoderCase => ({
  name,
  eventType,
  version: 1,
  data: dataOf(bytes),
  atom: normal(bytes),
  expected: { fields: fields as never },
});
/** A case without fields: `stored` is the struct's bytes, written as a cell of one atom, or `{ data }`, stored data that holds no such cell. */
const refused = (name: string, eventType: LogEventType, version: number, stored: Uint8Array | { readonly data: Uint8Array }, fieldsError: string): DecoderCase => ({
  name,
  eventType,
  version,
  data: stored instanceof Uint8Array ? dataOf(stored) : stored.data,
  atom: stored instanceof Uint8Array ? normal(stored) : null,
  expected: { fields: null, fieldsError: fieldsError as never },
});

const N = distinct(32, 0x10);
const C = distinct(32, 0x30);
const CT = distinct(512, 0x50);
const A = distinct(32, 0x70);
const D = distinct(32, 0x90);
const T = distinct(32, 0xb0);
const K = distinct(32, 0xd0);
const Z32 = fill(32, 0);
/** `bytes` with its last byte 0. */
const endingInZero = (bytes: Uint8Array): Uint8Array => cat(bytes.subarray(0, bytes.length - 1), [0]);

const user = (key: Uint8Array) => cat([1], key, Z32);
const contract = (address: Uint8Array) => cat([0], Z32, address);

/** Every recorded case: the fields of each type, then each reason for none. */
export const DECODER_CASES: readonly DecoderCase[] = [
  ok("ShieldedSpend", "ShieldedSpend", N, { nullifier: hex(N) }),
  ok("ShieldedSpend whose nullifier ends in a zero byte", "ShieldedSpend", endingInZero(N), { nullifier: hex(endingInZero(N)) }),
  ok("ShieldedSpend all zero", "ShieldedSpend", Z32, { nullifier: hex(Z32) }),

  ok("ShieldedReceive with a ciphertext and a contract", "ShieldedReceive", cat(C, [1], CT, [1], A), { commitment: hex(C), ciphertext: hex(CT), contractAddress: hex(A) }),
  ok("ShieldedReceive with neither", "ShieldedReceive", cat(C, [0], fill(512, 0), [0], Z32), { commitment: hex(C), ciphertext: null, contractAddress: null }),
  ok("ShieldedReceive with a contract and no ciphertext", "ShieldedReceive", cat(C, [0], fill(512, 0), [1], A), { commitment: hex(C), ciphertext: null, contractAddress: hex(A) }),
  ok("ShieldedReceive whose contract ends in a zero byte", "ShieldedReceive", cat(C, [1], CT, [1], endingInZero(A)), {
    commitment: hex(C),
    ciphertext: hex(CT),
    contractAddress: hex(endingInZero(A)),
  }),

  ok("ShieldedMint with an amount, its top bit set", "ShieldedMint", cat(C, D, [1], u128(TOP)), { commitment: hex(C), domainSep: hex(D), amount: TOP }),
  ok("ShieldedMint without an amount", "ShieldedMint", cat(C, D, [0], u128(0n)), { commitment: hex(C), domainSep: hex(D), amount: null }),
  ok("ShieldedMint all zero", "ShieldedMint", fill(81, 0), { commitment: hex(Z32), domainSep: hex(Z32), amount: null }),

  ok("ShieldedBurn with an amount", "ShieldedBurn", cat(N, [1], u128(AMOUNT)), { nullifier: hex(N), amount: AMOUNT }),
  ok("ShieldedBurn without an amount", "ShieldedBurn", cat(N, [0], u128(0n)), { nullifier: hex(N), amount: null }),
  ok("ShieldedBurn with an amount of 0", "ShieldedBurn", cat(N, [1], u128(0n)), { nullifier: hex(N), amount: 0n }),

  ok("UnshieldedSpend from a user", "UnshieldedSpend", cat(user(K), D, T, u128(TOP)), {
    sender: { kind: "user", value: hex(K) },
    domainSep: hex(D),
    tokenType: hex(T),
    amount: TOP,
  }),
  ok("UnshieldedSpend from a contract", "UnshieldedSpend", cat(contract(A), D, T, u128(AMOUNT)), {
    sender: { kind: "contract", value: hex(A) },
    domainSep: hex(D),
    tokenType: hex(T),
    amount: AMOUNT,
  }),
  ok("UnshieldedSpend of 0, its shortest atom (129 bytes)", "UnshieldedSpend", cat(user(K), D, T, u128(0n)), {
    sender: { kind: "user", value: hex(K) },
    domainSep: hex(D),
    tokenType: hex(T),
    amount: 0n,
  }),
  ok("UnshieldedReceive by a user", "UnshieldedReceive", cat(user(K), D, T, u128(AMOUNT)), {
    recipient: { kind: "user", value: hex(K) },
    domainSep: hex(D),
    tokenType: hex(T),
    amount: AMOUNT,
  }),
  ok("UnshieldedReceive by a contract", "UnshieldedReceive", cat(contract(A), D, T, u128(TOP)), {
    recipient: { kind: "contract", value: hex(A) },
    domainSep: hex(D),
    tokenType: hex(T),
    amount: TOP,
  }),

  ok("UnshieldedMint, its amount's top bit set", "UnshieldedMint", cat(D, T, u128(TOP)), { domainSep: hex(D), tokenType: hex(T), amount: TOP }),
  ok("UnshieldedMint all zero", "UnshieldedMint", fill(80, 0), { domainSep: hex(Z32), tokenType: hex(Z32), amount: 0n }),

  ok("UnshieldedBurn from a user", "UnshieldedBurn", cat(user(K), T, u128(AMOUNT)), { sender: { kind: "user", value: hex(K) }, tokenType: hex(T), amount: AMOUNT }),
  ok("UnshieldedBurn from a contract", "UnshieldedBurn", cat(contract(A), T, u128(TOP)), { sender: { kind: "contract", value: hex(A) }, tokenType: hex(T), amount: TOP }),

  ok("Misc", "Misc", cat(D, distinct(256, 0x20)), { name: hex(D), payload: hex(distinct(256, 0x20)) }),
  ok("Misc whose payload ends in zero bytes", "Misc", cat(Buffer.from("mip-0018".padEnd(32, "\0")), [1, 2, 3], fill(253, 0)), {
    name: hex(cat(Buffer.from("mip-0018"), fill(24, 0))),
    payload: hex(cat([1, 2, 3], fill(253, 0))),
  }),
  ok("Misc all zero", "Misc", fill(288, 0), { name: hex(Z32), payload: hex(fill(256, 0)) }),

  ok("Paused", "Paused", fill(0, 0), {}),
  { name: "Unpaused, whatever its data holds", eventType: "Unpaused", version: 1, data: Uint8Array.of(1, 2, 3), atom: null, expected: { fields: {} } },

  refused("unknown-version: Misc of version 0", "Misc", 0, cat(D, distinct(256, 0x20)), "unknown-version"),
  refused("unknown-version: Paused of version 2", "Paused", 2, fill(0, 0), "unknown-version"),
  refused("unknown-version: ShieldedSpend of version 4294967295", "ShieldedSpend", 4_294_967_295, N, "unknown-version"),
  refused("unknown-serialization: bytes that are no tagged serialization", "ShieldedSpend", 1, { data: Uint8Array.of(1, 2, 3) }, "unknown-serialization"),
  refused(
    "unknown-serialization: a tag this build does not know",
    "Misc",
    1,
    { data: Uint8Array.from(Buffer.from(Buffer.from(dataOf(D)).toString("latin1").replace(/impact-state-value\[v2\][^:]*/, "impact-state-value[v3]"), "latin1")) },
    "unknown-serialization",
  ),
  refused("not-a-cell: a null value", "ShieldedSpend", 1, { data: v9.serializeStateValue(v9.StateValue.newNull()) }, "not-a-cell"),
  refused(
    "not-a-cell: a cell of two atoms",
    "UnshieldedMint",
    1,
    {
      data: v9.serializeStateValue(
        v9.StateValue.newCell({
          value: [D, T],
          alignment: [
            { tag: "atom", value: { tag: "bytes", length: 32 } },
            { tag: "atom", value: { tag: "bytes", length: 32 } },
          ],
        }),
      ),
    },
    "not-a-cell",
  ),
  refused("too-long: a ShieldedSpend atom of 33 bytes", "ShieldedSpend", 1, distinct(33, 1), "too-long"),
  refused("too-long: a Misc atom of 289 bytes", "Misc", 1, distinct(289, 1), "too-long"),
  refused("too-short: UnshieldedSpend of the layout before domainSep (113 bytes)", "UnshieldedSpend", 1, cat(user(K), T, u128(TOP)), "too-short"),
  refused("too-short: UnshieldedReceive of 128 bytes", "UnshieldedReceive", 1, distinct(128, 3), "too-short"),
  refused("too-short: UnshieldedBurn of 96 bytes", "UnshieldedBurn", 1, distinct(96, 3), "too-short"),
];
