import { z } from "zod";
import { uintText } from "../src/helpers/bigint-text.js";
import type { ModuleDeclaration } from "../src/modules/declaration.js";
import { defineArea } from "../src/modules/area.js";
import { defineTopic, type Topic } from "../src/modules/topic.js";
import { type HeldFilter, readFilter } from "../src/modules/topic-filter.js";
import { TopicBus, type TopicSubscriber } from "../src/runner/topic-bus.js";

/**
 * Topic filters on the topic bus, measured (spec 00080, SC-004 and SC-005). Run it with
 * `node --expose-gc --import tsx bench/topic-filters.ts`; it prints its figures and gates nothing.
 *
 * - **Delivery**: 10,000 subscribers that each give one value of the index field, and a height with 1,000 messages of
 *   which each subscriber passes at most one, against the same height with no message: the time of the commit's
 *   delivery (`TopicBus.committed`), with one filter field and with two. Each subscriber's carrier counts what it gets.
 * - **Memory**: the heap held for 10,000 subscriptions with one value each, and for one subscription whose filter
 *   fills a 64 KiB subscribe message.
 */

const SUBSCRIBERS = 10_000;
const MESSAGES = 1_000;
const HEIGHTS = 60;
const WARMUP = 10;
const MESSAGE_BYTES = 65_536;

const bytes32Hex = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const NATIVE = address(0);

const BENCH = defineArea({ name: "bench" });
const ONE = defineTopic(BENCH, "one", z.strictObject({ address: bytes32Hex, amount: uintText(128) }), { filter: { address: {} }, indexBy: "address" });
const TWO = defineTopic(BENCH, "two", z.strictObject({ address: bytes32Hex, tokenTypes: z.array(bytes32Hex), amount: uintText(128) }), {
  filter: { address: {}, tokenTypes: { optional: true } },
  indexBy: "address",
});
const TOKENS = defineTopic(BENCH, "tokens", z.strictObject({ token: uintText(64) }), { filter: { token: {} }, indexBy: "token" });
const PART = { id: "bench", topics: [ONE, TWO, TOKENS] } as unknown as ModuleDeclaration;
const HASH = Uint8Array.of(0xab);

/** A filter as a session reads it, for `bus.subscribe`. */
function filters(bus: TopicBus, topic: Topic, given: unknown): [string[], Map<string, HeldFilter>] {
  const id = `bench.${topic.name}`;
  const read = readFilter(bus.filterOf(id), given);
  if ("refused" in read || read.filter === undefined) throw new Error(`the benchmark's filter was not read: ${JSON.stringify(read)}`);
  return [[id], new Map([[id, read.filter]])];
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;

/** The median time of a commit's delivery, in ms, with `messages` emitted at each height by `emit`. */
async function delivery(topic: Topic, given: (n: number) => unknown, emit: ((n: number) => unknown) | null): Promise<{ ms: number; received: number }> {
  const bus = new TopicBus([PART], 0n);
  let received = 0;
  for (let n = 0; n < SUBSCRIBERS; n++) {
    const subscriber: TopicSubscriber = { deliver: (text) => void (received += text.length > 120 ? 1 : 0) };
    bus.subscribe(subscriber, ...filters(bus, topic, given(n)));
  }
  const times: number[] = [];
  for (let height = 1n; height <= BigInt(WARMUP + HEIGHTS); height++) {
    if (height === BigInt(WARMUP) + 1n) received = 0;
    await bus.collect(
      PART,
      height,
      async (sink) => {
        if (emit !== null) for (let n = 0; n < MESSAGES; n++) sink.emit(topic, emit(n) as never);
      },
      () => undefined,
    );
    const start = performance.now();
    bus.committed({ height, hash: HASH });
    if (height > BigInt(WARMUP)) times.push(performance.now() - start);
  }
  return { ms: median(times), received: received / HEIGHTS };
}

const collect = (): number => {
  if (typeof globalThis.gc !== "function") throw new Error("run with node --expose-gc");
  for (let pass = 0; pass < 3; pass++) globalThis.gc();
  return process.memoryUsage().heapUsed;
};

/** The heap `hold` adds, in bytes; what it returns is kept alive until the reading. */
function heapOf(hold: () => unknown): number {
  const before = collect();
  const kept = hold();
  const after = collect();
  if (kept === undefined) throw new Error("nothing was held");
  return after - before;
}

const fixed = (ms: number): string => ms.toFixed(2);

console.log(`=== topic filters: ${SUBSCRIBERS} subscribers, ${MESSAGES} messages a height, median of ${HEIGHTS} heights ===`);
// Subscriber n follows address n + 1; the height's messages are for addresses 1 to 1,000, so 1,000 subscribers get one.
const one = {
  empty: await delivery(ONE, (n) => ({ address: address(n + 1) }), null),
  full: await delivery(ONE, (n) => ({ address: address(n + 1) }), (n) => ({ address: address(n + 1), amount: 1n })),
};
const two = {
  empty: await delivery(TWO, (n) => ({ address: address(n + 1), tokenTypes: [NATIVE] }), null),
  // Half the messages carry the native token type, so half of those found by address pass the second field.
  full: await delivery(TWO, (n) => ({ address: address(n + 1), tokenTypes: [NATIVE] }), (n) => ({ address: address(n + 1), tokenTypes: [n % 2 === 0 ? NATIVE : address(7)], amount: 1n })),
};
for (const [name, { empty, full }] of [["one filter field", one], ["two filter fields", two]] as const) {
  console.log(`  ${name}: no message ${fixed(empty.ms)} ms, ${MESSAGES} messages ${fixed(full.ms)} ms (x${(full.ms / empty.ms).toFixed(2)}); ${full.received} subscribers got a message`);
}

const many = heapOf(() => {
  const bus = new TopicBus([PART], 0n);
  for (let n = 0; n < SUBSCRIBERS; n++) bus.subscribe({ deliver: () => undefined }, ...filters(bus, ONE, { address: address(n + 1) }));
  return bus;
});
console.log(`  memory, ${SUBSCRIBERS} subscriptions with one address each: ${(many / 1024).toFixed(0)} KiB (${(many / SUBSCRIBERS).toFixed(0)} bytes each)`);

/** The most `value(n)`s whose subscribe message stays within the limit. */
function filling(topic: Topic, field: string, value: (n: number) => unknown): unknown[] {
  const values: unknown[] = [];
  const size = (): number => Buffer.byteLength(JSON.stringify({ type: "subscribe", topics: { [`bench.${topic.name}`]: { [field]: values } } }));
  while (size() <= MESSAGE_BYTES) values.push(value(values.length));
  values.pop();
  return values;
}
for (const [what, topic, field, value] of [
  ["32-byte addresses", ONE, "address", address],
  ["small integers", TOKENS, "token", (n: number) => n],
] as const) {
  const values = filling(topic, field, value);
  const held = heapOf(() => {
    const bus = new TopicBus([PART], 0n);
    bus.subscribe({ deliver: () => undefined }, ...filters(bus, topic, { [field]: values }));
    return bus;
  });
  console.log(`  memory, one subscription filling a ${MESSAGE_BYTES / 1024} KiB message with ${values.length} ${what}: ${(held / 1024).toFixed(0)} KiB`);
}
