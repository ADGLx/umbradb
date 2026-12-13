/**
 * The topic bus: holds what modules emit in `on-db-write` per height, and sends each subscriber one frame per committed
 * height (empty ones too), in height order. Live only: a subscriber that misses heights catches up through routes.
 *
 * **Filters.** A topic may declare a filter (`../modules/topic.ts`). At an emit to such a topic the bus keeps, beside
 * the encoded message, the filter fields' values as the schema wrote them. A subscription may hold a filter for the
 * topic, and gets a message only if it passes (`passes` of `../modules/topic-filter.ts`): for each field the filter
 * names, the message's field shares a value with it. The subscriptions that named the topic's index field are listed
 * under each of its values, so a message finds them by a lookup of its own index values and checks the other fields
 * for those found only; a subscription with a filter that did not name the index field is checked against every
 * message of its topic. A subscription with no filter gets every message of its topic, as on a topic without one.
 */

import { z } from "zod";
import type { ModuleDeclaration } from "../modules/declaration.js";
import type { Topic, TopicSink } from "../modules/topic.js";
import { type FilterValue, filterValues, type HeldFilter, passes, planTopicFilter, type TopicFilterPlan } from "../modules/topic-filter.js";
import { encodeAsciiJson } from "./api-json.js";
import type { FollowedBlock, TransactionFollower } from "./transaction-follower.js";

/** One connection's end of the bus: it writes each frame as its carrier sends a message. Never throws. */
export interface TopicSubscriber {
  deliver(text: string): void;
}

/** Told of an emit from a sink kept past its callback: the refusal and the module. */
export type LateEmit = (error: Error, module: string) => void;

/** One emitted message: its topic's id and the message's JSON; on a topic with a filter, its filter fields' values. */
interface Message {
  readonly topic: string;
  readonly text: string;
  readonly values?: readonly (readonly FilterValue[] | undefined)[];
}

/** One subscriber's filter of one topic. */
interface Subscription {
  readonly subscriber: TopicSubscriber;
  readonly filter: HeldFilter;
}

/** A topic with a filter, and the subscriptions that hold a filter for it. */
interface FilteredTopic {
  readonly plan: TopicFilterPlan;
  /** Those that named the index field, under each value they gave for it. */
  readonly byValue: Map<FilterValue, Set<Subscription>>;
  /** Those that did not name it: checked against every message of the topic. */
  readonly unindexed: Set<Subscription>;
}

/** What one subscriber holds: per topic its filter's subscription, or null for every message of the topic. */
interface Held {
  readonly topics: Map<string, Subscription | null>;
  /** How many of its topics it holds with no filter. */
  whole: number;
}

/** A topic's id on the wire. */
export const topicId = (module: string, topic: string): string => `${module}.${topic}`;

/** The topic bus (see the module comment). */
export class TopicBus implements TransactionFollower {
  readonly #topics: ReadonlySet<string>;
  /** The topics of the parts this process runs, as declared: what the API's documentation describes. */
  readonly declared: readonly { readonly module: string; readonly topic: Topic }[];
  readonly #filtered = new Map<string, FilteredTopic>();
  readonly #pending = new Map<bigint, Message[]>();
  readonly #subscribers = new Map<TopicSubscriber, Held>();
  #height: bigint | null;

  /** Over the topics of `parts` (those this process runs), with `committed` the cursor's height. */
  constructor(parts: readonly ModuleDeclaration[] = [], committed: bigint | null = null) {
    this.declared = Object.freeze(parts.flatMap((part) => (part.topics ?? []).map((topic) => Object.freeze({ module: part.id, topic }))));
    this.#topics = new Set(this.declared.map(({ module, topic }) => topicId(module, topic.name)));
    for (const { module, topic } of this.declared) {
      const plan = planTopicFilter(topic);
      if (plan !== undefined) this.#filtered.set(topicId(module, topic.name), { plan, byValue: new Map(), unindexed: new Set() });
    }
    this.#height = committed;
  }

  /** The last committed height the bus knows of: the next frame is the one after it. Null before any. */
  get height(): bigint | null {
    return this.#height;
  }

  /** How many connections receive frames: subscribed and not yet stopped or ended. */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  /** Whether `id` names a topic of a part this process runs. */
  has(id: string): boolean {
    return this.#topics.has(id);
  }

  /** The filter the topic `id` declares, or undefined: it declares none, or no part this process runs declares it. */
  filterOf(id: string): TopicFilterPlan | undefined {
    return this.#filtered.get(id)?.plan;
  }

  /**
   * Runs `part`'s `on-db-write` at `height` with its own sink; its emits are held only if it resolves. Encoding at the
   * emit means a bad value fails the height whether or not anyone is subscribed.
   */
  async collect<T>(part: ModuleDeclaration, height: bigint, body: (sink: TopicSink) => Promise<T>, late: LateEmit): Promise<T> {
    const buffer: Message[] = [];
    let running = true;
    let refused: Error | undefined;
    const sink: TopicSink = Object.freeze({
      emit: (topic: Topic, value: unknown): void => {
        let message: Message;
        try {
          message = this.#encode(part, height, topic, value, running);
        } catch (error) {
          const refusal = error as Error;
          if (running) refused ??= refusal;
          else late(refusal, part.id);
          throw refusal;
        }
        buffer.push(message);
      },
    });
    let result: T;
    try {
      result = await body(sink);
    } finally {
      running = false;
    }
    if (refused !== undefined) throw refused;
    if (buffer.length > 0) {
      const held = this.#pending.get(height);
      if (held === undefined) this.#pending.set(height, buffer);
      else held.push(...buffer);
    }
    return result;
  }

  /** `value` emitted to `topic` as a message, or throws why `part` may not emit it. */
  #encode(part: ModuleDeclaration, height: bigint, topic: Topic, value: unknown, running: boolean): Message {
    const at = `at height ${height}`;
    const name = typeof topic === "object" && topic !== null ? String(topic.name) : String(topic);
    if (!running) {
      throw new Error(`${part.id} emitted to the topic ${name} after its on-db-write callback ${at} ended: a sink is valid only while its callback runs`);
    }
    if (!(part.topics ?? []).includes(topic)) {
      throw new Error(`${part.id} emitted to the topic ${name}, which it does not declare in topics, ${at}`);
    }
    const id = topicId(part.id, topic.name);
    let written: ReturnType<typeof z.safeEncode>;
    try {
      written = z.safeEncode(topic.schema, value as never);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`the topic ${id}'s schema cannot write a message (${why}): a topic takes a codec, never a transform`);
    }
    if (!written.success) {
      const issues = written.error.issues.slice(0, 5).map((issue) => `${issue.path.join("/") || "value"}: ${issue.message}`);
      throw new Error(`${part.id} emitted a message its topic ${id}'s schema refuses ${at}: ${issues.join("; ")}`);
    }
    let text: string;
    try {
      text = encodeAsciiJson({ topic: id, value: written.data });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`${part.id} emitted a message JSON cannot carry to the topic ${id} ${at} (${why})`);
    }
    const filtered = this.#filtered.get(id);
    return filtered === undefined ? { topic: id, text } : { topic: id, text, values: filterValues(filtered.plan, written.data) };
  }

  /**
   * Adds `topics` (none: heights only) to `subscriber`'s, which must all be {@link has}; returns all it holds. Each
   * topic named is set to its filter in `filters` (as `readFilter` of `../modules/topic-filter.ts` read it against
   * {@link filterOf}), or to no filter: what the subscriber held for the topic is replaced.
   */
  subscribe(subscriber: TopicSubscriber, topics: readonly string[], filters?: ReadonlyMap<string, HeldFilter>): readonly string[] {
    let held = this.#subscribers.get(subscriber);
    if (held === undefined) this.#subscribers.set(subscriber, (held = { topics: new Map(), whole: 0 }));
    for (const topic of topics) {
      this.#release(held, topic);
      const filter = filters?.get(topic);
      const filtered = this.#filtered.get(topic);
      if (filter === undefined || filtered === undefined) {
        held.topics.set(topic, null);
        held.whole++;
        continue;
      }
      const subscription: Subscription = { subscriber, filter };
      held.topics.set(topic, subscription);
      const indexed = filter[filtered.plan.index];
      if (indexed === undefined) {
        filtered.unindexed.add(subscription);
        continue;
      }
      for (const value of indexed) {
        const listed = filtered.byValue.get(value);
        if (listed === undefined) filtered.byValue.set(value, new Set([subscription]));
        else listed.add(subscription);
      }
    }
    return [...held.topics.keys()];
  }

  /** Releases what `held` keeps for `topic` beside its name: its filter, and the places the filter is listed under. */
  #release(held: Held, topic: string): void {
    const subscription = held.topics.get(topic);
    if (subscription === undefined) return;
    if (subscription === null) {
      held.whole--;
      return;
    }
    const filtered = this.#filtered.get(topic);
    if (filtered === undefined) return;
    filtered.unindexed.delete(subscription);
    for (const value of subscription.filter[filtered.plan.index] ?? []) {
      const listed = filtered.byValue.get(value);
      if (listed?.delete(subscription) === true && listed.size === 0) filtered.byValue.delete(value);
    }
  }

  /** Removes `topics` from `subscriber`'s, stopping its frames when none is left; returns those it still holds. */
  unsubscribe(subscriber: TopicSubscriber, topics: readonly string[]): readonly string[] {
    const held = this.#subscribers.get(subscriber);
    if (held === undefined) return [];
    // With no topic left, the subscription stops: `[]` is how a heights-only one ends.
    for (const topic of topics) {
      this.#release(held, topic);
      held.topics.delete(topic);
    }
    if (held.topics.size === 0) this.#subscribers.delete(subscriber);
    return [...held.topics.keys()];
  }

  /** Forgets `subscriber`: its connection ended. Its filters are released. */
  detach(subscriber: TopicSubscriber): void {
    const held = this.#subscribers.get(subscriber);
    if (held === undefined) return;
    for (const topic of held.topics.keys()) this.#release(held, topic);
    this.#subscribers.delete(subscriber);
  }

  /**
   * For each subscriber with a filter that one of `messages` passes, the places of those messages, in emit order.
   * A message is looked up by its index values, so the work grows with the subscriptions found, not with all of them.
   */
  #passed(messages: readonly Message[]): Map<TopicSubscriber, number[]> {
    const passed = new Map<TopicSubscriber, number[]>();
    for (let place = 0; place < messages.length; place++) {
      const { topic, values } = messages[place] as Message;
      if (values === undefined) continue;
      const filtered = this.#filtered.get(topic) as FilteredTopic;
      const index = filtered.plan.index;
      const check = (subscription: Subscription, found: number): void => {
        if (!passes(subscription.filter, values, found)) return;
        const places = passed.get(subscription.subscriber);
        if (places === undefined) passed.set(subscription.subscriber, [place]);
        // A message whose index field is a list finds a subscription under each value they share: sent once.
        else if (places[places.length - 1] !== place) places.push(place);
      };
      for (const value of values[index] ?? []) {
        for (const subscription of filtered.byValue.get(value) ?? []) check(subscription, index);
      }
      for (const subscription of filtered.unindexed) check(subscription, -1);
    }
    return passed;
  }

  written(): void {}

  committed(block: FollowedBlock): void {
    const messages = this.#pending.get(block.height) ?? [];
    this.#pending.delete(block.height);
    // The cursor's re-delivery after a restart: already sent, or sent by an earlier process.
    if (this.#height !== null && block.height <= this.#height) return;
    this.#height = block.height;
    if (this.#subscribers.size === 0) return;
    const head = `{"type":"height","height":"${block.height}","hash":${encodeAsciiJson(block.hash)},"messages":[`;
    const passed = this.#passed(messages);
    for (const [subscriber, held] of [...this.#subscribers]) {
      const places = passed.get(subscriber);
      let body: string;
      if (held.whole === 0) {
        // Filters only: the messages found for it, already in emit order.
        body = places === undefined ? "" : places.map((place) => (messages[place] as Message).text).join(",");
      } else {
        // Every message of the topics it holds with no filter, and those its filters passed, in emit order.
        const texts: string[] = [];
        let next = 0;
        for (let place = 0; place < messages.length; place++) {
          const message = messages[place] as Message;
          const mine = places?.[next] === place;
          if (mine) next++;
          if (mine || held.topics.get(message.topic) === null) texts.push(message.text);
        }
        body = texts.join(",");
      }
      const frame = `${head}${body}]}`;
      try {
        subscriber.deliver(frame);
      } catch {
        // A follower never throws; a carrier that does has ended, and its connection detaches itself.
      }
    }
  }

  rolledBack(block: FollowedBlock): void {
    this.#pending.delete(block.height);
  }
}
