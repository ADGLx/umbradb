import { describe, expect, it } from "vitest";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { UmbraError } from "../../../src/db/errors.js";
import { z } from "zod";
import { DEFAULT_MAX_STATE_BYTES, MOD_CONTRACTS, MOD_CONTRACTS_STATES, stateMessages } from "../../../src/features/mod-contracts/mod-contracts.js";
import { StateMessage } from "../../../src/features/mod-contracts/schemas.js";
import { planTopicFilter } from "../../../src/modules/topic-filter.js";
import { blockOf, hash, hex, stateRow, unusableWrite } from "./block-fixtures.js";
import type { ProcessContext } from "../../../src/modules/declaration.js";
import type { AnyRoute } from "../../../src/modules/route.js";
import { bindInput, bindRoute } from "../../../src/runner/route-http.js";
import { resolveGraph } from "../../../src/modules/graph.js";
import { resolveDeclarations } from "../../../src/runner/resolve.js";

/**
 * `mod-contracts` as a module: its declaration (what it requires, its setting, no table), the routes it registers, the
 * topic `states` and what it emits, and the graph's refusal of it on an instance without a provider of what it
 * requires.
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
    expect(Object.keys(MOD_CONTRACTS.points)).toEqual(["on-start-api", "on-db-write"]);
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

  it("registers getState, getDeploy, getStates and getEvents from on-start-api, each a route the core binds", async () => {
    const routes: AnyRoute[] = [];
    await MOD_CONTRACTS.points["on-start-api"]?.(context({ maxStateBytes: 1024 }), { route: (route: AnyRoute) => routes.push(route) } as never);
    expect(routes.map((route) => [route.name, route.http])).toEqual([
      ["getState", { method: "GET", path: "/v1/state" }],
      ["getDeploy", { method: "GET", path: "/v1/deploy" }],
      ["getStates", { method: "GET", path: "/v1/states" }],
      ["getEvents", { method: "GET", path: "/v1/events" }],
    ]);
    // Their schemas are JSON the core can describe, and a GET's text parameters read as the schema asks.
    for (const route of routes) expect(() => bindRoute("mod-contracts", route)).not.toThrow();
    const events = bindInput("mod-contracts", routes[3] as AnyRoute, "POST");
    expect(events.inputOf({ params: { address: `0x${"ab".repeat(32)}`, types: "Misc", limit: "5", toHeight: "9" }, body: undefined })).toEqual({
      address: `0x${"ab".repeat(32)}`,
      types: ["Misc"],
      limit: 5,
      toHeight: 9n,
    });
    const states = bindInput("mod-contracts", routes[2] as AnyRoute, "POST");
    expect(states.inputOf({ params: { address: `0x${"ab".repeat(32)}`, since: "3705917", limit: "5" }, body: undefined })).toEqual({
      address: `0x${"ab".repeat(32)}`,
      since: 3_705_917n,
      limit: 5,
    });
  });

  it("declares one index, contract_logs.logs (contract_address, height, tx_index, log_index), on the item contract-logs", () => {
    expect(MOD_CONTRACTS.tableIndexes).toEqual([{ item: "contract-logs", table: "logs", columns: ["contract_address", "height", "tx_index", "log_index"] }]);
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

describe("mod-contracts' topic states", () => {
  const C = hash(0x5c);
  const D = hash(0x91);

  it("FR-001: is declared with the message { address, stateKey }, both 32 bytes as 0x lowercase hex, and a required filter on address of at most 256 values, indexed by it", () => {
    expect(MOD_CONTRACTS.topics).toContain(MOD_CONTRACTS_STATES);
    expect(MOD_CONTRACTS_STATES).toMatchObject({ name: "states", filter: { address: { max: 256 } }, indexBy: "address" });
    const plan = planTopicFilter(MOD_CONTRACTS_STATES);
    expect(plan?.fields.map((field) => [field.name, field.optional, field.max])).toEqual([["address", false, 256]]);
    expect(plan?.index).toBe(0);
    const message = { address: hex(C), stateKey: hex(hash(0xe4)) };
    expect(z.encode(StateMessage, message)).toEqual(message);
    for (const bad of [
      { address: hex(C).toUpperCase().replace("0X", "0x"), stateKey: message.stateKey },
      { address: hex(C).slice(0, -2), stateKey: message.stateKey },
      { address: hex(C), stateKey: message.stateKey.slice(2) },
      { ...message, bytes: "0x00" },
    ]) {
      expect(StateMessage.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("FR-002: emits at on-db-write one message per row of the block's contract-states item, in the item's order", async () => {
    const emitted: [unknown, unknown][] = [];
    const topics = { emit: (topic: unknown, value: unknown) => emitted.push([topic, value]) };
    const rows = [stateRow(C, hash(0x07)), stateRow(D, hash(0x08))];
    await MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, { "contract-states": rows }), unusableWrite, topics as never);
    expect(emitted).toEqual([
      [MOD_CONTRACTS_STATES, { address: hex(C), stateKey: hex(hash(0x07)) }],
      [MOD_CONTRACTS_STATES, { address: hex(D), stateKey: hex(hash(0x08)) }],
    ]);
    expect(stateMessages(rows)).toEqual(emitted.map(([, value]) => value));
    // A block that recorded no contract's state emits nothing.
    emitted.length = 0;
    await MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(10n, { "contract-states": [] }), unusableWrite, topics as never);
    expect(emitted).toEqual([]);
  });

  it("FR-003: emits from the block item alone, reading no table and loading no state, and fails a block without the item", async () => {
    // The write handle fails on any use and the process context holds no item: nothing but the block item is read.
    const topics = { emit: () => undefined };
    const rows = [stateRow(C, hash(0x07))];
    await expect(MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, { "contract-states": rows }), unusableWrite, topics as never)).resolves.toBeUndefined();
    await expect(MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, {}), unusableWrite, topics as never)).rejects.toThrow(
      "has no contract-states item",
    );
  });
});
