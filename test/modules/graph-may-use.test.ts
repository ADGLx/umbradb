import { describe, expect, it } from "vitest";
import { UmbraError } from "../../src/db/errors.js";
import { schemaPlan } from "../../src/modules/adapters.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { type ResolvedRange, resolveGraph } from "../../src/modules/graph.js";
import { declaration } from "./declarations.js";
import { consumer, entry, graphInput, provider, range } from "./graph-fixtures.js";

/**
 * Items a module may use (`mayUse`): where a part provides the item, it orders, closes cycles and is checked at
 * mid-chain starts like a required one; where none does, startup accepts the module. Each case has a negative
 * control: the same item in `requires` is refused, or the requirement left out changes the result.
 */

/** The error `run` throws; fails the test if it returns or throws anything but an `UmbraError`. */
function refusal(run: () => unknown): UmbraError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(UmbraError);
    return error as UmbraError;
  }
  return expect.unreachable("expected a refusal");
}

/** The ids of a range's modules, the backbone left out. */
const modulesOf = (resolved: ResolvedRange | undefined): string[] =>
  (resolved?.order ?? []).filter((part) => !part.id.startsWith("core-")).map((part) => part.id);

/** A reader of `block-header` that also reads `meta` when some part provides it. Its id sorts before the provider's. */
const READER = consumer("a-reader", ["block-header"], { mayUse: ["meta"] });
const META = provider("z-meta", ["meta"]);

describe("an optional item without a provider", () => {
  it("is accepted where a required one is refused with item-no-provider", () => {
    const graph = resolveGraph(graphInput([READER], [entry("a-reader", 1)]));
    expect(modulesOf(graph.rangeAt(1n))).toEqual(["a-reader"]);
    expect(graph.rangeAt(1n)?.providerOf.has("meta")).toBe(false);

    const required = consumer("a-reader", ["block-header", "meta"]);
    expect(refusal(() => resolveGraph(graphInput([required], [entry("a-reader", 1)]))).code).toBe("item-no-provider");
  });

  it("is accepted when its provider is in the build without an entry", () => {
    expect(() => resolveGraph(graphInput([READER, META], [entry("a-reader", 1)]))).not.toThrow();
  });
});

describe("an optional item with a provider", () => {
  it("orders the module after its provider, in the range and at startup", () => {
    const graph = resolveGraph(graphInput([READER, META], [entry("a-reader", 1), entry("z-meta", 1)]));
    expect(modulesOf(graph.rangeAt(1n))).toEqual(["z-meta", "a-reader"]);
    expect(graph.modules.map((part) => part.id).slice(-2)).toEqual(["z-meta", "a-reader"]);

    // Negative control: without the optional item, ids decide.
    const plain = consumer("a-reader", ["block-header"]);
    const unordered = resolveGraph(graphInput([plain, META], [entry("a-reader", 1), entry("z-meta", 1)]));
    expect(modulesOf(unordered.rangeAt(1n))).toEqual(["a-reader", "z-meta"]);
  });

  it("waits for the provider only where it is active, where a required item is refused with item-not-available", () => {
    const entries = [entry("a-reader", 1), entry("z-meta", 1, 99)];
    const graph = resolveGraph(graphInput([READER, META], entries));
    expect(graph.ranges.map((r) => r.range)).toEqual([range(1, 99), range(100, null)]);
    expect(modulesOf(graph.rangeAt(1n))).toEqual(["z-meta", "a-reader"]);
    expect(modulesOf(graph.rangeAt(100n))).toEqual(["a-reader"]);

    const required = consumer("a-reader", ["block-header", "meta"]);
    const error = refusal(() => resolveGraph(graphInput([required, META], entries)));
    expect(error.code).toBe("item-not-available");
    expect(error.details).toMatchObject({ module: "a-reader", item: "meta", range: range(100, null) });
  });

  it("closes a cycle, which is refused with graph-cycle", () => {
    const a = declaration("a", { mayUse: ["b-out"], provides: [{ name: "a-out", lifetimes: ["block"] }], migrations: [] });
    const b = declaration("b", { requires: ["a-out"], provides: [{ name: "b-out", lifetimes: ["block"] }], migrations: [] });
    const error = refusal(() => resolveGraph(graphInput([a, b], [entry("a", 1), entry("b", 1)])));
    expect(error.code).toBe("graph-cycle");
    expect(error.details).toMatchObject({ modules: ["a", "b"], items: ["b-out", "a-out"] });

    // Negative control: without b, a's optional item is absent and nothing waits.
    expect(() => resolveGraph(graphInput([a, b], [entry("a", 1)]))).not.toThrow();
  });

  it("is checked at a mid-chain start: a provider starting with the module must promise one too", () => {
    const slow = provider("z-meta", ["meta"], { startsMidChain: false });
    const entries = [entry("a-reader", 50), entry("z-meta", 50)];
    const error = refusal(() => resolveGraph(graphInput([READER, slow], entries)));
    expect(error.code).toBe("cannot-start-mid-chain");
    expect(error.details).toMatchObject({ module: "a-reader", item: "meta", provider: "z-meta" });

    // Negative control: without the optional item, only the provider's own start is refused.
    const plain = consumer("a-reader", ["block-header"]);
    const own = refusal(() => resolveGraph(graphInput([plain, slow], entries)));
    expect(own.details).toMatchObject({ module: "z-meta" });
    expect(own.details).not.toHaveProperty("item");
  });
});

describe("the schema plan", () => {
  it("grants the provider's functions to a module that reads its table item optionally", () => {
    // `declaration` provides the table item `<id>-rows` in the module's own schema.
    const tables = declaration("tables");
    const reader = (rest: Partial<ModuleDeclaration>) => consumer("reader", ["block-header"], rest);
    const planOf = (d: ModuleDeclaration) => schemaPlan(resolveGraph(graphInput([tables, d], [entry("tables", 1), entry("reader", 1)])).modules);

    const plan = planOf(reader({ mayUse: ["tables-rows"] }));
    expect(plan.functionUsers(plan.writeSchema("tables"))).toContain(plan.writeRole("reader"));
    const without = planOf(reader({}));
    expect(without.functionUsers(without.writeSchema("tables"))).not.toContain(without.writeRole("reader"));
  });
});
