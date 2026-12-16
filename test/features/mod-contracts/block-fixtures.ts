import type { ContractStateRow } from "../../../src/backbone/core-contract-states/sql.js";
import type { BlockContext } from "../../../src/modules/declaration.js";

/**
 * Block contexts for `mod-contracts`' `on-db-write`, built from the block items it reads, and a write handle that
 * fails on any use: the module emits from the block items alone. Imports nothing of Vitest.
 */

/** 32 bytes of `byte`. */
export const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);

/** Bytes as `0x` and lowercase hex. */
export const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** The hash of the block at `height` in these fixtures. */
export const blockHashAt = (height: bigint): Uint8Array => hash(0x80 + (Number(height) % 0x80));

/** A block context at `height` holding `items`, with the fixtures' hash. */
export function blockOf(height: bigint, items: Readonly<Record<string, unknown>>): BlockContext {
  return {
    height,
    hash: blockHashAt(height),
    parentHash: blockHashAt(height - 1n),
    items: new Map(Object.entries(items)),
    settings: {},
    active: () => true,
    continues: true,
  };
}

/** A `contract-states` row of `address` with the state key `stateKey`. */
export const stateRow = (address: Uint8Array, stateKey: Uint8Array): ContractStateRow => ({ address, stateKey, zswapStateKey: hash(0x01) });

/** A write handle whose every property fails the test: proof that nothing is read or written through it. */
export const unusableWrite = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(`the write handle was used (${String(property)}): the module emits from block items alone`);
    },
  },
) as never;
