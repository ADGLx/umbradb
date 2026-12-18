/**
 * A topic: a named stream a module publishes to from `on-db-write`. Declared up front in the module's `topics`, it is
 * served to subscribers as `<area>.<name>` (`./area.ts`), one frame per committed height (`../runner/topic-bus.ts`).
 *
 * A topic may declare a filter: the top-level fields of its message a subscriber may filter by. A subscription then
 * gives values for those fields, and the core sends it a message only when, for each field the subscription named, the
 * message's field shares a value with them (`./topic-filter.ts`). The module emits as it does without a filter.
 */

import type { z } from "zod";
import type { Area } from "./area.js";

/** What a topic declares for one field of its filter. */
export interface TopicFilterField {
  /** Whether a subscriber may leave the field out. Required when not declared. */
  readonly optional?: boolean;
  /** The most values a subscriber may give for the field. No limit when not declared. */
  readonly max?: number;
}

/** A topic's filter: the top-level fields of its message a subscriber may filter by, each by its field's name. */
export type TopicFilter = Readonly<Record<string, TopicFilterField>>;

/** A topic (see the module comment). Its schema follows a route output's rules: the wire side is JSON. */
export interface Topic<S extends z.ZodType = z.ZodType> {
  readonly area: Area;
  /** lowerCamelCase, unique within the area. */
  readonly name: string;
  readonly schema: S;
  /** One sentence a description of the API may show. */
  readonly description?: string;
  /**
   * The fields a subscriber may filter by. Each holds one value or a list of values (a text, an integer or a boolean),
   * and a filter value has its field's type, or the type of its items when the field is a list.
   */
  readonly filter?: TopicFilter;
  /**
   * The filter field the core looks subscriptions up by, required with `filter`. It changes how fast the subscriptions
   * of a message are found, never which messages a subscriber receives.
   */
  readonly indexBy?: string;
}

/** What {@link defineTopic} takes besides the name and the schema. */
export interface TopicOptions {
  readonly description?: string;
  readonly filter?: TopicFilter;
  readonly indexBy?: string;
}

/**
 * {@link Topic}, typed by its schema: `defineTopic(CHAIN, "blocks", Block, { description: "…" })`, or with a filter,
 * `defineTopic(UNSHIELDED, "changes", Changes, { filter: { address: { max: 256 } }, indexBy: "address" })`. The
 * filter is checked against the schema at startup.
 */
export const defineTopic = <S extends z.ZodType>(area: Area, name: string, schema: S, options: TopicOptions = {}): Topic<S> =>
  Object.freeze({
    area,
    name,
    schema,
    ...(options.description === undefined ? {} : { description: options.description }),
    ...(options.filter === undefined ? {} : { filter: options.filter }),
    ...(options.indexBy === undefined ? {} : { indexBy: options.indexBy }),
  });

/** Where `on-db-write` publishes to its module's topics. */
export interface TopicSink {
  /** Encodes `value` with the topic's schema now, and throws if it refuses it; sent once the height commits. */
  emit<S extends z.ZodType>(topic: Topic<S>, value: z.output<S>): void;
}
