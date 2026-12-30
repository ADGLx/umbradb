import { describe, expect, it } from "vitest";
import { UmbraError } from "../../src/db/errors.js";
import type { BlockContext, ItemSink, ModuleDeclaration, PointCallbacks, ProcessContext } from "../../src/modules/declaration.js";
import { resolveGraph } from "../../src/modules/graph.js";
import { blocksAgain } from "../../src/runner/blocks-again.js";
import { CallbackFailure } from "../../src/runner/dispatch.js";
import { BACKBONE, consumer, CORE_BLOCK_FETCH, entry, graphInput, provider } from "../modules/graph-fixtures.js";

/**
 * A committed block's items made again for one module (`../../src/runner/blocks-again.ts`): the `on-fetch` and
 * `on-parse` of the parts it requires, through others too, run for the block asked for, and nothing else runs.
 */

type Calls = string[];

/** `part` whose callbacks at `on-fetch`, `on-parse` and the points after them record themselves; `publishes` its items. */
function noting(part: ModuleDeclaration, calls: Calls, publishes: Readonly<Record<string, (b: BlockContext) => unknown>> = {}, at: "on-fetch" | "on-parse" = "on-parse"): ModuleDeclaration {
  const points: Partial<PointCallbacks> = {
    [at]: async (_p: ProcessContext, b: BlockContext, items: ItemSink) => {
      calls.push(`${part.id} ${at} ${b.height} ${b.refetch}`);
      for (const [name, value] of Object.entries(publishes)) items.put(name, value(b));
    },
    "on-compute": async () => void calls.push(`${part.id} on-compute`),
    "on-db-write": async () => void calls.push(`${part.id} on-db-write`),
  };
  return { ...part, points };
}

const BLOCK = { height: 27n, hash: new Uint8Array(32).fill(27), parentHash: new Uint8Array(32).fill(26) };

/** fetch → parsed → results → state (the module asking), and `other`, which state does not require. */
function process(calls: Calls, change: (parts: Record<string, ModuleDeclaration>) => void = () => undefined) {
  const parts: Record<string, ModuleDeclaration> = {
    fetch: noting(CORE_BLOCK_FETCH, calls, { "block-header": (b) => `header of ${b.height}` }, "on-fetch"),
    parsed: noting(provider("parsed", ["parsed-block"]), calls, { "parsed-block": (b) => [b.items.get("block-header"), "parsed"] }),
    results: noting(provider("results", ["tx-results"], { requires: ["parsed-block"] }), calls, { "tx-results": (b) => [b.items.get("parsed-block"), "results"] }),
    other: noting(provider("other", ["other-item"]), calls, { "other-item": () => "never" }),
    state: noting(consumer("state", ["tx-results"]), calls),
  };
  change(parts);
  const own = ["parsed", "results", "other", "state"];
  const graph = resolveGraph(
    graphInput(
      own.map((id) => parts[id] as ModuleDeclaration),
      own.map((id) => entry(id, 1)),
      { backbone: BACKBONE.map((part) => (part.id === CORE_BLOCK_FETCH.id ? (parts.fetch as ModuleDeclaration) : part)) },
    ),
  );
  return blocksAgain({ graph, contextOf: () => ({ revisions: [{ start: 0n, stop: null, settings: {} }] }) as unknown as ProcessContext }, "state");
}

describe("a committed block's items made again", () => {
  it("runs on-fetch and on-parse of the parts the module requires, through others too, and no other part or point", async () => {
    const calls: Calls = [];
    const context = await process(calls)(BLOCK);
    expect(calls).toEqual(["core-block-fetch on-fetch 27 true", "parsed on-parse 27 true", "results on-parse 27 true"]);
    expect([context.height, context.hash, context.parentHash, context.refetch]).toEqual([BLOCK.height, BLOCK.hash, BLOCK.parentHash, true]);
    expect(context.items.get("tx-results")).toEqual([["header of 27", "parsed"], "results"]);
  });

  it("gives each block its own items", async () => {
    const again = process([]);
    const blocks = [21n, 22n, 23n].map((height) => ({ ...BLOCK, height }));
    const contexts = await Promise.all(blocks.map((block) => again(block)));
    expect(contexts.map((context) => context.items.get("tx-results"))).toEqual([21, 22, 23].map((h) => [[`header of ${h}`, "parsed"], "results"]));
  });

  it("rejects with a callback's own UmbraError, which the loop may retry, and with the dispatch's failure otherwise", async () => {
    const failing = (error: Error) =>
      process([], (parts) => {
        parts.fetch = { ...(parts.fetch as ModuleDeclaration), points: { "on-fetch": () => Promise.reject(error) } };
      });
    const unreachable = new UmbraError("node-unreachable", "the node is not reachable", {});
    await expect(failing(unreachable)(BLOCK)).rejects.toBe(unreachable);
    await expect(failing(new Error("a defect"))(BLOCK)).rejects.toBeInstanceOf(CallbackFailure);
  });

  it("refuses a module that is not active", async () => {
    const graph = resolveGraph(graphInput([provider("parsed", ["parsed-block"])], [entry("parsed", 1)]));
    await expect(blocksAgain({ graph, contextOf: () => ({}) as ProcessContext }, "state")(BLOCK)).rejects.toThrow(/state is not active/);
  });
});
