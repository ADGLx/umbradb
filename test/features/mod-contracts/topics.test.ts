import { describe, expect, it } from "vitest";
import { contractStatesOf } from "../../../src/backbone/core-contract-states/core-contract-states.js";
import type { ContractStateRow } from "../../../src/backbone/core-contract-states/sql.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import type { ReadHandle } from "../../../src/db/api.js";
import { MOD_CONTRACTS } from "../../../src/features/mod-contracts/mod-contracts.js";
import type { ModuleDeclaration, ProcessContext } from "../../../src/modules/declaration.js";
import { connectChannel, connectionRules } from "../../../src/runner/api-session.js";
import { listenModuleApi } from "../../../src/runner/api-socket.js";
import { asyncApiDocument } from "../../../src/runner/asyncapi.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import { TopicBus } from "../../../src/runner/topic-bus.js";
import { channelPair, until } from "../../library/channel-fixtures.js";
import { Client } from "../../library/mounted-fixtures.js";
import { blockHashAt, blockOf, hash, hex, stateRow, unusableWrite } from "./block-fixtures.js";

/**
 * `mod-contracts`' topics in the subscription protocol, on the listener's WebSocket and on a host's channel: the real
 * module's `on-db-write` runs on block contexts holding the items it reads, on a topic bus that commits each height,
 * and a client sees the acknowledgements, frames and refusals. Also the topics' entries in `/asyncapi.json`.
 */

const STATES = "mod-contracts.states";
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
const statesItem = (...rows: ContractStateRow[]): Items => ({ "contract-states": [...rows].sort((a, b) => Buffer.compare(a.address, b.address)) });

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

    it("user story 1: one message per contract per block whatever touched it, and none for a deploy that did not apply, through core-contract-states' rows", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [STATES]: { address: [hex(C), hex(D)] } }, 1);
        // The ledger-state item lists each contract the block touched once, with its keys after the block; a deploy
        // that did not apply has no keys. core-contract-states turns it into its rows.
        const ledgerState = { contracts: [{ address: C, stateKey: hash(0xa2), zswapStateKey: hash(0x01) }, { address: D, stateKey: null, zswapStateKey: null }] };
        const rows = contractStatesOf(blockOf(1n, { "ledger-state": ledgerState }));
        await s.height({ "contract-states": rows });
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
});
