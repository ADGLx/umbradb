/**
 * One height's block items, and the settings a block context carries.
 *
 * **Block items.** {@link BlockItems} holds the `block` items published for one height. A callback that may put items
 * (`on-fetch`, `on-parse`, `on-compute`) gets a sink of its own through {@link BlockItems.collect}. Its puts are
 * buffered and published, in put order, when the callback completes, and dropped when it fails.
 *
 * The buffer matters because a wave of parallel callbacks starts them one after another without waiting, and a
 * callback may put before its first `await`. A shared map would therefore show an item to a sibling that started before
 * its putter completed. With the buffer, a callback sees only the items of callbacks that completed before it started
 * ({@link BlockItems.visible}, a copy the runner takes as the callback starts).
 *
 * Only the module that declares an item with the `block` lifetime may put it, and at most once per block: a second put
 * in one callback, or a put after an earlier callback published it, is refused. A refused put throws at the put and
 * fails the callback even when the module catches it, so it counts as a callback error. A put from a sink kept past its
 * callback throws too, and is reported to the runner, since no callback is left to fail.
 *
 * **Settings.** A block context's settings are those of the calling module's revision covering the height
 * ({@link revisionAt}).
 */

import type { BlockContext, ItemSink, ModuleDeclaration, PointName, ProcessContext, Revision } from "../modules/declaration.js";
import type { ResolvedGraph } from "../modules/graph.js";
import type { BlockRef } from "./block-source.js";

/** Told of a put from a sink kept past its callback: the refusal, the module and the point of that callback. */
export type LateUse = (error: Error, module: string, point: PointName) => void;

/** The `block` items of one height (see the module comment). */
export class BlockItems {
  readonly height: bigint;
  /** The items published so far, in publication order. */
  protected readonly published = new Map<string, unknown>();
  readonly #onLateUse: LateUse;

  constructor(height: bigint, onLateUse: LateUse = () => undefined) {
    this.height = height;
    this.#onLateUse = onLateUse;
  }

  /** The items published so far: a copy, so what a callback holds does not change while it runs. */
  visible(): ReadonlyMap<string, unknown> {
    return new Map(this.published);
  }

  /**
   * Makes the items published exactly `kept` (what {@link visible} gave earlier), dropping those published since. A
   * height processed again from `on-compute` keeps only the items of `on-fetch` and `on-parse` (`./loop.ts`).
   */
  restore(kept: ReadonlyMap<string, unknown>): void {
    this.published.clear();
    for (const [item, value] of kept) this.published.set(item, value);
  }

  /**
   * Runs `body` — `part`'s callback at `point` — with a sink of its own; when `body` resolves, publishes its puts, or
   * rejects with its first refused put, if any; when `body` rejects, publishes nothing and rejects with its error.
   */
  async collect(part: ModuleDeclaration, point: PointName, body: (sink: ItemSink) => Promise<void>): Promise<void> {
    const buffer = new Map<string, unknown>();
    let running = true;
    let refused: Error | undefined;
    const sink: ItemSink = Object.freeze({
      put: (item: string, value: unknown): void => {
        const refusal = this.#refusal(part, point, item, buffer, running);
        if (refusal !== undefined) {
          if (running) refused ??= refusal;
          else this.#onLateUse(refusal, part.id, point);
          throw refusal;
        }
        buffer.set(item, value);
      },
    });
    try {
      await body(sink);
    } finally {
      running = false;
    }
    if (refused !== undefined) throw refused;
    for (const [item, value] of buffer) this.published.set(item, value);
  }

  /** Why `part` may not put `item` now, or undefined. */
  #refusal(
    part: ModuleDeclaration,
    point: PointName,
    item: string,
    buffer: ReadonlyMap<string, unknown>,
    running: boolean,
  ): Error | undefined {
    const at = `at height ${this.height}`;
    if (!running) {
      return new Error(
        `${part.id} put the item ${item} after its ${point} callback ${at} ended: a sink is valid only while its ` +
          "callback runs",
      );
    }
    if (!part.provides.some((declared) => declared.name === item && declared.lifetimes.includes("block"))) {
      return new Error(
        `${part.id} put the item ${item}, which it does not declare with the block lifetime, ${at}: a module puts ` +
          "only the block items it declares",
      );
    }
    if (buffer.has(item) || this.published.has(item)) {
      return new Error(`${part.id} put the item ${item} twice ${at}: an item is put at most once per block`);
    }
    return undefined;
  }
}

/**
 * The revision of `revisions` (one module's, in start order) covering `height`: the last whose start is at or before it
 * and whose stop, if it has one, is at or after it. A revision without a stop runs until the next one starts.
 * Undefined when none does.
 */
export function revisionAt(revisions: readonly Revision[], height: bigint): Revision | undefined {
  let covering: Revision | undefined;
  for (const revision of revisions) {
    if (revision.start <= height && (revision.stop === null || height <= revision.stop)) covering = revision;
  }
  return covering;
}

/**
 * The block context of `part`'s callback for `block`, with `items`: the settings of its revision covering the height
 * and the modules active there. `continues` says whether the block before continues into it, and the context's
 * `refetch` is its negation.
 */
export function blockContextOf(
  process: { readonly graph: Pick<ResolvedGraph, "segments">; contextOf(id: string): ProcessContext },
  block: BlockRef,
  part: ModuleDeclaration,
  items: ReadonlyMap<string, unknown>,
  continues: boolean,
): BlockContext {
  const { graph, contextOf } = process;
  return Object.freeze({
    height: block.height,
    hash: block.hash,
    parentHash: block.parentHash,
    items,
    settings: revisionAt(contextOf(part.id).revisions, block.height)?.settings ?? Object.freeze({}),
    active: (id: string) =>
      (graph.segments.get(id) ?? []).some(
        (segment) => segment.from <= block.height && (segment.to === null || block.height <= segment.to),
      ),
    refetch: !continues,
  });
}
