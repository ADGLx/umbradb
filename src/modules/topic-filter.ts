/**
 * A topic's filter (`./topic.ts`), as the core works with it. Nothing here is a module's to call.
 *
 * - {@link planTopicFilter} reads a declaration: each filter field's type out of the topic's message schema, the
 *   field's own or its items' when the field is a list. It throws a {@link TopicFilterRefusal} for a declaration
 *   startup refuses.
 * - {@link readFilter} reads the filter a subscription gives for a topic: each value parsed with its field's type and
 *   kept in the form that type writes, so `17` and `"17"` are one value of an integer written as text.
 * - {@link filterValues} takes a written message's values of the filter fields, and {@link passes} is the rule: a
 *   message passes a filter when, for each field the filter names, the message's field shares a value with it.
 * - {@link filterJsonSchema} describes the filter a subscription may give, for the API's documentation.
 */

import { z } from "zod";
import { writtenSide } from "../helpers/bigint-text.js";
import type { Topic } from "./topic.js";

/** A value a filter compares, in the form its field's type writes: a text, an integer or a boolean. */
export type FilterValue = string | number | boolean;

/** One field of a topic's filter. */
export interface FilterFieldPlan {
  readonly name: string;
  readonly optional: boolean;
  /** The most values a subscription may give, undefined for no limit. */
  readonly max: number | undefined;
  /** The type of one value: the message field's, or its items' when the field is a list. */
  readonly type: z.ZodType;
}

/** A topic's filter, read from its declaration. */
export interface TopicFilterPlan {
  readonly fields: readonly FilterFieldPlan[];
  /** The place in {@link fields} of the field named by `indexBy`. */
  readonly index: number;
}

/** Why a topic's filter cannot be declared: `field` is the place within the topic (`filter.owner`, `indexBy`). */
export class TopicFilterRefusal extends Error {
  constructor(
    readonly field: string,
    readonly expected: string,
    message: string,
  ) {
    super(message);
    this.name = "TopicFilterRefusal";
  }
}

type Plain = Record<string, unknown>;
const isPlain = (value: unknown): value is Plain => typeof value === "object" && value !== null && !Array.isArray(value);
const FIELD_PROPERTIES = ["optional", "max"];
const VALUES = "one value or a list of values, each a text, an integer or a boolean";

/** A zod schema's definition, read without `instanceof`: a module may carry its own copy of zod. */
const defOf = (schema: unknown): Plain | undefined => {
  const def = isPlain(schema) && isPlain(schema._zod) ? schema._zod.def : undefined;
  return isPlain(def) ? def : undefined;
};

/** Whether what `schema` (a JSON Schema) describes is a text, an integer or a boolean. */
function describesValue(schema: unknown): boolean {
  if (!isPlain(schema)) return false;
  if (schema.type === "string" || schema.type === "integer" || schema.type === "boolean") return true;
  if (schema.type === "number") {
    // A literal number, or a set of them: integers only.
    const literals = "const" in schema ? [schema.const] : schema.enum;
    return Array.isArray(literals) && literals.length > 0 && literals.every((literal) => Number.isSafeInteger(literal));
  }
  const members = schema.anyOf ?? schema.oneOf;
  return Array.isArray(members) && members.length > 0 && members.every(describesValue);
}

/**
 * `topic`'s filter, or undefined when it declares none. Throws a {@link TopicFilterRefusal} for a filter that names
 * no field, a field that is not a top-level field of the message or does not hold values, a field property other than
 * `optional` and `max`, a `max` that is not a positive integer, and an `indexBy` that is missing or is not a filter
 * field; also for a filter on a topic whose message schema is not a plain object.
 */
export function planTopicFilter(topic: Topic): TopicFilterPlan | undefined {
  const { filter, indexBy } = topic as { readonly filter?: unknown; readonly indexBy?: unknown };
  if (filter === undefined) {
    if (indexBy !== undefined) throw new TopicFilterRefusal("indexBy", "nothing, without a filter", "declares indexBy and no filter: indexBy names one of the filter's fields");
    return undefined;
  }
  if (!isPlain(filter)) throw new TopicFilterRefusal("filter", "an object from message fields to { optional?, max? }", "has a filter that is not an object from message fields to { optional?, max? }");
  const names = Object.keys(filter);
  if (names.length === 0) throw new TopicFilterRefusal("filter", "at least one message field", "has a filter that names no field: leave the filter out, or name a field of the message");
  const def = defOf(topic.schema);
  const shape = def?.type === "object" && isPlain(def.shape) ? def.shape : undefined;
  if (shape === undefined) {
    throw new TopicFilterRefusal("filter", "no filter, or a message schema that is a plain object", "has a filter, and its message schema is not a plain object: a filter names top-level fields of an object (z.object, z.strictObject)");
  }
  const fields = names.map((name): FilterFieldPlan => {
    const at = `filter.${name}`;
    const declared = filter[name];
    if (!isPlain(declared)) throw new TopicFilterRefusal(at, "{ optional?, max? }", `has the filter field ${name} declared as something other than { optional?, max? }`);
    const unknown = Object.keys(declared).find((key) => !FIELD_PROPERTIES.includes(key));
    if (unknown !== undefined) {
      throw new TopicFilterRefusal(`${at}.${unknown}`, "one of optional, max", `has the property ${unknown} on its filter field ${name}: a filter field declares optional and max only, and takes its type from the message's field`);
    }
    const { optional, max } = declared;
    if (optional !== undefined && typeof optional !== "boolean") throw new TopicFilterRefusal(`${at}.optional`, "true, false or nothing", `has a filter field ${name} whose optional is not true or false`);
    if (max !== undefined && (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1)) {
      throw new TopicFilterRefusal(`${at}.max`, "a positive integer", `has a filter field ${name} whose max is not a positive integer`);
    }
    if (!Object.hasOwn(shape, name)) {
      throw new TopicFilterRefusal(at, "a top-level field of the topic's message", `filters by ${name}, which is not a top-level field of its message: its fields are ${Object.keys(shape).join(", ")}`);
    }
    // A field the message may lack shares no value; a list is filtered by its items.
    let type = shape[name];
    if (defOf(type)?.type === "optional") type = defOf(type)?.innerType;
    if (defOf(type)?.type === "array") type = defOf(type)?.element;
    let written: unknown;
    try {
      written = z.toJSONSchema(type as z.ZodType, { io: "input", override: writtenSide });
    } catch {
      written = undefined;
    }
    if (!describesValue(written)) {
      throw new TopicFilterRefusal(at, `a field that holds ${VALUES}`, `filters by ${name}, which does not hold ${VALUES}`);
    }
    return Object.freeze({ name, optional: optional === true, max: max as number | undefined, type: type as z.ZodType });
  });
  if (indexBy === undefined) {
    throw new TopicFilterRefusal("indexBy", "one of the filter's fields", `has a filter and no indexBy: name the filter field subscriptions are looked up by (one of ${names.join(", ")})`);
  }
  const index = typeof indexBy === "string" ? names.indexOf(indexBy) : -1;
  if (index < 0) {
    throw new TopicFilterRefusal("indexBy", "one of the filter's fields", `has an indexBy that is not one of its filter's fields (${names.join(", ")})`);
  }
  return Object.freeze({ fields: Object.freeze(fields), index });
}

/**
 * A subscription's filter of one topic: for each field of the plan, in its order, the values given, or undefined for
 * a field it did not name.
 */
export type HeldFilter = readonly (ReadonlySet<FilterValue> | undefined)[];

const isValue = (value: unknown): value is FilterValue =>
  typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isSafeInteger(value));

/** `given` parsed with `type` and written back, or the reason `type` refuses it. */
function writtenValue(type: z.ZodType, given: unknown): { readonly value: FilterValue } | { readonly refused: string } {
  try {
    const read = z.safeDecode(type, given as never);
    if (!read.success) return { refused: read.error.issues[0]?.message ?? "not a value of the field's type" };
    const written = z.safeEncode(type, read.data as never);
    if (written.success && isValue(written.data)) return { value: written.data };
  } catch {
    // A type that throws refuses the value.
  }
  return { refused: "not a value of the field's type" };
}

/** A field's name as a refusal shows it: at most 64 characters. */
const shown = (name: string): string => (name.length > 64 ? `${name.slice(0, 64)}…` : name);

/**
 * The filter `given` for a topic whose filter is `plan` (undefined: it declares none), or why it is refused, naming the
 * place. `filter` undefined is a filter that names no field: every message of the topic. One value is taken as a list
 * of that value, and a value given twice counts once.
 */
export function readFilter(plan: TopicFilterPlan | undefined, given: unknown): { readonly filter: HeldFilter | undefined } | { readonly refused: string } {
  if (!isPlain(given)) return { refused: "a filter is an object from filter fields to one value or a list of values" };
  const names = Object.keys(given);
  if (plan === undefined) {
    return names.length === 0 ? { filter: undefined } : { refused: `${shown(names[0] as string)}: the topic declares no filter and takes {} only` };
  }
  const unknown = names.find((name) => !plan.fields.some((field) => field.name === name));
  if (unknown !== undefined) {
    return { refused: `${shown(unknown)}: not a filter field of the topic, whose filter fields are ${plan.fields.map((field) => field.name).join(", ")}` };
  }
  const filter: (ReadonlySet<FilterValue> | undefined)[] = [];
  for (const field of plan.fields) {
    if (!Object.hasOwn(given, field.name)) {
      if (!field.optional) return { refused: `${field.name}: the topic requires this field, with at least one value` };
      filter.push(undefined);
      continue;
    }
    const value = given[field.name];
    const list = Array.isArray(value) ? value : [value];
    if (list.length === 0) return { refused: `${field.name}: a field named gives at least one value` };
    const values = new Set<FilterValue>();
    for (let position = 0; position < list.length; position++) {
      const written = writtenValue(field.type, list[position]);
      if ("refused" in written) return { refused: `${field.name}${Array.isArray(value) ? `[${position}]` : ""}: ${written.refused}` };
      values.add(written.value);
    }
    if (field.max !== undefined && values.size > field.max) {
      return { refused: `${field.name}: ${values.size} values, where the topic takes at most ${field.max}` };
    }
    filter.push(values);
  }
  return { filter: filter.some((values) => values !== undefined) ? filter : undefined };
}

/**
 * A written message's values of `plan`'s fields, in the plan's order: the field's value, each item of a list, or
 * undefined for a field the message lacks.
 */
export function filterValues(plan: TopicFilterPlan, written: unknown): readonly (readonly FilterValue[] | undefined)[] {
  const message = isPlain(written) ? written : {};
  return plan.fields.map((field) => {
    const value = Object.hasOwn(message, field.name) ? message[field.name] : undefined;
    if (value === undefined || value === null) return undefined;
    return (Array.isArray(value) ? value : [value]) as FilterValue[];
  });
}

/**
 * The rule: whether a message with `values` passes `filter`. Each field the filter names must share a value with the
 * message's field; a field the message lacks shares none. `found` is a field already known to pass (the one a lookup
 * found the subscription by), or -1.
 */
export function passes(filter: HeldFilter, values: readonly (readonly FilterValue[] | undefined)[], found: number): boolean {
  for (let field = 0; field < filter.length; field++) {
    const wanted = filter[field];
    if (wanted === undefined || field === found) continue;
    const held = values[field];
    if (held === undefined) return false;
    let shared = false;
    for (const value of held) {
      if (wanted.has(value)) {
        shared = true;
        break;
      }
    }
    if (!shared) return false;
  }
  return true;
}

/**
 * The JSON Schema of the filter a subscription may give for a topic whose filter is `plan`: each field as one value or
 * a list of values of the field's type, as a client may send them. A topic without a filter takes `{}` only.
 */
export function filterJsonSchema(plan: TopicFilterPlan | undefined): Record<string, unknown> {
  if (plan === undefined) return { type: "object", additionalProperties: false };
  const properties: Record<string, unknown> = {};
  for (const field of plan.fields) {
    const { $schema: _, ...value } = z.toJSONSchema(field.type, { io: "input" }) as Record<string, unknown>;
    const list = { type: "array", items: value, minItems: 1, ...(field.max === undefined ? {} : { maxItems: field.max }) };
    properties[field.name] = { anyOf: [value, list] };
  }
  const required = plan.fields.filter((field) => !field.optional).map((field) => field.name);
  return { type: "object", additionalProperties: false, properties, ...(required.length > 0 ? { required } : {}) };
}
