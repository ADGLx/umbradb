import { describe, expect, it } from "vitest";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { UmbraError } from "../../../src/db/errors.js";
import { DEFAULT_MAX_STATE_BYTES, MOD_CONTRACTS } from "../../../src/features/mod-contracts/mod-contracts.js";
import type { ProcessContext } from "../../../src/modules/declaration.js";
import { resolveGraph } from "../../../src/modules/graph.js";
import { resolveDeclarations } from "../../../src/runner/resolve.js";

/**
 * `mod-contracts` as a module: its declaration (what it requires, its setting, no table), the routes it registers, and
 * the graph's refusal of it on an instance without a provider of what it requires.
 */

/** A process context of the module with its own `settings`. */
const context = (settings: Record<string, unknown> = {}): ProcessContext => ({
  items: new Map<string, unknown>(),
  revisions: [{ start: 0n, stop: null, version: UMBRADB_VERSION, settings }],
  publish: () => undefined,
  provided: () => false,
});

/** The core modules an instance that serves contracts runs, from genesis. */
const CONTRACT_CORE = ["core-chain-events", "core-block-parsed", "core-tx-results", "core-ledger-state", "core-ledger-parameters", "core-contract-states", "core-contract-logs-full"];

/** The graph of `MOD_CONTRACTS` with the core modules `core`, each from 0. */
const graphOf = (core: readonly string[]) =>
  resolveGraph({
    declarations: resolveDeclarations({ userModules: [MOD_CONTRACTS] }),
    start: 0n,
    entries: [...core, "mod-contracts"].map((id) => ({ id, start: 0n, stop: null })),
    developmentOptIn: false,
    cursor: null,
  });

describe("mod-contracts' declaration", () => {
  it("is a feature module without state that requires the contract core items, and may start at any height", () => {
    expect(MOD_CONTRACTS).toMatchObject({
      id: "mod-contracts",
      requires: ["contract-states", "ledger-state", "ledger-parameters", "ledger-events", "contract-logs", "block-parsed", "blocks"],
      provides: [],
      migrations: [],
      startsMidChain: true,
    });
    expect(Object.keys(MOD_CONTRACTS.points)).toEqual(["on-start-api"]);
    expect(MOD_CONTRACTS.entry({ start: 0, config: {} }).id).toBe("mod-contracts");
    const build = resolveDeclarations({ userModules: [MOD_CONTRACTS] });
    expect(build.user.map((module) => module.id)).toEqual(["mod-contracts"]);
  });

  it("has one setting, maxStateBytes: 16 MiB by default, at least 1", () => {
    expect(MOD_CONTRACTS.configSchema.parse({})).toEqual({ maxStateBytes: DEFAULT_MAX_STATE_BYTES });
    expect(DEFAULT_MAX_STATE_BYTES).toBe(16_777_216);
    expect(MOD_CONTRACTS.configSchema.parse({ maxStateBytes: 1 })).toEqual({ maxStateBytes: 1 });
    for (const maxStateBytes of [0, -1, 1.5, "16"]) expect(MOD_CONTRACTS.configSchema.safeParse({ maxStateBytes }).success, String(maxStateBytes)).toBe(false);
  });

  it("registers getState and getDeploy from on-start-api", async () => {
    const routes: { name: string; http?: unknown }[] = [];
    await MOD_CONTRACTS.points["on-start-api"]?.(context({ maxStateBytes: 1024 }), { route: (route: { name: string; http?: unknown }) => routes.push(route) } as never);
    expect(routes.map((route) => [route.name, route.http])).toEqual([
      ["getState", { method: "GET", path: "/v1/state" }],
      ["getDeploy", { method: "GET", path: "/v1/deploy" }],
    ]);
  });
});

describe("mod-contracts on an instance", () => {
  it("resolves with the contract core modules from genesis", () => {
    expect(() => graphOf(CONTRACT_CORE)).not.toThrow();
  });

  it("is refused without core-contract-states, naming the item it misses", () => {
    let refusal: unknown;
    try {
      graphOf(CONTRACT_CORE.filter((id) => id !== "core-contract-states"));
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(UmbraError);
    expect(refusal).toMatchObject({ code: "item-no-provider", details: { module: "mod-contracts", item: "contract-states" } });
  });
});
