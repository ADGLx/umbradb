import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LOG_EVENT_TYPES } from "../../../src/backbone/contract-logs/sql.js";
import { contractStatesOf } from "../../../src/backbone/core-contract-states/core-contract-states.js";
import type { ContractStateRow } from "../../../src/backbone/core-contract-states/sql.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import type { ReadHandle } from "../../../src/db/api.js";
import { decodeEventFields } from "../../../src/features/mod-contracts/decode.js";
import { MOD_CONTRACTS } from "../../../src/features/mod-contracts/mod-contracts.js";
import { EventFields } from "../../../src/features/mod-contracts/schemas.js";
import type { ModuleDeclaration, ProcessContext } from "../../../src/modules/declaration.js";
import { connectChannel, connectionRules } from "../../../src/runner/api-session.js";
import { listenModuleApi } from "../../../src/runner/api-socket.js";
import { asyncApiDocument } from "../../../src/runner/asyncapi.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import { TopicBus } from "../../../src/runner/topic-bus.js";
import { channelPair, until } from "../../library/channel-fixtures.js";
import { Client } from "../../library/mounted-fixtures.js";
import { blockHashAt, blockOf, eventItems, hash, hex, logOf, NO_LOGS, stateRow, txHashAt, unusableWrite } from "./block-fixtures.js";
import { DECODER_CASES } from "./decoder-cases.js";

/**
 * `mod-contracts`' topics in the subscription protocol, on the listener's WebSocket and on a host's channel: the real
 * module's `on-db-write` runs on block contexts holding the items it reads, on a topic bus that commits each height,
 * and a client sees the acknowledgements, frames and refusals of `mod-contracts.states` and `mod-contracts.events`, and
 * the order of both in a frame. Also the topics' entries in `/asyncapi.json`.
 */

const STATES = "mod-contracts.states";
const EVENTS = "mod-contracts.events";
const C = hash(0x5c);
const D = hash(0x91);
const OTHER = hash(0x22);

const read: ReadHandle = Object.freeze({ height: 0n, query: async () => [] }) as unknown as ReadHandle;
const db = { read: <T>(body: (r: ReadHandle) => Promise<T>) => body(read) };

const context: ProcessContext = {
  items: new Map(),
  revisions: [{ start: 0n, stop: null, version: UMBRADB_VERSION, settings: {} }],
  publish: () => undefined,
  provided: () => false,
};

/** The first recorded case with fields of `type`: its stored data. */
const dataOfType = (type: string): Uint8Array => (DECODER_CASES.find((c) => c.eventType === type && c.expected.fields !== null) as { data: Uint8Array }).data;
/** The logged bytes of that case: its atom. */
const atomOfType = (type: string): Uint8Array => (DECODER_CASES.find((c) => c.eventType === type && c.expected.fields !== null) as { atom: Uint8Array }).atom;

/** The block items of one height, as `mod-contracts` reads them. */
type Items = Readonly<Record<string, unknown>>;

/** The module on a bus at height 0, served to peers; `height(items)` runs the module's `on-db-write` and commits it. */
function served() {
  const part = MOD_CONTRACTS as ModuleDeclaration;
  const bus = new TopicBus([part], 0n);
  const routes = new ApiRoutes();
  routes.check();
  const api = new ModuleApi(routes, { db, timeoutMs: 1_000, topics: bus });
  let at = 0n;
  return {
    api,
    async height(items: Items): Promise<number> {
      at += 1n;
      const b = blockOf(at, items);
      await bus.collect(part, at, (sink) => (part.points["on-db-write"] as NonNullable<typeof part.points["on-db-write"]>)(context, b, unusableWrite, sink), () => undefined);
      bus.committed({ height: at, hash: b.hash });
      return Number(at);
    },
  };
}
type Served = ReturnType<typeof served>;

/** One client of the protocol, whatever carries it. */
interface Peer {
  send(message: unknown): void;
  until(count: number): Promise<unknown[]>;
  close(): Promise<void>;
}

const CARRIERS: readonly { readonly name: string; readonly open: (served: Served) => Promise<Peer> }[] = [
  {
    name: "a host's channel (api.connect)",
    open: async ({ api }) => {
      const [mine, peer] = channelPair();
      const answers: unknown[] = [];
      peer.onMessage((text) => answers.push(JSON.parse(text)));
      const connection = connectChannel(mine, api, { rules: connectionRules({}) });
      return {
        send: (message) => peer.send(typeof message === "string" ? message : JSON.stringify(message)),
        until: async (count) => {
          await until(() => answers.length >= count, `${count} messages`, 5_000);
          return answers.slice(0, count);
        },
        close: () => connection.close(),
      };
    },
  },
  {
    name: "the listener's WebSocket (listen.api)",
    open: async ({ api }) => {
      const listener = await listenModuleApi(api, "127.0.0.1:0");
      const client = await Client.connect(`ws://127.0.0.1:${listener.port}/`);
      return {
        send: (message) => client.send(message),
        until: (count) => client.until(count, 5_000),
        close: async () => {
          await client.close();
          await listener.close();
        },
      };
    },
  },
];

const frame = (height: number, messages: readonly unknown[]) => ({ type: "height", height: String(height), hash: hex(blockHashAt(BigInt(height))), messages });
const subscribed = (height: number, ...topics: string[]) => ({ type: "subscribed", topics, height: String(height) });
const refusedWith = (code: string) => ({ type: "error", error: { code, message: expect.any(String) } });
const stateOf = (address: Uint8Array, key: Uint8Array) => ({ topic: STATES, value: { address: hex(address), stateKey: hex(key) } });
/** The `contract-states` item of `rows`, in the addresses' byte order as the core gives it. */
const statesItem = (...rows: ContractStateRow[]): Items => ({ "contract-states": [...rows].sort((a, b) => Buffer.compare(a.address, b.address)), ...NO_LOGS });

for (const carrier of CARRIERS) {
  describe(`mod-contracts' topics over ${carrier.name}`, () => {
    const withPeer = async (body: (s: Served, peer: Peer) => Promise<void>): Promise<void> => {
      const s = served();
      const peer = await carrier.open(s);
      try {
        await body(s, peer);
      } finally {
        await peer.close();
      }
    };
    const subscribe = async (peer: Peer, topics: unknown, answers: number): Promise<unknown> => {
      peer.send({ type: "subscribe", topics });
      return (await peer.until(answers))[answers - 1];
    };

    it("FR-002, user story 1: a subscriber gets one message per block that recorded its contract's state, none for other contracts, and an empty frame for a block that did not touch it", () =>
      withPeer(async (s, peer) => {
        expect(await subscribe(peer, { [STATES]: { address: [hex(C)] } }, 1)).toEqual(subscribed(0, STATES));
        // Block 1 records C and twelve other contracts.
        const others = Array.from({ length: 12 }, (_, n) => stateRow(hash(0x30 + n), hash(0x40 + n)));
        await s.height(statesItem(stateRow(C, hash(0xe1)), ...others));
        // Block 2 does not touch C.
        await s.height(statesItem(stateRow(D, hash(0xe2))));
        // Block 3: a call that left C's state as it was: the same key as block 1's.
        await s.height(statesItem(stateRow(C, hash(0xe1)), stateRow(D, hash(0xe3))));
        // Block 4: a new state.
        await s.height(statesItem(stateRow(C, hash(0xe4))));
        expect(await peer.until(5)).toEqual([
          subscribed(0, STATES),
          frame(1, [stateOf(C, hash(0xe1))]),
          frame(2, []),
          frame(3, [stateOf(C, hash(0xe1))]),
          frame(4, [stateOf(C, hash(0xe4))]),
        ]);
      }));

    it("user story 1: a deploy that did not apply gives no message, through core-contract-states' rows of the ledger-state item", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [STATES]: { address: [hex(C), hex(D)] } }, 1);
        // A contract the state after the block does not hold (a deploy that did not apply) has no keys in the
        // ledger-state item, and core-contract-states gives it no row.
        const ledgerState = { contracts: [{ address: C, stateKey: hash(0xa2), zswapStateKey: hash(0x01) }, { address: D, stateKey: null, zswapStateKey: null }] };
        const rows = contractStatesOf(blockOf(1n, { "ledger-state": ledgerState }));
        await s.height({ "contract-states": rows, ...NO_LOGS });
        expect((await peer.until(2))[1]).toEqual(frame(1, [stateOf(C, hash(0xa2))]));
      }));

    it("the ledger 8 to 9 conversion block, whose item holds every contract: one message per contract the subscriber follows", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [STATES]: { address: [hex(C), hex(D), hex(OTHER)] } }, 1);
        const every = Array.from({ length: 300 }, (_, n) => stateRow(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n >> 8 : i === 1 ? n & 0xff : 0x77)), hash(0x10)));
        await s.height(statesItem(...every, stateRow(C, hash(0xc0)), stateRow(D, hash(0xd0))));
        expect((await peer.until(2))[1]).toEqual(frame(1, [stateOf(C, hash(0xc0)), stateOf(D, hash(0xd0))]));
      }));

    it("FR-001, example 5: refuses a subscription without an address, with an address in uppercase, the list form, and more than 256 addresses; the connection keeps what it held", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [STATES]: { address: hex(C) } }, 1);
        const upper = `0x${Buffer.from(C).toString("hex").toUpperCase()}`;
        const many = Array.from({ length: 257 }, (_, n) => hex(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n >> 8 : i === 1 ? n & 0xff : 0x66))));
        const refused = [{ [STATES]: {} }, { [STATES]: { address: [upper] } }, [STATES], { [STATES]: { address: many } }];
        for (const [place, topics] of refused.entries()) expect(await subscribe(peer, topics, place + 2)).toEqual(refusedWith("invalid-request"));
        // The connection still follows C.
        await s.height(statesItem(stateRow(C, hash(0xe5)), stateRow(OTHER, hash(0xe6))));
        expect((await peer.until(6))[5]).toEqual(frame(1, [stateOf(C, hash(0xe5))]));
      }));

    it("FR-021, user story 3: a filter with C and no eventType gets every event of C in emission order; with eventType Misc, only C's Misc events", async () => {
      const s = served();
      const [every, misc] = [await carrier.open(s), await carrier.open(s)];
      try {
        expect(await subscribe(every, { [EVENTS]: { address: [hex(C)] } }, 1)).toEqual(subscribed(0, EVENTS));
        expect(await subscribe(misc, { [EVENTS]: { address: hex(C), eventType: "Misc" } }, 1)).toEqual(subscribed(0, EVENTS));
        const logs = [
          logOf(C, 0, 0, "UnshieldedReceive", dataOfType("UnshieldedReceive")),
          logOf(D, 0, 1, "Misc", dataOfType("Misc")),
          logOf(C, 1, 2, "Misc", dataOfType("Misc")),
          logOf(C, 1, 3, "Paused", new Uint8Array(0)),
          logOf(C, 1, 4, "Misc", dataOfType("Misc")),
        ];
        await s.height({ "contract-states": [], ...eventItems(1n, logs) });
        const positions = (frames: unknown[]) => (frames[1] as { messages: { topic: string; value: { address: string; logIndex: number; eventType: string } }[] }).messages.map((m) => [m.topic, m.value.address, m.value.logIndex, m.value.eventType]);
        expect(positions(await every.until(2))).toEqual([
          [EVENTS, hex(C), 0, "UnshieldedReceive"],
          [EVENTS, hex(C), 2, "Misc"],
          [EVENTS, hex(C), 3, "Paused"],
          [EVENTS, hex(C), 4, "Misc"],
        ]);
        expect(positions(await misc.until(2))).toEqual([
          [EVENTS, hex(C), 2, "Misc"],
          [EVENTS, hex(C), 4, "Misc"],
        ]);
      } finally {
        await every.close();
        await misc.close();
      }
    });

    it("example 3: a message is the event as getEvents writes it with the address; one whose fields do not decode carries fields null, fieldsError and data, and the block commits", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [EVENTS]: { address: [hex(C), hex(D)], eventType: ["Misc", "UnshieldedReceive"] } }, 1);
        const logs = [logOf(C, 0, 2, "UnshieldedReceive", dataOfType("UnshieldedReceive")), logOf(D, 1, 3, "Misc", Uint8Array.of(1, 2, 3))];
        await s.height({ "contract-states": [], ...eventItems(1n, logs, { specVersion: 2_001_100 }) });
        const [, sent] = (await peer.until(2)) as [unknown, { messages: { value: Record<string, unknown> }[] }];
        expect(sent.messages[0]?.value).toEqual({
          address: hex(C),
          height: "1",
          txIndex: 0,
          logIndex: 2,
          txHash: hex(txHashAt(1n, 0)),
          blockHash: hex(blockHashAt(1n)),
          protocolVersion: 2_001_100,
          entryPoint: { hex: "0x7472616e73666572", utf8: "transfer" },
          logicalSegment: 0,
          physicalSegment: 1,
          version: 1,
          eventType: "UnshieldedReceive",
          fields: z.encode(EventFields, decodeEventFields("UnshieldedReceive", 1, dataOfType("UnshieldedReceive")).fields as never),
          data: hex(atomOfType("UnshieldedReceive")),
        });
        expect((sent.messages[0]?.value.fields as Record<string, unknown>).amount).toMatch(/^[0-9]+$/);
        expect(sent.messages[1]?.value).toMatchObject({ address: hex(D), eventType: "Misc", fields: null, fieldsError: "unknown-serialization", data: null });
      }));

    it("order in a frame: the block's states messages, in address order, then its events messages, in emission order", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [STATES]: { address: [hex(C), hex(D)] }, [EVENTS]: { address: [hex(C), hex(D)] } }, 1);
        const logs = [logOf(D, 0, 0, "Misc", dataOfType("Misc")), logOf(C, 0, 1, "Misc", dataOfType("Misc"))];
        await s.height({ "contract-states": [stateRow(C, hash(0xa1)), stateRow(D, hash(0xa2))], ...eventItems(1n, logs) });
        const [, sent] = (await peer.until(2)) as [unknown, { messages: { topic: string; value: { address: string } }[] }];
        expect(sent.messages.map((m) => [m.topic, m.value.address])).toEqual([
          [STATES, hex(C)],
          [STATES, hex(D)],
          [EVENTS, hex(D)],
          [EVENTS, hex(C)],
        ]);
      }));

    it("FR-020, example 5: refuses an events subscription without an address, with an event type not among the 11, or an address in uppercase", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [EVENTS]: { address: [hex(C)], eventType: ["Misc"] } }, 1);
        const upper = `0x${Buffer.from(C).toString("hex").toUpperCase()}`;
        const refused = [{ [EVENTS]: { eventType: ["Misc"] } }, { [EVENTS]: { address: [hex(C)], eventType: ["Transfer"] } }, { [EVENTS]: { address: [upper] } }, [EVENTS]];
        for (const [place, topics] of refused.entries()) expect(await subscribe(peer, topics, place + 2)).toEqual(refusedWith("invalid-request"));
        // The connection keeps its filter: C's Misc events.
        await s.height({ "contract-states": [], ...eventItems(1n, [logOf(C, 0, 0, "Paused", new Uint8Array(0)), logOf(C, 0, 1, "Misc", dataOfType("Misc"))]) });
        const [sent] = (await peer.until(6)).slice(5) as [{ messages: { value: { logIndex: number } }[] }];
        expect(sent.messages.map((m) => m.value.logIndex)).toEqual([1]);
      }));
  });
}

describe("mod-contracts' topics in /asyncapi.json", () => {
  // biome-ignore lint/suspicious/noExplicitAny: the document is read as plain JSON
  const doc: any = JSON.parse(JSON.stringify(asyncApiDocument(new TopicBus([MOD_CONTRACTS as ModuleDeclaration]).declared)));
  const filters = doc.components.messages.subscribe.payload.properties.topics.properties;
  const address = { type: "string", pattern: "^0x[0-9a-f]{64}$" };

  it("FR-032: an AsyncAPI 3.0 document with the topic states, its message and its filter: address required, one value or a list of at most 256", () => {
    expect(doc.asyncapi).toBe("3.0.0");
    expect(doc.components.schemas[STATES]).toMatchObject({ required: ["topic", "value"], properties: { topic: { const: STATES } } });
    expect(doc.components.schemas[STATES].description).toContain("state");
    const value = doc.components.schemas[STATES].properties.value;
    expect(value).toMatchObject({ type: "object", required: ["address", "stateKey"], additionalProperties: false });
    expect(value.properties.address).toMatchObject(address);
    expect(value.properties.stateKey).toMatchObject(address);
    expect(filters[STATES]).toMatchObject({ type: "object", additionalProperties: false, required: ["address"] });
    expect(Object.keys(filters[STATES].properties)).toEqual(["address"]);
    expect(filters[STATES].properties.address.anyOf[1]).toMatchObject({ type: "array", minItems: 1, maxItems: 256 });
    expect(filters[STATES].properties.address.anyOf[0]).toMatchObject(address);
    const frames = doc.components.messages.height.payload.properties.messages.items.oneOf;
    expect(frames).toContainEqual({ $ref: `#/components/schemas/${STATES}` });
  });

  it("FR-032: the topic events, its message the event with the address, and its filter: address required, at most 256; eventType optional, one of the 11, at most 11", () => {
    expect(doc.components.messages.subscribe.payload.properties.topics.items).toEqual({ type: "string", enum: [STATES, EVENTS] });
    expect(doc.components.schemas[EVENTS]).toMatchObject({ required: ["topic", "value"], properties: { topic: { const: EVENTS } } });
    expect(doc.components.schemas[EVENTS].description).toContain("event");
    const frames = doc.components.messages.height.payload.properties.messages.items.oneOf;
    expect(frames).toContainEqual({ $ref: `#/components/schemas/${EVENTS}` });
    const filter = filters[EVENTS];
    expect(filter).toMatchObject({ type: "object", additionalProperties: false, required: ["address"] });
    expect(Object.keys(filter.properties)).toEqual(["address", "eventType"]);
    expect(filter.properties.address.anyOf[1]).toMatchObject({ type: "array", minItems: 1, maxItems: 256 });
    const eventType = { type: "string", enum: [...LOG_EVENT_TYPES] };
    expect(filter.properties.eventType.anyOf[0]).toMatchObject(eventType);
    expect(filter.properties.eventType.anyOf[1]).toMatchObject({ type: "array", items: eventType, minItems: 1, maxItems: 11 });
  });

  it("FR-032: each topic's description gives its catch-up order: the route from S up to the subscribed height H, then frames from H + 1", () => {
    const [states, events] = [doc.components.schemas[STATES].description, doc.components.schemas[EVENTS].description];
    expect(states).toContain("read getStates with since=S, keep the rows at or below H, the height of the subscribed answer, and apply frames from H + 1 only");
    expect(events).toContain("read getEvents with fromHeight=S+1 and toHeight=H, the height of the subscribed answer, and apply frames from H + 1 only");
  });

  it("SC-005: every reference in the document resolves within it", () => {
    const refs = JSON.stringify(doc).match(/"\$ref":"#\/[^"]+"/g) ?? [];
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      let at: unknown = doc;
      for (const part of ref.slice(10, -1).split("/")) at = (at as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
      expect(at, ref).toBeDefined();
    }
  });
});
