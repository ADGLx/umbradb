import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineArea } from "../../src/modules/area.js";
import type { ReadHandle } from "../../src/db/api.js";
import { uintText } from "../../src/helpers/bigint-text.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { defineTopic, type Topic, type TopicSink } from "../../src/modules/topic.js";
import { connectChannel, connectionRules } from "../../src/runner/api-session.js";
import { listenModuleApi } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { TopicBus } from "../../src/runner/topic-bus.js";
import { channelPair, until } from "../library/channel-fixtures.js";
import { Client } from "../library/mounted-fixtures.js";

/**
 * Topic filters in the subscription protocol (spec 00080), on the listener's WebSocket and on a host's channel: the
 * spec's examples 2 to 7 as a client sees them — acknowledgements, frames and error codes — and the cases of its user
 * stories 1 to 5. The module's `on-db-write` here only calls `emit(topic, value)`.
 */

const bytes32Hex = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = (byte: string) => `0x${byte.repeat(32)}`;
const [A1, A2, A3, ELSE] = [address("1f"), address("77"), address("c0"), address("9d")];
const [NATIVE, TOKEN] = [address("00"), address("5c")];
const Output = z.strictObject({ value: uintText(128) });

// Areas named as the modules, so each topic id is `<module>.<name>`.
const UNSHIELDED_AREA = defineArea({ name: "mod-unshielded" });
const DUST_AREA = defineArea({ name: "mod-dust" });
const EXAMPLE_AREA = defineArea({ name: "example-module" });
const CHANGES = defineTopic(UNSHIELDED_AREA, "changes", z.strictObject({ address: bytes32Hex, spent: z.array(Output), created: z.array(Output) }), {
  filter: { address: { max: 256 } },
  indexBy: "address",
});
const GENERATIONS = defineTopic(DUST_AREA, "generations", z.strictObject({ generation: z.int() }));
const TYPED = defineTopic(EXAMPLE_AREA, "changes", z.strictObject({ address: bytes32Hex, tokenTypes: z.array(bytes32Hex) }), {
  filter: { address: { max: 256 }, tokenTypes: { optional: true } },
  indexBy: "address",
});
const TRANSFERS = defineTopic(EXAMPLE_AREA, "transfers", z.strictObject({ address: bytes32Hex, amount: uintText(128) }), { filter: { address: { optional: true } }, indexBy: "address" });
const SUPPLY = defineTopic(EXAMPLE_AREA, "supply", z.strictObject({ token: uintText(64), supply: uintText(128) }), { filter: { token: { max: 64 } }, indexBy: "token" });

const UNSHIELDED = { id: "mod-unshielded", topics: [CHANGES] } as unknown as ModuleDeclaration;
const DUST = { id: "mod-dust", topics: [GENERATIONS] } as unknown as ModuleDeclaration;
const EXAMPLE = { id: "example-module", topics: [TYPED, TRANSFERS, SUPPLY] } as unknown as ModuleDeclaration;

const read: ReadHandle = Object.freeze({ height: 0n, query: async () => [] }) as unknown as ReadHandle;
const db = { read: <T>(body: (r: ReadHandle) => Promise<T>) => body(read) };
const HASH = Uint8Array.of(0xab);

const change = (of: string, value = 1n) => ({ address: of, spent: [], created: [{ value }] });
const written = (of: string, value = "1") => ({ address: of, spent: [], created: [{ value }] });
const frame = (height: number, messages: readonly unknown[]) => ({ type: "height", height: String(height), hash: "0xab", messages });
const subscribed = (height: number, ...topics: string[]) => ({ type: "subscribed", topics, height: String(height) });
const refusedWith = (code: string) => ({ type: "error", error: { code, message: expect.any(String) } });

/** One client of the protocol, whatever carries it. */
interface Peer {
  /** Sends `message`: a text as it is, anything else as JSON. */
  send(message: unknown): void;
  /** Its first `count` answers and frames, once it has them. */
  until(count: number): Promise<unknown[]>;
  close(): Promise<void>;
}

/** The three modules on a bus at height 0, served to peers; `height(...)` runs one height's emits and commits it. */
function served() {
  const bus = new TopicBus([UNSHIELDED, DUST, EXAMPLE], 0n);
  const routes = new ApiRoutes();
  routes.check();
  const api = new ModuleApi(routes, { db, timeoutMs: 1_000, topics: bus });
  let at = 0n;
  return {
    bus,
    api,
    async height(...writes: readonly (readonly [ModuleDeclaration, (sink: TopicSink) => void])[]): Promise<number> {
      at += 1n;
      for (const [part, body] of writes) await bus.collect(part, at, async (sink) => body(sink), () => undefined);
      bus.committed({ height: at, hash: HASH });
      return Number(at);
    },
  };
}

type Served = ReturnType<typeof served>;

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

const id = (_part: ModuleDeclaration, topic: Topic) => `${topic.area.name}.${topic.name}`;
const CHANGES_ID = id(UNSHIELDED, CHANGES);
const GENERATIONS_ID = id(DUST, GENERATIONS);

for (const carrier of CARRIERS) {
  describe(`topic filters over ${carrier.name}`, () => {
    /** Runs `body` with a served bus and one peer on this carrier, closing the peer after it. */
    const withPeer = async (body: (s: Served, peer: Peer) => Promise<void>): Promise<void> => {
      const s = served();
      const peer = await carrier.open(s);
      try {
        await body(s, peer);
      } finally {
        await peer.close();
      }
    };
    /** A subscribe that is answered: waits for the answer, so the next height is committed after it. */
    const subscribe = async (peer: Peer, topics: unknown, answers: number): Promise<unknown> => {
      peer.send({ type: "subscribe", topics });
      return (await peer.until(answers))[answers - 1];
    };

    it("example 2: a wallet follows its addresses, gets their messages only, then sets a wider filter", () =>
      withPeer(async (s, peer) => {
        expect(await subscribe(peer, { [CHANGES_ID]: { address: [A1, A2] } }, 1)).toEqual(subscribed(0, CHANGES_ID));
        // The block touches forty other addresses beside the wallet's.
        const others = Array.from({ length: 40 }, (_, n) => address((n + 0x80).toString(16)));
        await s.height([UNSHIELDED, (sink) => {
          for (const other of others.slice(0, 20)) sink.emit(CHANGES, change(other));
          sink.emit(CHANGES, change(A1, 5n));
          for (const other of others.slice(20)) sink.emit(CHANGES, change(other));
        }]);
        await s.height([UNSHIELDED, (sink) => sink.emit(CHANGES, change(A3))]);
        // A third account: the subscribe sets the topic's whole filter.
        expect(await subscribe(peer, { [CHANGES_ID]: { address: [A1, A2, A3] } }, 4)).toEqual(subscribed(2, CHANGES_ID));
        await s.height([UNSHIELDED, (sink) => {
          sink.emit(CHANGES, change(A3, 7n));
          sink.emit(CHANGES, change(A2, 8n));
        }]);
        expect(await peer.until(5)).toEqual([
          subscribed(0, CHANGES_ID),
          frame(1, [{ topic: CHANGES_ID, value: written(A1, "5") }]),
          frame(2, []),
          subscribed(2, CHANGES_ID),
          frame(3, [{ topic: CHANGES_ID, value: written(A3, "7") }, { topic: CHANGES_ID, value: written(A2, "8") }]),
        ]);
      }));

    it("user story 1: two subscribers with different addresses each get their own message", async () => {
      const s = served();
      const [first, second] = [await carrier.open(s), await carrier.open(s)];
      try {
        await subscribe(first, { [CHANGES_ID]: { address: [A1] } }, 1);
        await subscribe(second, { [CHANGES_ID]: { address: [A2] } }, 1);
        await s.height([UNSHIELDED, (sink) => {
          for (const of of [A1, A2, A3]) sink.emit(CHANGES, change(of));
        }]);
        expect((await first.until(2))[1]).toEqual(frame(1, [{ topic: CHANGES_ID, value: written(A1) }]));
        expect((await second.until(2))[1]).toEqual(frame(1, [{ topic: CHANGES_ID, value: written(A2) }]));
      } finally {
        await first.close();
        await second.close();
      }
    });

    it("example 3: topics with and without a filter on one connection, one value without a list, the list form", () =>
      withPeer(async (s, peer) => {
        expect(await subscribe(peer, { [GENERATIONS_ID]: {}, [CHANGES_ID]: { address: A1 } }, 1)).toEqual(subscribed(0, GENERATIONS_ID, CHANGES_ID));
        await s.height(
          [UNSHIELDED, (sink) => {
            sink.emit(CHANGES, change(ELSE));
            sink.emit(CHANGES, change(A1));
          }],
          [DUST, (sink) => sink.emit(GENERATIONS, { generation: 4 })],
        );
        peer.send({ type: "unsubscribe", topics: [CHANGES_ID] });
        expect(await peer.until(3)).toEqual([
          subscribed(0, GENERATIONS_ID, CHANGES_ID),
          frame(1, [{ topic: CHANGES_ID, value: written(A1) }, { topic: GENERATIONS_ID, value: { generation: 4 } }]),
          { type: "unsubscribed", topics: [GENERATIONS_ID] },
        ]);
        // The filter went with the topic: its messages are no longer sent.
        await s.height([UNSHIELDED, (sink) => sink.emit(CHANGES, change(A1))]);
        expect((await peer.until(4))[3]).toEqual(frame(2, []));
        // Today's form, a list, means `{}` for each id.
        expect(await subscribe(peer, [GENERATIONS_ID, id(EXAMPLE, TRANSFERS)], 5)).toEqual(subscribed(2, GENERATIONS_ID, id(EXAMPLE, TRANSFERS)));
        expect(await subscribe(peer, { [GENERATIONS_ID]: {}, [id(EXAMPLE, TRANSFERS)]: {} }, 6)).toEqual(subscribed(2, GENERATIONS_ID, id(EXAMPLE, TRANSFERS)));
      }));

    it("example 4: two filter fields, each of which must share a value with the message's field", () =>
      withPeer(async (s, peer) => {
        const topic = id(EXAMPLE, TYPED);
        await subscribe(peer, { [topic]: { address: [A1], tokenTypes: [NATIVE] } }, 1);
        const emitted = [
          { address: A1, tokenTypes: [NATIVE] },
          { address: A1, tokenTypes: [NATIVE, TOKEN] },
          { address: A1, tokenTypes: [TOKEN] },
          { address: ELSE, tokenTypes: [NATIVE] },
        ];
        const emit: [ModuleDeclaration, (sink: TopicSink) => void] = [EXAMPLE, (sink) => {
          for (const value of emitted) sink.emit(TYPED, value);
        }];
        await s.height(emit);
        expect((await peer.until(2))[1]).toEqual(frame(1, emitted.slice(0, 2).map((value) => ({ topic, value }))));
        // With the address alone, the first three.
        await subscribe(peer, { [topic]: { address: [A1] } }, 3);
        await s.height(emit);
        expect((await peer.until(4))[3]).toEqual(frame(2, emitted.slice(0, 3).map((value) => ({ topic, value }))));
      }));

    it("example 5: an optional index field serves one address or every message", () =>
      withPeer(async (s, peer) => {
        const topic = id(EXAMPLE, TRANSFERS);
        const emit: [ModuleDeclaration, (sink: TopicSink) => void] = [EXAMPLE, (sink) => {
          sink.emit(TRANSFERS, { address: A1, amount: 3n });
          sink.emit(TRANSFERS, { address: A2, amount: 4n });
        }];
        expect(await subscribe(peer, { [topic]: {} }, 1)).toEqual(subscribed(0, topic));
        await s.height(emit);
        expect(await subscribe(peer, { [topic]: { address: [A1] } }, 3)).toEqual(subscribed(1, topic));
        await s.height(emit);
        const [ofA1, ofA2] = [{ topic, value: { address: A1, amount: "3" } }, { topic, value: { address: A2, amount: "4" } }];
        expect((await peer.until(4)).filter((_, place) => place === 1 || place === 3)).toEqual([frame(1, [ofA1, ofA2]), frame(2, [ofA1])]);
      }));

    it("example 6: a field of another type takes its values as that type reads them, 17 and \"17\" alike", () =>
      withPeer(async (s, peer) => {
        const topic = id(EXAMPLE, SUPPLY);
        expect(await subscribe(peer, { [topic]: { token: [17, "42"] } }, 1)).toEqual(subscribed(0, topic));
        await s.height([EXAMPLE, (sink) => {
          sink.emit(SUPPLY, { token: 17n, supply: 24_000_000_000_000_000n });
          sink.emit(SUPPLY, { token: 18n, supply: 1n });
        }]);
        expect((await peer.until(2))[1]).toEqual(frame(1, [{ topic, value: { token: "17", supply: "24000000000000000" } }]));
        // An integer beyond 2^53 as a JSON number is read exactly.
        peer.send(`{"type":"subscribe","topics":{"${topic}":{"token":18446744073709551615}}}`);
        expect((await peer.until(3))[2]).toEqual(subscribed(1, topic));
        await s.height([EXAMPLE, (sink) => {
          sink.emit(SUPPLY, { token: 2n ** 64n - 1n, supply: 2n });
          sink.emit(SUPPLY, { token: 2n ** 64n - 2n, supply: 3n });
        }]);
        expect((await peer.until(4))[3]).toEqual(frame(2, [{ topic, value: { token: "18446744073709551615", supply: "2" } }]));
      }));

    it("example 7: refuses a subscription the declaration does not take, and the connection holds what it held", () =>
      withPeer(async (s, peer) => {
        await subscribe(peer, { [CHANGES_ID]: { address: [A1] } }, 1);
        const refusals: { readonly topics: unknown; readonly code: string; readonly says: string }[] = [
          { topics: { [CHANGES_ID]: { address: [A1.toUpperCase().replace("0X", "0x")] } }, code: "invalid-request", says: `the filter of ${CHANGES_ID} is refused, address[0]: ` },
          { topics: { [CHANGES_ID]: { address: Array.from({ length: 257 }, (_, n) => `0x${n.toString(16).padStart(64, "0")}`) } }, code: "invalid-request", says: "address: 257 values, where the topic takes at most 256" },
          { topics: { [CHANGES_ID]: { address: [A2], spent: [] } }, code: "invalid-request", says: `the filter of ${CHANGES_ID} is refused, spent: not a filter field` },
          { topics: [CHANGES_ID], code: "invalid-request", says: `the filter of ${CHANGES_ID} is refused, address: the topic requires this field` },
          { topics: { [CHANGES_ID]: {} }, code: "invalid-request", says: "address: the topic requires this field" },
          { topics: { [CHANGES_ID]: { address: [] } }, code: "invalid-request", says: "address: a field named gives at least one value" },
          { topics: { [CHANGES_ID]: [A2] }, code: "invalid-request", says: "a filter is an object" },
          { topics: { [GENERATIONS_ID]: { address: [A2] } }, code: "invalid-request", says: `the filter of ${GENERATIONS_ID} is refused, address: the topic declares no filter and takes {} only` },
          { topics: { "mod-unshielded.nothing": {} }, code: "not-found", says: "no topic is named mod-unshielded.nothing" },
          // A key that names no topic is not found, whatever its form and whatever is given for it.
          { topics: { toString: null }, code: "not-found", says: "no topic is named toString" },
          { topics: "mod-unshielded.changes", code: "invalid-request", says: "subscribe takes topics, a list of topic ids or an object from a topic id to a filter" },
          // One bad filter among good ones: no topic of the message is added or changed.
          { topics: { [GENERATIONS_ID]: {}, [CHANGES_ID]: { address: [A2] }, [id(EXAMPLE, SUPPLY)]: { token: ["x"] } }, code: "invalid-request", says: `the filter of ${id(EXAMPLE, SUPPLY)} is refused, token[0]: ` },
          { topics: { [GENERATIONS_ID]: {}, [CHANGES_ID]: { address: [A2] }, "mod-dust.nothing": {} }, code: "not-found", says: "no topic is named mod-dust.nothing" },
        ];
        for (const { topics } of refusals) peer.send({ type: "subscribe", topics });
        const answers = (await peer.until(1 + refusals.length)).slice(1) as { type: string; error: { code: string; message: string } }[];
        refusals.forEach(({ code, says }, place) => {
          expect(answers[place]).toEqual(refusedWith(code));
          expect([place, answers[place]?.error.message]).toEqual([place, expect.stringContaining(says)]);
        });
        // It still holds its one topic with its first filter.
        await s.height(
          [UNSHIELDED, (sink) => {
            sink.emit(CHANGES, change(A2));
            sink.emit(CHANGES, change(A1));
          }],
          [DUST, (sink) => sink.emit(GENERATIONS, { generation: 1 })],
        );
        expect((await peer.until(2 + refusals.length))[1 + refusals.length]).toEqual(frame(1, [{ topic: CHANGES_ID, value: written(A1) }]));
        peer.send({ type: "unsubscribe", topics: [] });
        expect((await peer.until(3 + refusals.length))[2 + refusals.length]).toEqual({ type: "unsubscribed", topics: [CHANGES_ID] });
      }));

    it("user story 4: a subscribe that names one topic leaves the others and their filters", () =>
      withPeer(async (s, peer) => {
        const supply = id(EXAMPLE, SUPPLY);
        await subscribe(peer, { [CHANGES_ID]: { address: [A1] }, [supply]: { token: 1 } }, 1);
        expect(await subscribe(peer, { [supply]: { token: 2 } }, 2)).toEqual(subscribed(0, CHANGES_ID, supply));
        await s.height(
          [UNSHIELDED, (sink) => {
            sink.emit(CHANGES, change(A1));
            sink.emit(CHANGES, change(A2));
          }],
          [EXAMPLE, (sink) => {
            sink.emit(SUPPLY, { token: 1n, supply: 1n });
            sink.emit(SUPPLY, { token: 2n, supply: 2n });
          }],
        );
        expect((await peer.until(3))[2]).toEqual(frame(1, [{ topic: CHANGES_ID, value: written(A1) }, { topic: supply, value: { token: "2", supply: "2" } }]));
      }));

    it("follows the heights alone with topics [] or {}", () =>
      withPeer(async (s, peer) => {
        expect(await subscribe(peer, {}, 1)).toEqual(subscribed(0));
        await s.height([UNSHIELDED, (sink) => sink.emit(CHANGES, change(A1))]);
        expect(await subscribe(peer, [], 3)).toEqual(subscribed(1));
        expect((await peer.until(3))[1]).toEqual(frame(1, []));
      }));
  });
}

describe("a connection's filters on the bus", () => {
  it("are released when the connection ends", async () => {
    const s = served();
    const peer = await (CARRIERS[0] as (typeof CARRIERS)[number]).open(s);
    peer.send({ type: "subscribe", topics: { [CHANGES_ID]: { address: [A1, A2] } } });
    await peer.until(1);
    expect(s.bus.subscriberCount).toBe(1);
    await peer.close();
    expect(s.bus.subscriberCount).toBe(0);
  });
});
