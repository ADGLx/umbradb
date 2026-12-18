import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineArea } from "../../src/modules/area.js";
import { uintText } from "../../src/helpers/bigint-text.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { defineTopic, type Topic, type TopicSink } from "../../src/modules/topic.js";
import { type HeldFilter, readFilter } from "../../src/modules/topic-filter.js";
import { TopicBus, type TopicSubscriber } from "../../src/runner/topic-bus.js";

// Topic filters on the bus (spec 00080): a subscription with a filter gets only the messages that pass it, each once,
// in emit order, one frame per committed height; the emit is the one a topic without a filter has.

/** Module `m`'s area, named as the module, so its paths and ids are as before areas. */
const AREA = defineArea({ name: "m" });

const hex = z.string().regex(/^0x[0-9a-f]{4}$/);
const K = "0x000a";
const L = "0x000b";
const OTHER = "0x000c";
const NATIVE = "0x0000";
const TOKEN = "0x5ce1";

const CHANGES = defineTopic(AREA, "changes", z.strictObject({ address: hex, n: z.int() }), { filter: { address: { max: 4 } }, indexBy: "address" });
const TYPED = defineTopic(AREA, "typed", z.strictObject({ address: hex, tokenTypes: z.array(hex), memo: z.string().optional() }), {
  filter: { address: { optional: true }, tokenTypes: { optional: true }, memo: { optional: true } },
  indexBy: "address",
});
const GROUPS = defineTopic(AREA, "groups", z.strictObject({ members: z.array(hex), n: z.int() }), { filter: { members: {} }, indexBy: "members" });
const SUPPLY = defineTopic(AREA, "supply", z.strictObject({ token: uintText(64), supply: uintText(128) }), { filter: { token: { max: 64 } }, indexBy: "token" });
const NOTES = defineTopic(AREA, "notes", z.string());
const M = { id: "m", topics: [CHANGES, TYPED, GROUPS, SUPPLY, NOTES] } as unknown as ModuleDeclaration;
const HASH = Uint8Array.of(0xab);

function subscriber(): TopicSubscriber & { readonly frames: unknown[] } {
  const frames: unknown[] = [];
  return { frames, deliver: (text) => frames.push(JSON.parse(text)) };
}

const frame = (height: number, messages: readonly unknown[]) => ({ type: "height", height: String(height), hash: "0xab", messages });
const message = (topic: Topic, value: unknown) => ({ topic: `m.${topic.name}`, value });

/** A bus over `M` whose `height(body)` runs one height's on-db-write and commits it. */
function bus() {
  const topics = new TopicBus([M], 0n);
  let at = 0n;
  return {
    topics,
    /** Subscribes to `topic` with the filter `given`, read as a session reads it. */
    follow(subscriber: TopicSubscriber, topic: Topic, given: unknown): readonly string[] {
      const id = `m.${topic.name}`;
      const read = readFilter(topics.filterOf(id), given);
      if ("refused" in read) throw new Error(read.refused);
      const filters = new Map<string, HeldFilter>();
      if (read.filter !== undefined) filters.set(id, read.filter);
      return topics.subscribe(subscriber, [id], filters);
    },
    async height(body: (sink: TopicSink) => void): Promise<number> {
      at += 1n;
      await topics.collect(M, at, async (sink) => body(sink), () => undefined);
      topics.committed({ height: at, hash: HASH });
      return Number(at);
    },
  };
}

describe("the topic bus with filters", () => {
  it("sends each subscriber the messages of its own addresses only, and an empty frame for a height with none", async () => {
    const b = bus();
    const [k, l, both] = [subscriber(), subscriber(), subscriber()];
    b.follow(k, CHANGES, { address: [K] });
    b.follow(l, CHANGES, { address: L });
    b.follow(both, CHANGES, { address: [L, K, K] });
    await b.height((sink) => {
      sink.emit(CHANGES, { address: K, n: 1 });
      sink.emit(CHANGES, { address: L, n: 2 });
      sink.emit(CHANGES, { address: OTHER, n: 3 });
    });
    await b.height((sink) => sink.emit(CHANGES, { address: OTHER, n: 4 }));
    const ofK = message(CHANGES, { address: K, n: 1 });
    const ofL = message(CHANGES, { address: L, n: 2 });
    expect(k.frames).toEqual([frame(1, [ofK]), frame(2, [])]);
    expect(l.frames).toEqual([frame(1, [ofL]), frame(2, [])]);
    // Both, in the order they were emitted, whatever the filter's order.
    expect(both.frames).toEqual([frame(1, [ofK, ofL]), frame(2, [])]);
  });

  it("carries an unfiltered topic's and a filtered topic's messages in one frame, in emit order", async () => {
    const b = bus();
    const s = subscriber();
    b.topics.subscribe(s, ["m.notes"]);
    expect(b.follow(s, CHANGES, { address: K })).toEqual(["m.notes", "m.changes"]);
    await b.height((sink) => {
      sink.emit(CHANGES, { address: L, n: 1 });
      sink.emit(NOTES, "first");
      sink.emit(CHANGES, { address: K, n: 2 });
      sink.emit(NOTES, "second");
      sink.emit(CHANGES, { address: K, n: 3 });
    });
    expect(s.frames).toEqual([
      frame(1, [message(NOTES, "first"), message(CHANGES, { address: K, n: 2 }), message(NOTES, "second"), message(CHANGES, { address: K, n: 3 })]),
    ]);
  });

  it("holds a filtered topic's emit as any other: a value the schema refuses fails the height, a rollback drops it", async () => {
    const b = bus();
    const s = subscriber();
    b.follow(s, CHANGES, { address: K });
    await expect(b.topics.collect(M, 1n, async (sink) => sink.emit(CHANGES, { address: "0x000A", n: 1 } as never), () => undefined)).rejects.toThrow(
      /m emitted a message its topic m.changes's schema refuses at height 1: address/,
    );
    await b.topics.collect(M, 1n, async (sink) => sink.emit(CHANGES, { address: K, n: 1 }), () => undefined);
    b.topics.rolledBack({ height: 1n, hash: HASH });
    await b.topics.collect(M, 1n, async (sink) => sink.emit(CHANGES, { address: K, n: 2 }), () => undefined);
    expect(s.frames).toEqual([]);
    b.topics.committed({ height: 1n, hash: HASH });
    expect(s.frames).toEqual([frame(1, [message(CHANGES, { address: K, n: 2 })])]);
  });

  it("applies every field a filter names: each must share a value with the message's field (the spec's example 4)", async () => {
    const b = bus();
    const [two, one] = [subscriber(), subscriber()];
    b.follow(two, TYPED, { address: [K], tokenTypes: [NATIVE] });
    b.follow(one, TYPED, { address: [K] });
    const emitted = [
      { address: K, tokenTypes: [NATIVE] },
      { address: K, tokenTypes: [NATIVE, TOKEN] },
      { address: K, tokenTypes: [TOKEN] },
      { address: OTHER, tokenTypes: [NATIVE] },
    ];
    await b.height((sink) => {
      for (const value of emitted) sink.emit(TYPED, value);
    });
    expect(two.frames).toEqual([frame(1, [message(TYPED, emitted[0]), message(TYPED, emitted[1])])]);
    // The subscriber that gives the address alone gets the first three: tokenTypes is not checked.
    expect(one.frames).toEqual([frame(1, emitted.slice(0, 3).map((value) => message(TYPED, value)))]);
  });

  it("checks a subscription that did not name the index field against every message of its topic", async () => {
    const b = bus();
    const [byType, byMemo, every] = [subscriber(), subscriber(), subscriber()];
    b.follow(byType, TYPED, { tokenTypes: [TOKEN] });
    b.follow(byMemo, TYPED, { memo: "rent" });
    b.follow(every, TYPED, {});
    const emitted = [
      { address: K, tokenTypes: [NATIVE] },
      { address: L, tokenTypes: [NATIVE, TOKEN], memo: "rent" },
      { address: OTHER, tokenTypes: [TOKEN], memo: "food" },
    ];
    await b.height((sink) => {
      for (const value of emitted) sink.emit(TYPED, value);
    });
    expect(byType.frames).toEqual([frame(1, [message(TYPED, emitted[1]), message(TYPED, emitted[2])])]);
    // A message that lacks a field the filter names does not pass it.
    expect(byMemo.frames).toEqual([frame(1, [message(TYPED, emitted[1])])]);
    expect(every.frames).toEqual([frame(1, emitted.map((value) => message(TYPED, value)))]);
  });

  it("finds a message whose index field is a list under each of its values, and sends it to a subscriber once", async () => {
    const b = bus();
    const [both, one, none] = [subscriber(), subscriber(), subscriber()];
    b.follow(both, GROUPS, { members: [K, L] });
    b.follow(one, GROUPS, { members: [L] });
    b.follow(none, GROUPS, { members: [OTHER] });
    await b.height((sink) => {
      sink.emit(GROUPS, { members: [K, L], n: 1 });
      sink.emit(GROUPS, { members: [], n: 2 });
    });
    const sent = frame(1, [message(GROUPS, { members: [K, L], n: 1 })]);
    expect([both.frames, one.frames, none.frames]).toEqual([[sent], [sent], [frame(1, [])]]);
  });

  it("compares an integer written as text in the form its type writes: 17 and \"17\" are one value", async () => {
    const b = bus();
    const [asNumber, asText, big] = [subscriber(), subscriber(), subscriber()];
    b.follow(asNumber, SUPPLY, { token: [17, "42"] });
    b.follow(asText, SUPPLY, { token: "17" });
    b.follow(big, SUPPLY, { token: 2n ** 64n - 1n });
    await b.height((sink) => {
      sink.emit(SUPPLY, { token: 17n, supply: 24_000_000_000_000_000n });
      sink.emit(SUPPLY, { token: 2n ** 64n - 1n, supply: 1n });
      sink.emit(SUPPLY, { token: 7n, supply: 1n });
    });
    const seventeen = message(SUPPLY, { token: "17", supply: "24000000000000000" });
    expect(asNumber.frames).toEqual([frame(1, [seventeen])]);
    expect(asText.frames).toEqual([frame(1, [seventeen])]);
    expect(big.frames).toEqual([frame(1, [message(SUPPLY, { token: "18446744073709551615", supply: "1" })])]);
  });

  it("sets a topic's filter at a subscribe, leaving the other topics; an unsubscribe or a detach releases it", async () => {
    const b = bus();
    const s = subscriber();
    b.follow(s, CHANGES, { address: [K] });
    b.follow(s, SUPPLY, { token: 1 });
    await b.height((sink) => sink.emit(CHANGES, { address: K, n: 1 }));
    // The new filter replaces the one held, from the next frame.
    expect(b.follow(s, CHANGES, { address: [L] })).toEqual(["m.changes", "m.supply"]);
    await b.height((sink) => {
      sink.emit(CHANGES, { address: K, n: 2 });
      sink.emit(CHANGES, { address: L, n: 3 });
      sink.emit(SUPPLY, { token: 1n, supply: 5n });
    });
    expect(b.topics.unsubscribe(s, ["m.changes"])).toEqual(["m.supply"]);
    await b.height((sink) => {
      sink.emit(CHANGES, { address: L, n: 4 });
      sink.emit(SUPPLY, { token: 1n, supply: 6n });
    });
    b.topics.detach(s);
    await b.height((sink) => sink.emit(SUPPLY, { token: 1n, supply: 7n }));
    expect(s.frames).toEqual([
      frame(1, [message(CHANGES, { address: K, n: 1 })]),
      frame(2, [message(CHANGES, { address: L, n: 3 }), message(SUPPLY, { token: "1", supply: "5" })]),
      frame(3, [message(SUPPLY, { token: "1", supply: "6" })]),
    ]);
    expect(b.topics.subscriberCount).toBe(0);
  });

  it("takes a topic named with no filter as every message of it, replacing a filter held", async () => {
    const b = bus();
    const s = subscriber();
    b.follow(s, TYPED, { address: K });
    b.topics.subscribe(s, ["m.typed"]);
    await b.height((sink) => sink.emit(TYPED, { address: L, tokenTypes: [] }));
    expect(s.frames).toEqual([frame(1, [message(TYPED, { address: L, tokenTypes: [] })])]);
  });

  it("tells the filter a topic declares, and none for a topic without one or an unknown one", () => {
    const { topics } = bus();
    expect(topics.filterOf("m.changes")).toMatchObject({ fields: [{ name: "address", optional: false, max: 4 }], index: 0 });
    expect([topics.filterOf("m.notes"), topics.filterOf("m.nothing")]).toEqual([undefined, undefined]);
  });
});

describe("a subscription's filter, read against the topic's declaration", () => {
  const { topics } = bus();
  const refused = (topic: Topic, given: unknown) => {
    const read = readFilter(topics.filterOf(`m.${topic.name}`), given);
    return "refused" in read ? read.refused : expect.unreachable("expected a refusal");
  };

  it("refuses what the declaration does not take, naming the place", () => {
    expect(refused(CHANGES, { address: ["0x000A"] })).toMatch(/^address\[0\]: /);
    expect(refused(CHANGES, { address: 5 })).toMatch(/^address: /);
    expect(refused(CHANGES, { address: [K, L, OTHER, NATIVE, TOKEN] })).toBe("address: 5 values, where the topic takes at most 4");
    expect(refused(CHANGES, { address: [K], n: [1] })).toBe("n: not a filter field of the topic, whose filter fields are address");
    expect(refused(CHANGES, {})).toBe("address: the topic requires this field, with at least one value");
    expect(refused(CHANGES, { address: [] })).toBe("address: a field named gives at least one value");
    expect(refused(NOTES, { address: [K] })).toBe("address: the topic declares no filter and takes {} only");
    expect(refused(SUPPLY, { token: [1.5] })).toMatch(/^token\[0\]: expected an integer from 0 to 2\^64 - 1/);
    for (const given of [null, [K], "x", 1]) expect(refused(CHANGES, given)).toBe("a filter is an object from filter fields to one value or a list of values");
  });

  it("counts a value given twice once, in the form its type writes", () => {
    const read = readFilter(topics.filterOf("m.supply"), { token: [17, "17", 17n] });
    expect(read).toEqual({ filter: [new Set(["17"])] });
    expect(readFilter(topics.filterOf("m.changes"), { address: [K, K, K, K, K] })).toEqual({ filter: [new Set([K])] });
    // No field named: every message of the topic.
    expect(readFilter(topics.filterOf("m.typed"), {})).toEqual({ filter: undefined });
    expect(readFilter(undefined, {})).toEqual({ filter: undefined });
  });
});
