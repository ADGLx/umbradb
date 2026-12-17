import { type ContractLog, contractLogsBlock, type UnresolvedLogSite } from "../../../src/backbone/contract-logs/contract-logs.js";
import type { ContractStateRow } from "../../../src/backbone/core-contract-states/sql.js";
import type { LogEventType } from "../../../src/ledger/types.js";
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

/** The `contract-logs` item of a block that logged no event. */
export const NO_LOGS: Readonly<Record<string, unknown>> = Object.freeze({ "contract-logs": contractLogsBlock([]) });

/** The entry point `transfer`, as bytes. */
export const TRANSFER = new TextEncoder().encode("transfer");

/** The hash of transaction `index` of the block at `height` in these fixtures. */
export const txHashAt = (height: bigint, index: number): Uint8Array => hash(0x20 + index).map((byte, i) => (i === 0 ? Number(height & 0xffn) : byte));

/** A log of `address` in transaction `transaction`, numbered `index` in its block, of `eventType` with `data`. */
export function logOf(
  address: Uint8Array,
  transaction: number,
  index: number,
  eventType: LogEventType,
  data: Uint8Array,
  options: { readonly version?: number; readonly entryPoint?: Uint8Array; readonly logicalSegment?: number; readonly physicalSegment?: number } = {},
): ContractLog {
  return { transaction, index, address, entryPoint: options.entryPoint ?? TRANSFER, logicalSegment: options.logicalSegment ?? 0, physicalSegment: options.physicalSegment ?? 1, version: options.version ?? 1, eventType, data };
}

/**
 * The items a block of `logs` gives the events topic: `contract-logs` (with `unresolved` sites, as the development-only
 * provider gives them), `block-parsed` with `transactions` transactions and `block-header` with `specVersion`.
 */
export function eventItems(
  height: bigint,
  logs: readonly ContractLog[],
  options: { readonly transactions?: number; readonly specVersion?: number; readonly unresolved?: readonly UnresolvedLogSite[] } = {},
): Readonly<Record<string, unknown>> {
  return {
    "contract-logs": contractLogsBlock(logs, options.unresolved ?? []),
    "block-parsed": { ledger: "v9", transactions: Array.from({ length: options.transactions ?? 2 }, (_, index) => ({ index, hash: txHashAt(height, index) })) },
    "block-header": { specVersion: options.specVersion ?? 2_001_100, timestampMs: 1_764_321_156_000n },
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
