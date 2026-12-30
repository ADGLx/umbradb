/**
 * A committed block's `block` items made again, for a module that needs them after a restart: `core-ledger-state`
 * applies the blocks since the last reset height again (`../backbone/core-ledger-state/replay.ts`).
 *
 * The block's `on-fetch` and `on-parse` run for the parts that module requires, directly or through others, and for no
 * other part. They run as the loop runs them (`./loop.ts`), each with its process context, its block context and an
 * item sink. The items go to the caller alone: no other module sees them, nothing is written, and no point after
 * `on-parse` runs. The block is asked of the chain by the hash given, so it is the block the database stores.
 *
 * The parts are those of the range holding the height, or of the first range of the graph for a height below it: a
 * module that is active at the cursor and cannot start mid-chain required the same parts there.
 */

import type { BlockContext, ModuleDeclaration, ProcessContext } from "../modules/declaration.js";
import { requirementsOf } from "../modules/declaration.js";
import type { ResolvedGraph, ResolvedRange } from "../modules/graph.js";
import { BlockItems, blockContextOf } from "./block-context.js";
import type { BlockRef } from "./block-source.js";
import { CallbackFailure, runSchedule, scheduleAt } from "./dispatch.js";
import { UmbraError } from "../db/errors.js";

/** The parts of `range` that module `id` requires, directly or through others, by id. */
function requiredBy(range: ResolvedRange, id: string): ReadonlySet<string> {
  const parts = new Map(range.order.map((part) => [part.id, part]));
  const required = new Set<string>();
  const from = [id];
  for (let next = from.pop(); next !== undefined; next = from.pop()) {
    for (const item of requirementsOf(parts.get(next) as ModuleDeclaration)) {
      const provider = range.providerOf.get(item);
      if (provider === undefined || required.has(provider)) continue;
      required.add(provider);
      from.push(provider);
    }
  }
  return required;
}

/** What {@link blocksAgain} is made from: the process's graph and its process contexts. */
export interface BlocksAgainInput {
  readonly graph: Pick<ResolvedGraph, "ranges" | "segments" | "rangeAt">;
  contextOf(id: string): ProcessContext;
}

/**
 * What gives module `id` a committed block's context again, with the `block` items `on-fetch` and `on-parse` publish
 * (see the module comment); its `refetch` is true. Rejects with the callback's own error when it is an `UmbraError`, so
 * that an unreachable node is retried as anywhere else, and with the dispatch's `CallbackFailure` otherwise.
 */
export function blocksAgain(input: BlocksAgainInput, id: string): (block: BlockRef) => Promise<BlockContext> {
  const { graph, contextOf } = input;
  return async (block) => {
    const range = graph.rangeAt(block.height) ?? graph.ranges[0];
    const own = range?.order.find((part) => part.id === id);
    if (range === undefined || own === undefined) throw new Error(`block ${block.height} again: ${id} is not active in this process`);
    const required = requiredBy(range, id);
    const items = new BlockItems(block.height);
    const context = (part: ModuleDeclaration): BlockContext => blockContextOf(input, block, part, items.visible(), false);
    for (const point of ["on-fetch", "on-parse"] as const) {
      const { waves } = scheduleAt(range, point);
      const schedule = { point, waves: waves.map((wave) => wave.filter((part) => required.has(part.id))) };
      try {
        await runSchedule(schedule, {
          contextOf,
          invoke: (part, call) => {
            const given = context(part);
            return items.collect(part, point, (sink) => call(given, sink));
          },
        });
      } catch (error) {
        if (error instanceof CallbackFailure && error.cause instanceof UmbraError) throw error.cause;
        throw error;
      }
    }
    return context(own);
  };
}
