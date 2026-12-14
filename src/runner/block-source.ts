/**
 * The block source: the runner's only view of the chain. Through it the runner learns the cursor, the finalized head
 * and each finalized block's height, hash and parent hash. It processes heights only up to the finalized head the
 * source reports.
 *
 * The node-backed source is the backbone part `core-block-fetch` (`src/backbone/core-block-fetch/`); the in-memory one,
 * for tests and module authors, is `./in-memory-source.ts`. Both read the cursor from the cursor table of
 * `core-block-commit` (`src/backbone/core-block-commit/`), through the read they are given.
 *
 * **A source that fetches ahead.** The node source prefetches finalized blocks and keeps a queue of best blocks. While
 * the loop runs, it is given the runner's dispatch interface for its queue ({@link QueueRunner},
 * {@link BlockSource.attach}). It hands the loop each finalized height already prepared ({@link BlockSource.prepared}):
 * its `on-fetch` and `on-parse` have run and their items are published, so the loop goes on to `on-start-height` and
 * `on-compute` with them. A queued block with the finalized hash goes on to `on-compute` with its parsed data.
 *
 * The runner exposes `on-best-block` and `on-rollback` only through that interface, and never calls them itself. A
 * source without `prepared` (the in-memory one) leaves `on-fetch` and `on-parse` to the loop.
 *
 * **Two heads.** The loop reads the finalized head once per batch ({@link BlockSource.finalizedHead}) and processes
 * every height up to it before reading it again. Meanwhile the source may learn a higher one, which the process reports
 * as its finalized head, with the lag and the state from it ({@link BlockSource.latestHead}): a read of what the source
 * already holds, never a call to the chain, which changes nothing the loop reads.
 */

import type { ReadHandle } from "../db/api.js";
import type { BlockItems } from "./block-context.js";

/** A block as the runner sees it: its height, hash and parent hash. */
export interface BlockRef {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly parentHash: Uint8Array;
}

/** The runner's view of the chain. */
export interface BlockSource {
  /** The last committed block, read through `read` (the cursor table's last row); null before block S commits. */
  cursor(read: Pick<ReadHandle, "query">): Promise<BlockRef | null>;
  /** The highest height the runner may process, as a block. */
  finalizedHead(): Promise<BlockRef>;
  /**
   * The latest finalized head the source holds now, as a block; null before it holds one. It is what the source has
   * already learned — the node source's head from its finalized-heads subscription, the in-memory source's `finalize`d
   * head —, read without asking the chain or the database,
   * and it changes nothing: the heights the loop processes, the prefetch's bound and the order of a head's
   * `on-finalized` stay {@link finalizedHead}'s. It only rises. Never throws.
   */
  latestHead(): BlockRef | null;
  /**
   * Resolves when the finalized head exceeds `above`, at once if it does already; rejects with `signal`'s reason when
   * `signal` aborts, also when it was aborted before the call.
   */
  waitForHead(above: bigint, signal: AbortSignal): Promise<void>;
  /** The finalized block at `height`, at most the finalized head. */
  block(height: bigint): Promise<BlockRef>;
  /**
   * Optional (a source that fetches ahead): the loop gives the source its `QueueRunner` as each of its runs starts.
   * The source may run the queue-side points through it until the returned function is called, which the loop does when
   * the run ends: stopped, halted, or before a retry runs it again.
   */
  attach?(runner: QueueRunner): () => void;
  /**
   * Optional, with {@link attach}: the finalized block at `height` (the loop's next height, the cursor + 1), prepared:
   * its `on-fetch` and `on-parse` have run through the runner and their items are published. Rejects with the height's
   * failure: a node's, or a callback's (`CallbackFailure`), which halts at that height.
   */
  prepared?(height: bigint): Promise<PreparedBlock>;
  /** Optional: the source's conditions now, such as `finality-stall` while its queue is full. */
  conditions?(): readonly SourceCondition[];
  /**
   * Optional (a source over the node): what `/status` shows of the node besides the finalized head, namely the best
   * head it announced last and the best-block queue's length. The connection's state is the node client's.
   */
  nodeView?(): SourceNodeView;
  /**
   * Optional: closes what the source opened and ends its own work (the node source's subscriptions and queue). The process calls it once it has stopped.
   */
  close?(): Promise<void>;
}

/** A finalized block prepared ahead: the block and its `block` items, `on-fetch`'s and `on-parse`'s published. */
export interface PreparedBlock {
  readonly block: BlockRef;
  readonly items: BlockItems;
}

/**
 * The runner's dispatch interface for a source's queue, given by the finalized loop (`./loop.ts`). Each point runs
 * through the point dispatch, in the order of the range holding the block's height, with each module's process context.
 * It never runs inside the loop's own points, so the loop's misuse watch names a refused `publish` made here by its
 * module and the point the loop was then dispatching, or no point while it waits.
 */
export interface QueueRunner {
  /**
   * The last height the loop processes in this run: the core's stop, or the height before an upgrade boundary,
   * whichever is lower; null for neither. A source asks the node nothing for a height above it. Absent: no bound.
   */
  readonly lastHeight?: bigint | null;
  /**
   * `on-fetch`, then `on-parse`, for `block`: each callback with its block context and an item sink, as the loop gives
   * them. Resolves with the block's items, or rejects with the dispatch's `CallbackFailure`. Throws for a height no
   * range of the graph holds.
   */
  prepare(block: BlockRef): Promise<BlockItems>;
  /** `on-best-block` for `header`, in series, with no database handle. */
  bestBlock(header: BlockRef): Promise<void>;
  /**
   * `on-rollback` for `dropped`, lowest first, in series, with no database handle, in the range of the first.
   */
  rollback(dropped: readonly BlockRef[]): Promise<void>;
  /**
   * The hash of the block the database holds at `height` (the blocks table's row), or null. The finality check compares
   * it with the finalized block's hash.
   */
  storedHash(height: bigint): Promise<Uint8Array | null>;
}

/**
 * The condition while a source's best-block queue is full: `tipCap` blocks are queued, so new best blocks are not.
 * `height` is the highest best block the node announced.
 */
export interface FinalityStallCondition {
  readonly code: "finality-stall";
  readonly tipCap: number;
  readonly height: bigint;
}

/** A condition a block source reports. */
export type SourceCondition = FinalityStallCondition;

/** What a source over the node reports of it for `/status` ({@link BlockSource.nodeView}). */
export interface SourceNodeView {
  /** The height of the best head the node announced last (its latest new-heads notification); null before any. */
  readonly bestHead: bigint | null;
  /** How many best blocks the queue holds now: 0 while it holds none. */
  readonly queueDepth: number;
  /**
   * The last height whose ledger state root `core-ledger-state` compared with the node's and found matching in this
   * process; null before any, and without `core-ledger-state`. Absent for a source that does not know.
   */
  readonly lastRootMatch?: bigint | null;
}
