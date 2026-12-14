/**
 * A custom test network's chain facts, shared by the tests that run a process over an in-memory chain on a `custom`
 * network: its genesis hash, its block 0, and its ledger table. Imports nothing of Vitest.
 */

/** A custom network's genesis hash for the tests: 32 bytes of `byte`, as `0x` hex. */
export function genesisHex(byte: number): string {
  return `0x${byte.toString(16).padStart(2, "0").repeat(32)}`;
}

/** The in-memory chain's block 0 whose hash is `genesis` (`0x` hex): the genesis of a test network. */
export function genesisBlock(genesis: string) {
  return Object.freeze({
    height: 0n,
    hash: new Uint8Array(Buffer.from(genesis.slice(2), "hex")),
    parentHash: new Uint8Array(32),
  });
}

/**
 * A custom network's ledger table (a `custom` network sets its own rows): every `spec_version` the stand-in
 * `core-block-fetch` gives is ledger v9's.
 */
export const TEST_LEDGER_TABLE = Object.freeze({
  rows: Object.freeze([Object.freeze({ specVersionMin: 0, specVersionMax: 4_294_967_295, ledger: "v9" as const })]),
});
