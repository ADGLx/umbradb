import { describe, expect, it } from "vitest";
import {
  decodeBech32m, decodeUnshieldedAddress, encodeBech32m, encodeUnshieldedAddress, unshieldedAddressPrefix,
} from "../../src/helpers/bech32m.js";

/**
 * Bech32m and the unshielded address text.
 * - BIP-350's own vectors: its valid strings whose data is whole bytes decode and encode back, the others (valid
 *   checksum, data that is not whole bytes) are refused, and so are its invalid strings.
 * - Midnight's vectors: two addresses of the wallet SDK's fixtures (their bytes with their text on `undeployed`),
 *   and the DApp connector specification's Mainnet example.
 * - what the address functions refuse: another network's address, another kind of address, another length.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));

/** BIP-350, "Test vectors for Bech32m", the valid strings that are lowercase. */
const VALID = [
  "a1lqfn3a",
  "an83characterlonghumanreadablepartthatcontainsthetheexcludedcharactersbioandnumber11sg7hg6",
  "abcdef1l7aum6echk45nj3s0wdvt2fg8x9yrzpqzd3ryx",
  "11llllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllludsr8",
  "split1checkupstagehandshakeupstreamerranterredcaperredlc445v",
  "?1v759aa",
];
/** BIP-350's invalid strings (a wrong checksum, a character outside the alphabet, no separator, too short), and a Bech32 checksum. */
const INVALID = ["qyrz8wqd2c9m", "1qyrz8wqd2c9m", "y1b0jsk6g", "lt1igcx5c0", "in1muywd", "mm1crxm3i", "au1s5cgom", "M1VUXWEZ", "16plkw9", "1p2gdwpf", "a12uel5l", "A1LQFN3A"];

/** The wallet SDK's fixtures (`unshielded-wallet/test/fixtures/ecdsaVectors.json`): a Schnorr and an ECDSA address. */
const MIDNIGHT = [
  ["8a27486764300ee8e1a54b1fd65195c0ec2c276bf6ffb65cf173b9a42f077460", "mn_addr_undeployed13gn5semyxq8w3cd9fv0av5v4crkzcfmt7mlmvh83wwu6gtc8w3squ0ry2t"],
  ["621ce499ee2d35da2a1f0d606b4c5b1eea0385a309a3c3f29a0486d0edaeac75", "mn_addr_undeployed1vgwwfx0w956a52slp4sxknzmrm4q8pdrpx3u8u56qjrdpmdw436srw9ujv"],
] as const;
/** The DApp connector specification's example of a Mainnet address. */
const MAINNET = "mn_addr1asujt0dayj4pelgq97wv75hjhscqv9epmzzpapkf8sy8c87jhh9s6e0fs3";

describe("Bech32m", () => {
  it("decodes BIP-350's valid strings of whole bytes and encodes them back", () => {
    const ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    let whole = 0;
    for (const text of VALID) {
      // A vector's data is whole bytes when its last character leaves under 5 bits of padding, all zero.
      const data = text.slice(text.lastIndexOf("1") + 1, -6);
      const padding = (data.length * 5) % 8;
      const isBytes = padding < 5 && (data.length === 0 || (ALPHABET.indexOf(data.at(-1) as string) & ((1 << padding) - 1)) === 0);
      const decoded = decodeBech32m(text);
      expect(decoded !== undefined, text).toBe(isBytes);
      if (decoded === undefined) continue;
      whole += 1;
      expect(decoded.prefix, text).toBe(text.slice(0, text.lastIndexOf("1")));
      expect(decoded.bytes, text).toHaveLength(Math.floor((data.length * 5) / 8));
      expect(encodeBech32m(decoded.prefix, decoded.bytes), text).toBe(text);
    }
    expect(whole).toBeGreaterThanOrEqual(3);
    expect(decodeBech32m("a1lqfn3a")).toEqual({ prefix: "a", bytes: new Uint8Array(0) });
  });

  it("refuses BIP-350's invalid strings, an uppercase form and a Bech32 checksum", () => {
    for (const text of INVALID) expect(decodeBech32m(text), text).toBeUndefined();
  });

  it("writes any bytes and reads them back, and one changed character is refused", () => {
    for (const length of [0, 1, 2, 5, 31, 32, 33, 64]) {
      const value = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 0xff);
      const text = encodeBech32m("mn_addr_test", value);
      expect(text).toMatch(/^mn_addr_test1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/);
      expect(hex(decodeBech32m(text)?.bytes ?? Uint8Array.of(0xff))).toBe(hex(value));
      const changed = `${text.slice(0, -1)}${text.endsWith("q") ? "p" : "q"}`;
      expect(decodeBech32m(changed), changed).toBeUndefined();
    }
    expect(() => encodeBech32m("", new Uint8Array(1))).toThrow(RangeError);
    expect(() => encodeBech32m("Mn", new Uint8Array(1))).toThrow(RangeError);
  });
});

describe("the unshielded address text", () => {
  it("has the prefix mn_addr on Mainnet and mn_addr_<network> elsewhere", () => {
    expect(["mainnet", "preprod", "preview", "stagenet", "undeployed", "testing-env"].map(unshieldedAddressPrefix)).toEqual([
      "mn_addr", "mn_addr_preprod", "mn_addr_preview", "mn_addr_stagenet", "mn_addr_undeployed", "mn_addr_testing-env",
    ]);
    for (const refused of ["", "Preprod", "a_b", "-a", "a-", "a b"]) expect(() => unshieldedAddressPrefix(refused), refused).toThrow(RangeError);
  });

  it("gives the wallet SDK's text for its address bytes, and the bytes for the text", () => {
    const prefix = unshieldedAddressPrefix("undeployed");
    for (const [address, text] of MIDNIGHT) {
      expect(encodeUnshieldedAddress(prefix, bytes(address))).toBe(text);
      expect(hex(decodeUnshieldedAddress(prefix, text) ?? new Uint8Array(0))).toBe(address);
    }
    const mainnet = decodeUnshieldedAddress("mn_addr", MAINNET);
    expect(mainnet).toHaveLength(32);
    expect(encodeUnshieldedAddress("mn_addr", mainnet as Uint8Array)).toBe(MAINNET);
  });

  it("refuses another network's address, another kind of address, another length, hex and an uppercase form", () => {
    const [address, text] = MIDNIGHT[0];
    expect(decodeUnshieldedAddress("mn_addr_preprod", text)).toBeUndefined();
    expect(decodeUnshieldedAddress("mn_addr", text)).toBeUndefined();
    expect(decodeUnshieldedAddress("mn_addr_undeployed", MAINNET)).toBeUndefined();
    expect(decodeUnshieldedAddress("mn_addr_undeployed", encodeBech32m("mn_shield-addr_undeployed", bytes(address)))).toBeUndefined();
    expect(decodeUnshieldedAddress("mn_addr_undeployed", encodeBech32m("mn_addr_undeployed", bytes(address).slice(1)))).toBeUndefined();
    expect(decodeUnshieldedAddress("mn_addr_undeployed", `0x${address}`)).toBeUndefined();
    expect(decodeUnshieldedAddress("mn_addr_undeployed", text.toUpperCase())).toBeUndefined();
    expect(() => encodeUnshieldedAddress("mn_addr", new Uint8Array(31))).toThrow(RangeError);
  });
});
