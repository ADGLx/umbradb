/**
 * The core module `core-chain-events`: every chain event of every block, as the `block` item `chain-events` and as
 * rows of its eight tables, each event once as its parsed fields. It is off by default and runs where the
 * configuration enables it. It may start mid-chain, since it needs nothing from earlier blocks.
 *
 * **At `on-fetch`** it asks the block source that the runner bound to its process context ({@link bindCoreChainEvents})
 * for the block's `System::Events` bytes. The node source reads them with `state_getStorage` at the block's hash, and
 * for a queued best block without retries (`src/backbone/core-block-fetch/events.ts`).
 *
 * It decodes them with the `runtime-metadata` item: the metadata of the runtime in the parent block's state. At the
 * block U that enacts a runtime upgrade, that is the old runtime's, which executed U and wrote its events
 * (`./events.ts`). Events that do not decode are reported after the source's full check of the block's runtime
 * (`checkRuntime`), since the node source gives a confirmed runtime's metadata without asking the node.
 *
 * It puts the decoded events as `chain-events` ({@link ChainEvent}, in their order), so `core-block-parsed` and
 * `core-tx-results` can read them at `on-parse`. A block without an `Events` value (block 0) has none, and its metadata
 * is not read.
 *
 * **At `on-db-write`** it stores each event by its shape (`./shapes.ts`): in its typed table when it has exactly that
 * table's shape, else in `other_events`; `TxApplied`, `TxPartialSuccess` and `UnshieldedTokens` of the protocol's shape
 * are not stored as events. Storing never stops on a shape: a shape no table takes is stored as decoded. It writes one
 * statement per table that has rows. **The tables** and every statement are in `./sql.ts`.
 *
 * The declaration ({@link CORE_CHAIN_EVENTS}) is a constant, as `core-block-fetch`'s: the source is found through the
 * process context (a `WeakMap`), so one build's declarations serve every process.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { RuntimeMetadataEntry } from "../../ledger/metadata.js";
import { type BlockContext, defineModule, type ItemSink, type ProcessContext } from "../../modules/declaration.js";
import type { BlockEventSource } from "../core-block-fetch/events.js";
import { readRuntimeMetadata, type RuntimeMetadataView } from "../core-block-fetch/metadata.js";
import { type ChainEvent, decodeChainEvents } from "./events.js";
import { CHAIN_EVENTS_SCHEMA, CHAIN_EVENTS_TABLES, CORE_CHAIN_EVENTS_MIGRATIONS, insertChainEvents } from "./sql.js";

/** The module's id. */
export const CORE_CHAIN_EVENTS_ID = "core-chain-events";

/** The `block` (and `table`) item it provides. */
export const CHAIN_EVENTS_ITEM = "chain-events";

const BOUND = new WeakMap<ProcessContext, BlockEventSource>();

/**
 * Binds `core-chain-events` to its process context `context` with the process's block source, before the loop runs.
 * Throws when `context` is bound already.
 */
export function bindCoreChainEvents(context: ProcessContext, source: BlockEventSource): void {
  if (BOUND.has(context)) throw new Error("bindCoreChainEvents: core-chain-events is bound once per process context");
  BOUND.set(context, source);
}

/** The block source bound to `p` (see {@link bindCoreChainEvents}); throws when there is none. */
export function boundEventSource(p: ProcessContext): BlockEventSource {
  const source = BOUND.get(p);
  if (source === undefined) {
    throw new Error(
      "core-chain-events ran with a process context the runner did not bind to a block source that gives a block's " +
        "events (bindCoreChainEvents): the node source and the in-memory source do",
    );
  }
  return source;
}

const VIEWS = new WeakMap<Uint8Array, RuntimeMetadataView>();

/** The metadata `bytes` read, once per metadata (the cache keys `RuntimeMetadata`'s one array per runtime). */
export function metadataView(bytes: Uint8Array, height: bigint): RuntimeMetadataView {
  let view = VIEWS.get(bytes);
  if (view === undefined) {
    try {
      view = readRuntimeMetadata(bytes);
    } catch (error) {
      throw new Error(`the runtime metadata block ${height}'s events are decoded with cannot be read: ${(error as Error).message}`, {
        cause: error,
      });
    }
    VIEWS.set(bytes, view);
  }
  return view;
}

/** The `runtime-metadata` item of `b` (`core-block-fetch`'s); throws a `TypeError` when it has none. */
export function runtimeMetadataOf(b: BlockContext, module: string): RuntimeMetadataEntry {
  const metadata = b.items.get("runtime-metadata") as Partial<RuntimeMetadataEntry> | undefined;
  if (!(metadata?.metadata instanceof Uint8Array)) {
    throw new TypeError(
      `the block at height ${b.height} has no runtime-metadata item ${module} can read: core-block-fetch puts the ` +
        "metadata of the runtime in the block's parent's state at on-fetch",
    );
  }
  return metadata as RuntimeMetadataEntry;
}

/**
 * Block `b`'s chain events: its `System::Events` from `source`, decoded with its `runtime-metadata`. Events that do not
 * decode are reported only after the source checked the block's runtime in full (`checkRuntime`), which throws
 * `metadata-mismatch` when the metadata was not the runtime that built the block.
 */
export async function chainEventsOf(source: BlockEventSource, b: BlockContext): Promise<readonly ChainEvent[]> {
  const block = { height: b.height, hash: b.hash, parentHash: b.parentHash };
  const bytes = await source.blockEvents(block);
  if (bytes === null) return Object.freeze([]);
  const metadata = runtimeMetadataOf(b, CORE_CHAIN_EVENTS_ID);
  try {
    return decodeChainEvents(metadataView(metadata.metadata, b.height), bytes, b.height);
  } catch (error) {
    await source.checkRuntime?.(block, metadata.specVersion);
    throw error;
  }
}

/** `core-chain-events`' `on-fetch` (see the module comment). */
export async function coreChainEventsOnFetch(p: ProcessContext, b: BlockContext, out: ItemSink): Promise<void> {
  out.put(CHAIN_EVENTS_ITEM, await chainEventsOf(boundEventSource(p), b));
}

/** The `chain-events` item of `b`; throws a `TypeError` naming `module` when it has none. */
export function chainEventsItemOf(b: BlockContext, module: string): readonly ChainEvent[] {
  const events = b.items.get(CHAIN_EVENTS_ITEM);
  if (!Array.isArray(events)) {
    throw new TypeError(
      `the block at height ${b.height} has no chain-events item ${module} can read: core-chain-events puts it at on-fetch`,
    );
  }
  return events as readonly ChainEvent[];
}

/** The rows of block `b`'s events, one statement per table that has rows (see the module comment). */
export async function writeEventRows(w: Pick<BlockWriteHandle, "execute">, b: BlockContext): Promise<void> {
  await insertChainEvents(w, b.height, chainEventsItemOf(b, CORE_CHAIN_EVENTS_ID));
}

/**
 * `core-chain-events` (see the module comment): a core module that requires the `block` items `block-header` and
 * `runtime-metadata` (`core-block-fetch`'s) and provides `chain-events`, a `block` item and its table.
 */
export const CORE_CHAIN_EVENTS = defineModule({
  id: CORE_CHAIN_EVENTS_ID,
  version: UMBRADB_VERSION,
  requires: ["block-header", "runtime-metadata"],
  provides: [
    {
      name: CHAIN_EVENTS_ITEM,
      lifetimes: ["block", "table"],
      table: { schema: CHAIN_EVENTS_SCHEMA, tables: [...CHAIN_EVENTS_TABLES], kind: "append-only" },
    },
  ],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: CORE_CHAIN_EVENTS_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
  points: {
    async "on-fetch"(p, b, out) {
      await coreChainEventsOnFetch(p, b, out);
    },
    async "on-db-write"(_p, b, w) {
      await writeEventRows(w, b);
    },
  },
});
