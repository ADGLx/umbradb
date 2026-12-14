/**
 * Bech32m (BIP-350): text of a human-readable part, the separator `1`, and data with a six-character checksum, as
 * Midnight writes its addresses. A core helper for a module that takes or gives one, over `@scure/base`'s codec (the
 * one the wallet SDK's address package uses).
 *
 * - **No length limit.** BIP-173's limit of 90 characters does not apply to Midnight addresses, whose network
 *   identifier is unbounded and whose shielded addresses are longer; a caller checks the length of the bytes it
 *   expects.
 * - **Lowercase only.** {@link encodeBech32m} writes lowercase, and {@link decodeBech32m} refuses any uppercase
 *   letter (which BIP-350 would accept in an all-uppercase string), so a value has one text form and two texts of one
 *   value never differ.
 * - {@link unshieldedAddressPrefix}, {@link encodeUnshieldedAddress} and {@link decodeUnshieldedAddress} are the
 *   unshielded payment address: the 32 address bytes under `mn_addr` on Mainnet and `mn_addr_<network>` elsewhere.
 */

import { bech32m } from "@scure/base";

/** A human-readable part this module writes and reads: printable ASCII without uppercase letters, 1 character or more. */
const isPrefix = (prefix: string): boolean => /^[\x21-\x40\x5b-\x7e]+$/.test(prefix);

/** `bytes` under `prefix` as Bech32m text, lowercase. Throws for a prefix that is empty or not lowercase ASCII. */
export function encodeBech32m(prefix: string, bytes: Uint8Array): string {
  if (!isPrefix(prefix)) throw new RangeError("a Bech32m prefix is printable ASCII without uppercase letters, 1 character or more");
  return bech32m.encode(prefix, bech32m.toWords(bytes), false);
}

/**
 * The prefix and bytes of Bech32m `text`, or undefined when it is not one: an uppercase letter, no separator, a
 * character outside the alphabet, a wrong checksum (a Bech32 one included), or padding that is not zero bits.
 */
export function decodeBech32m(text: string): { prefix: string; bytes: Uint8Array } | undefined {
  if (text !== text.toLowerCase()) return undefined;
  try {
    const decoded = bech32m.decodeToBytes(text, false);
    return { prefix: decoded.prefix, bytes: decoded.bytes };
  } catch {
    return undefined;
  }
}

/** The bytes of an unshielded address. */
export const UNSHIELDED_ADDRESS_BYTES = 32;

/** A network identifier as an address's prefix carries it: lowercase letters, digits and hyphens. */
export const NETWORK_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * The prefix of an unshielded address on the network `networkId`: `mn_addr` on `mainnet`, whose identifier is left
 * out, and `mn_addr_<networkId>` on any other. Throws for an identifier that is not {@link NETWORK_ID_PATTERN}'s.
 */
export function unshieldedAddressPrefix(networkId: string): string {
  if (!NETWORK_ID_PATTERN.test(networkId)) throw new RangeError("a network identifier is lowercase letters, digits and hyphens");
  return networkId === "mainnet" ? "mn_addr" : `mn_addr_${networkId}`;
}

/** The 32 address bytes as the unshielded address text of `prefix` ({@link unshieldedAddressPrefix}). */
export function encodeUnshieldedAddress(prefix: string, address: Uint8Array): string {
  if (address.length !== UNSHIELDED_ADDRESS_BYTES) throw new RangeError(`an unshielded address is ${UNSHIELDED_ADDRESS_BYTES} bytes, not ${address.length}`);
  return encodeBech32m(prefix, address);
}

/**
 * The 32 bytes of the unshielded address `text`, or undefined when it is not an unshielded address of `prefix`: not
 * Bech32m, another prefix (another network's address, or another kind of address), or not 32 bytes.
 */
export function decodeUnshieldedAddress(prefix: string, text: string): Uint8Array | undefined {
  const decoded = decodeBech32m(text);
  return decoded !== undefined && decoded.prefix === prefix && decoded.bytes.length === UNSHIELDED_ADDRESS_BYTES ? decoded.bytes : undefined;
}
