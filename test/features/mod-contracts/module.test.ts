import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LOG_EVENT_TYPES } from "../../../src/backbone/contract-logs/sql.js";
import { UmbraError } from "../../../src/db/errors.js";
import { z } from "zod";
import { decodeEventFields } from "../../../src/features/mod-contracts/decode.js";
import {
  DEFAULT_MAX_STATE_BYTES,
  eventBlockOf,
  eventMessageOf,
  MOD_CONTRACTS,
  MOD_CONTRACTS_EVENTS,
  MOD_CONTRACTS_STATES,
  stateMessages,
} from "../../../src/features/mod-contracts/mod-contracts.js";
import { Event, EventFields, EventMessage, StateMessage } from "../../../src/features/mod-contracts/schemas.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import type { TopicSink } from "../../../src/modules/topic.js";
import { TopicBus } from "../../../src/runner/topic-bus.js";
import { DECODER_CASES, dataOf } from "./decoder-cases.js";
import { planTopicFilter } from "../../../src/modules/topic-filter.js";
import { blockHashAt, blockOf, eventItems, hash, hex, logOf, NO_LOGS, stateRow, TRANSFER, txHashAt, unusableWrite } from "./block-fixtures.js";
import type { ProcessContext } from "../../../src/modules/declaration.js";
import type { AnyBinaryRoute, AnyRoute } from "../../../src/modules/route.js";
import { bindBinaryRoute } from "../../../src/runner/route-binary.js";
import { bindInput, bindRoute } from "../../../src/runner/route-http.js";
import { resolveGraph } from "../../../src/modules/graph.js";
import { resolveDeclarations } from "../../../src/runner/resolve.js";
import { DEFAULT_CACHE_BYTES } from "../../../src/backbone/core-contract-states/read.js";

/**
 * `mod-contracts` as a module: its declaration (what it requires, its setting, no table), the routes it registers, the
 * topic `states` and what it emits, and the graph's refusal of it on an instance without a provider of what it
 * requires.
 */

/** A process context of the module with its own `settings`. */
const context = (settings: Record<string, unknown> = {}): ProcessContext => ({
  items: new Map<string, unknown>(),
  revisions: [{ start: 0n, stop: null, version: "0.10.0", settings }],
  publish: () => undefined,
  provided: () => false,
});

/** The core modules an instance that serves contracts runs, from genesis. */
const CONTRACT_CORE = ["core-chain-events", "core-block-parsed", "core-tx-results", "core-ledger-state", "core-ledger-parameters", "core-contract-states", "core-contract-logs"];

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
      requires: ["contract-states", "ledger-state", "ledger-parameters", "ledger-events", "contract-logs", "block-parsed", "block-header", "blocks", "db"],
      provides: [],
      migrations: [],
      startsMidChain: true,
    });
    expect(Object.keys(MOD_CONTRACTS.points)).toEqual(["on-start-api", "on-db-write"]);
    expect(MOD_CONTRACTS.entry({ start: 0, config: {} }).id).toBe("mod-contracts");
    const build = resolveDeclarations({ userModules: [MOD_CONTRACTS] });
    expect(build.user.map((module) => module.id)).toEqual(["mod-contracts"]);
  });

  it("has two settings: maxStateBytes, 16 MiB by default and at least 1, and stateCacheBytes, 64 MiB by default and 0 for none", () => {
    expect(MOD_CONTRACTS.configSchema.parse({})).toEqual({ maxStateBytes: DEFAULT_MAX_STATE_BYTES, stateCacheBytes: DEFAULT_CACHE_BYTES });
    expect([DEFAULT_MAX_STATE_BYTES, DEFAULT_CACHE_BYTES]).toEqual([16_777_216, 67_108_864]);
    expect(MOD_CONTRACTS.configSchema.parse({ maxStateBytes: 1, stateCacheBytes: 0 })).toEqual({ maxStateBytes: 1, stateCacheBytes: 0 });
    for (const maxStateBytes of [0, -1, 1.5, "16"]) expect(MOD_CONTRACTS.configSchema.safeParse({ maxStateBytes }).success, String(maxStateBytes)).toBe(false);
    for (const stateCacheBytes of [-1, 1.5, "64"]) expect(MOD_CONTRACTS.configSchema.safeParse({ stateCacheBytes }).success, String(stateCacheBytes)).toBe(false);
  });

  it("registers getState, a binary route, and getStateFields, getDeploy, getStates and getEvents from on-start-api, each a route the core binds", async () => {
    const routes: AnyRoute[] = [];
    const binaryRoutes: AnyBinaryRoute[] = [];
    await MOD_CONTRACTS.points["on-start-api"]?.(context({ maxStateBytes: 1024 }), {
      route: (route: AnyRoute) => routes.push(route),
      binaryRoute: (route: AnyBinaryRoute) => binaryRoutes.push(route),
    } as never);
    expect(binaryRoutes.map((route) => [route.name, route.http])).toEqual([["getState", { method: "GET", path: "/state" }]]);
    expect(routes.map((route) => [route.name, route.http])).toEqual([
      ["getStateFields", { method: "POST", path: "/state" }],
      ["getDeploy", { method: "GET", path: "/deploy" }],
      ["getStates", { method: "GET", path: "/states" }],
      ["getEvents", { method: "GET", path: "/events" }],
    ]);
    // Their schemas are JSON the core can describe, and a GET's text parameters read as the schema asks.
    for (const route of routes) expect(() => bindRoute("mod-contracts", route)).not.toThrow();
    expect(bindBinaryRoute("mod-contracts", binaryRoutes[0] as AnyBinaryRoute).entry).toMatchObject({ contentType: "application/octet-stream", json: { type: "object" } });
    const events = bindInput("mod-contracts", routes[3] as AnyRoute);
    expect(events.inputOf({ params: { address: `0x${"ab".repeat(32)}`, types: "Misc", limit: "5", toHeight: "9" }, body: undefined })).toEqual({
      address: `0x${"ab".repeat(32)}`,
      types: ["Misc"],
      limit: 5,
      toHeight: 9n,
    });
    const states = bindInput("mod-contracts", routes[2] as AnyRoute);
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
    await MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, { "contract-states": rows, ...NO_LOGS }), unusableWrite, topics as never);
    expect(emitted).toEqual([
      [MOD_CONTRACTS_STATES, { address: hex(C), stateKey: hex(hash(0x07)) }],
      [MOD_CONTRACTS_STATES, { address: hex(D), stateKey: hex(hash(0x08)) }],
    ]);
    expect(stateMessages(rows)).toEqual(emitted.map(([, value]) => value));
    // A block that recorded no contract's state emits nothing.
    emitted.length = 0;
    await MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(10n, { "contract-states": [], ...NO_LOGS }), unusableWrite, topics as never);
    expect(emitted).toEqual([]);
  });

  it("FR-003: emits from the block item alone, reading no table and loading no state, and fails a block without the item", async () => {
    // The write handle fails on any use and the process context holds no item: nothing but the block item is read.
    const topics = { emit: () => undefined };
    const rows = [stateRow(C, hash(0x07))];
    await expect(MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, { "contract-states": rows, ...NO_LOGS }), unusableWrite, topics as never)).resolves.toBeUndefined();
    await expect(MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, {}), unusableWrite, topics as never)).rejects.toThrow(
      "has no contract-states item",
    );
  });
});

describe("mod-contracts' topic events", () => {
  const C = hash(0x5c);
  const D = hash(0x91);
  /** The first recorded case with fields of `type`: its stored data. */
  const dataOfType = (type: string): Uint8Array => (DECODER_CASES.find((c) => c.eventType === type && c.expected.fields !== null) as { data: Uint8Array }).data;
  /** The logged bytes of that case: its atom. */
  const atomOfType = (type: string): Uint8Array => (DECODER_CASES.find((c) => c.eventType === type && c.expected.fields !== null) as { atom: Uint8Array }).atom;
  /** `part`'s emits at `height` through a topic bus, which encodes each with its topic's schema as the process does. */
  const busEmits = async (height: bigint, body: (sink: TopicSink) => void) => {
    const part = MOD_CONTRACTS as ModuleDeclaration;
    const bus = new TopicBus([part], height - 1n);
    await bus.collect(part, height, async (sink) => body(sink), () => undefined);
  };

  it("FR-020: is declared with getEvents' event plus the contract's address, a required address filter of at most 256 values and an optional eventType of at most 11, indexed by address", () => {
    expect(MOD_CONTRACTS.topics).toEqual([MOD_CONTRACTS_STATES, MOD_CONTRACTS_EVENTS]);
    expect(MOD_CONTRACTS_EVENTS).toMatchObject({ name: "events", filter: { address: { max: 256 }, eventType: { optional: true, max: 11 } }, indexBy: "address" });
    const plan = planTopicFilter(MOD_CONTRACTS_EVENTS);
    expect(plan?.fields.map((field) => [field.name, field.optional, field.max])).toEqual([["address", false, 256], ["eventType", true, 11]]);
    expect(plan?.index).toBe(0);
    expect(LOG_EVENT_TYPES).toHaveLength(11);
    // The message is the event with the address first.
    expect(Object.keys(EventMessage.shape)).toEqual(["address", ...Object.keys(Event.shape)]);
    // Each filter value is read with its field's type: one of the 11 names, and an address in lowercase hex.
    expect(plan?.fields[1]?.type.safeParse("Misc").success).toBe(true);
    for (const bad of ["Transfer", "misc", ""]) expect(plan?.fields[1]?.type.safeParse(bad).success, bad).toBe(false);
    expect(plan?.fields[0]?.type.safeParse(`0x${"5C".repeat(32)}`).success).toBe(false);
  });

  it("FR-021: emits at on-db-write one message per log of the block's contract-logs item, in emission order, after the block's states messages", async () => {
    const emitted: [unknown, Record<string, unknown>][] = [];
    const topics = { emit: (topic: unknown, value: Record<string, unknown>) => emitted.push([topic, value]) };
    const logs = [
      logOf(C, 0, 0, "Misc", dataOfType("Misc")),
      logOf(D, 1, 1, "UnshieldedReceive", dataOfType("UnshieldedReceive"), { logicalSegment: 1, physicalSegment: 3 }),
      logOf(C, 1, 2, "Paused", new Uint8Array(0), { entryPoint: Uint8Array.of(0xff) }),
    ];
    const items = { "contract-states": [stateRow(C, hash(0x07))], ...eventItems(9n, logs, { specVersion: 2_001_200 }) };
    await MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, items), unusableWrite, topics as never);
    expect(emitted.map(([topic, value]) => [topic === MOD_CONTRACTS_STATES ? "states" : topic === MOD_CONTRACTS_EVENTS ? "events" : topic, value.address, value.logIndex])).toEqual([
      ["states", hex(C), undefined],
      ["events", hex(C), 0],
      ["events", hex(D), 1],
      ["events", hex(C), 2],
    ]);
    // The transaction's hash from block-parsed, the protocol version from block-header, the height and hash from the
    // block, the fields from the decoder.
    expect(emitted[2]?.[1]).toEqual({
      address: hex(D),
      height: 9n,
      txIndex: 1,
      logIndex: 1,
      txHash: hex(txHashAt(9n, 1)),
      blockHash: hex(blockHashAt(9n)),
      protocolVersion: 2_001_200,
      entryPoint: { hex: hex(TRANSFER), utf8: "transfer" },
      logicalSegment: 1,
      physicalSegment: 3,
      version: 1,
      eventType: "UnshieldedReceive",
      fields: decodeEventFields("UnshieldedReceive", 1, dataOfType("UnshieldedReceive")).fields,
      data: hex(atomOfType("UnshieldedReceive")),
    });
    expect(emitted[3]?.[1]).toMatchObject({ entryPoint: { hex: "0xff", utf8: null }, eventType: "Paused", fields: {} });
    expect(emitted[1]?.[1]).toEqual(eventMessageOf(eventBlockOf(blockOf(9n, items)), logs[0] as never));
  });

  it("FR-021: a log naming a transaction block-parsed does not hold fails the block", async () => {
    const items = { "contract-states": [], ...eventItems(9n, [logOf(C, 2, 0, "Misc", dataOfType("Misc"))], { transactions: 2 }) };
    await expect(MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(9n, items), unusableWrite, { emit: () => undefined } as never)).rejects.toThrow(
      "a contract log names transaction 2, and block-parsed holds 2",
    );
  });

  it("FR-022: every recorded case of the decoder, fields or each fieldsError, passes the topic's schema through the bus's emit", async () => {
    const logs = DECODER_CASES.map((c, index) => logOf(C, 0, index, c.eventType, c.data, { version: c.version }));
    const b = blockOf(7n, { "contract-states": [], ...eventItems(7n, logs) });
    const sent: Record<string, unknown>[] = [];
    await busEmits(7n, (sink) => {
      for (const log of logs) {
        const message = eventMessageOf(eventBlockOf(b), log);
        sink.emit(MOD_CONTRACTS_EVENTS, message);
        sent.push(message);
      }
    });
    expect(sent.map((message) => (message.fields === null ? message.fieldsError : "fields"))).toEqual(
      DECODER_CASES.map((c) => (c.expected.fields === null ? c.expected.fieldsError : "fields")),
    );
    for (const [place, c] of DECODER_CASES.entries()) {
      expect(sent[place]?.fields, c.name).toEqual(c.expected.fields);
      expect("fieldsError" in (sent[place] as object), c.name).toBe(c.expected.fields === null);
    }
  });

  it("FR-022: any data, type, version, entry point and position gives a message the topic's schema takes, so the decoder never fails the block", async () => {
    const block = eventBlockOf(blockOf(3n, { ...eventItems(3n, [], { transactions: 4 }) }));
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...LOG_EVENT_TYPES),
        fc.integer({ min: 0, max: 4_294_967_295 }),
        fc.uint8Array({ maxLength: 700 }),
        fc.boolean(),
        fc.uint8Array({ maxLength: 64 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 2_000 }),
        async (type, version, bytes, asCell, entryPoint, transaction, index) => {
          const log = logOf(D, transaction, index, type, asCell ? dataOf(bytes) : bytes, { version, entryPoint, logicalSegment: transaction, physicalSegment: transaction + 1 });
          await busEmits(3n, (sink) => sink.emit(MOD_CONTRACTS_EVENTS, eventMessageOf(block, log)));
        },
      ),
      { seed: 84_0084, numRuns: 300 },
    );
    // The fields as written are the schema's: amounts as digits.
    const message = eventMessageOf(block, logOf(D, 0, 0, "UnshieldedReceive", dataOfType("UnshieldedReceive")));
    const written = z.encode(EventMessage, message) as Record<string, unknown>;
    expect(written).toMatchObject({ address: hex(D), height: "3", fields: z.encode(EventFields, message.fields as never) });
  });

  it("an unresolved log site of the contract-logs item gives no message; the logs around it keep their numbers", async () => {
    const emitted: Record<string, unknown>[] = [];
    const topics = { emit: (_topic: unknown, value: Record<string, unknown>) => emitted.push(value) };
    const logs = [logOf(C, 0, 0, "Misc", dataOfType("Misc")), logOf(C, 0, 2, "Misc", dataOfType("Misc"))];
    const unresolved = [{ transaction: 0, index: 1, address: C, entryPoint: TRANSFER, reason: "not-a-literal" as const, segment: 0, fallible: false, call: 0, op: 3 }];
    await MOD_CONTRACTS.points["on-db-write"]?.(context(), blockOf(4n, { "contract-states": [], ...eventItems(4n, logs, { unresolved }) }), unusableWrite, topics as never);
    expect(emitted.map((message) => message.logIndex)).toEqual([0, 2]);
  });

  it("a block without logs emits no event and reads neither block-parsed nor block-header", async () => {
    const emitted: unknown[] = [];
    const topics = { emit: (_topic: unknown, value: unknown) => emitted.push(value) };
    // The block holds neither item: reading either would throw.
    const b = blockOf(5n, { "contract-states": [], ...NO_LOGS });
    expect([b.items.has("block-parsed"), b.items.has("block-header")]).toEqual([false, false]);
    await expect(MOD_CONTRACTS.points["on-db-write"]?.(context(), b, unusableWrite, topics as never)).resolves.toBeUndefined();
    expect(emitted).toEqual([]);
  });
});
