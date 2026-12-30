import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bigintText, uintText } from "../../src/helpers/bigint-text.js";
import { encodeAsciiJson } from "../../src/runner/api-json.js";
import { jsonWriter } from "../../src/runner/json-writer.js";
import { declaredRoutes, everyAnswerSchema } from "./every-route.js";

/**
 * The one-pass writer of a route's answer (`src/runner/json-writer.ts`) against the two steps it stands in for,
 * `z.encode` then `encodeAsciiJson`: the same text for each value they take, and nothing for each they refuse. First
 * kind by kind, then on the schema of every route, with generated values, right and wrong.
 */

/** What the two steps write for `value`, or undefined when either refuses it. */
function twoSteps(schema: z.ZodType, value: unknown): string | undefined {
  try {
    return encodeAsciiJson(z.encode(schema, value as never));
  } catch {
    return undefined;
  }
}

/** The writer of `schema`, which must have one. */
function writerOf(schema: z.ZodType) {
  const write = jsonWriter(schema);
  if (write === undefined) throw new Error("the schema has no writer");
  return write;
}

const HASH = `0x${"0a".repeat(32)}`;
const hash = () => z.string().regex(/^0x[0-9a-f]{64}$/);

/** An object whose fields are read from its prototype, beside one of its own. */
class Row {
  constructor(readonly own: string) {}
  get a(): string {
    return this.own;
  }
}
const cyclic: { items: unknown[] } = { items: [] };
cyclic.items.push(cyclic.items);

/** A schema, and values it takes and refuses: which are which, the two steps say. */
const KINDS: readonly (readonly [string, z.ZodType, readonly unknown[]])[] = [
  ["text", z.string(), ["", "plain", 'a"b\\c/', "<a href='x'>&amp;</a>", "é 漢 😀", "\ud800", "\u0000\t\n\u007f\u2028", 1, null, undefined, new String("a")]],
  ["text with a pattern", z.string().regex(/^a+$/), ["aaa", "ab", "", 7, null]],
  ["text with a pattern that keeps its place", z.string().regex(/a/g), ["a", "a", "ba", "b", "a"]],
  ["hex", hash(), [HASH, HASH.toUpperCase(), `${HASH}\n`, HASH.slice(1), "", 0n]],
  ["hex of some pattern that is no hex", z.string().regex(/^0x[0-9a-f]{2}$/m), ["0x00", '"\n0x00', "0x0"]],
  ["text of a length", z.string().min(2).max(3), ["ab", "abc", "a", "abcd", "😀", "😀😀", "😀😀😀"]],
  ["a format of text", z.email(), ["a@b.co", "a"]],
  ["a number", z.number(), [0, -0, 1.5, 1e21, 1e-7, -3, Number.MAX_VALUE, Number.NaN, Number.POSITIVE_INFINITY, 1n, "1", null]],
  ["an integer", z.int(), [0, -0, 2 ** 53 - 1, 2 ** 53, 1.5, "1", undefined]],
  ["an integer in a range", z.int().min(0).max(255), [0, 255, 256, -1, -0]],
  ["an integer of a multiple", z.int().multipleOf(5), [10, 11, 0]],
  ["a 32-bit integer", z.int32(), [2 ** 31 - 1, 2 ** 31, 0.5]],
  ["a boolean", z.boolean(), [true, false, 0, "true", null]],
  ["an enum", z.enum(["a", "é<"]), ["a", "é<", "b", 0]],
  ["literals", z.literal([1, "x", null, true, 0]), [1, "x", null, true, -0, 2, "1", undefined, false]],
  ["an integer as text", uintText(64), [0n, 2n ** 64n - 1n, 2n ** 64n, -1n, 5, "5", null]],
  ["an integer as text, refined and described", uintText(64).refine((n) => n % 2n === 0n).describe("even"), [2n, 3n, 2n ** 64n]],
  ["a signed integer as text", bigintText(), [-5n, 0n, 10n ** 78n - 1n, 10n ** 78n]],
  ["nullable", z.string().nullable(), [null, "a", undefined, 1]],
  ["nullable with a check", z.string().nullable().refine((value) => value !== null), [null, "a"]],
  ["a list", z.array(z.int()), [[], [1], [1, 2, 3], [1, "2"], [undefined], new Array(2), { length: 0 }, "ab", null]],
  ["a list with a length", z.array(z.string()).min(1).max(2), [[], ["a"], ["a", "b"], ["a", "b", "c"]]],
  ["a list with a check", z.array(z.int()).refine((list) => list.every((n, i) => i === 0 || n > (list[i - 1] as number))), [[1, 2], [2, 1]]],
  ["an object", z.object({ b: z.string(), a: z.int(), "é&": z.int() }), [{ a: 1, "é&": 3, b: "x" }, { b: "x", a: 1, "é&": 3, more: 1 }, { b: "x", a: 1 }, null, [], "a", new Map()]],
  ["a strict object", z.strictObject({ b: z.string(), a: z.int() }), [{ a: 1, b: "x" }, { b: "x", a: 1, more: undefined }, { b: "x", a: undefined }, { b: "x" }]],
  ["an object with no field", z.strictObject({}), [{}, { a: 1 }, new Date(0)]],
  ["fields named by integers", z.strictObject({ b: z.int(), 10: z.int(), 2: z.int() }), [{ b: 1, 10: 2, 2: 3 }]],
  ["a field named as one of every object's", z.strictObject({ toString: z.string().optional() }), [{}, { toString: "a" }]],
  ["optional fields", z.strictObject({ a: z.string().optional(), b: uintText(8).nullable().optional(), c: z.int() }), [{ c: 1 }, { a: undefined, c: 1 }, { a: "x", b: null, c: 1 }, { b: 3n, c: 1 }, { a: null, c: 1 }, { a: "x" }]],
  ["an object of a class", z.strictObject({ a: z.string() }), [new Row("x"), Object.create({ a: "x" }), Object.create({ a: "x", b: 1 })]],
  ["an object of a class, not strict", z.object({ a: z.string() }), [new Row("x"), new Row(1 as never)]],
  ["a union", z.union([z.strictObject({ a: z.int() }), z.strictObject({ a: z.string() }), z.object({ b: z.int() }), z.strictObject({ b: z.int(), c: z.int() })]), [{ a: 1 }, { a: "1" }, { b: 1, c: 2 }, { c: 1 }, { a: null }, null]],
  ["what throws", z.object({ a: z.string().refine((text) => text.at(0)?.toUpperCase() === "A") }), [{ a: "ab" }, { a: 5 }, { get a() { throw new Error("no"); } }]],
  ["a value that holds itself", z.object({ items: z.array(z.array(z.int())) }), [{ items: [[1]] }, cyclic]],
];

/** Schemas the writer does not cover, whose values the two steps write. */
const LEFT: readonly (readonly [string, z.ZodType])[] = [
  ["any value", z.unknown()],
  ["null alone", z.null()],
  ["a record", z.record(z.string(), z.int())],
  ["a tuple", z.tuple([z.int()])],
  ["text made of what is given", z.coerce.string()],
  ["a default", z.object({ a: z.string().default("x") })],
  ["an optional value in a list", z.array(z.string().optional())],
  ["an optional field with its own check", z.object({ a: z.string().optional().refine((text) => text !== "x") })],
  ["a field that may be left out, not undefined", z.object({ a: z.string().exactOptional() })],
  ["an object that keeps other keys", z.looseObject({ a: z.string() })],
  ["an object with a schema for other keys", z.object({}).catchall(z.int())],
  ["a field named __proto__", z.object(Object.defineProperty({}, "__proto__", { value: z.string(), enumerable: true }))],
  ["an exclusive union", z.xor([z.string(), z.string().min(2)])],
  ["a union by a field", z.discriminatedUnion("k", [z.object({ k: z.literal("a") }), z.object({ k: z.literal("b") })])],
  ["a literal undefined", z.literal([undefined, "a"])],
  ["a codec of another kind", z.codec(z.string(), z.number(), { decode: Number, encode: String })],
  ["a transform", z.string().transform(Number)],
];

describe("jsonWriter", () => {
  it.each(KINDS)("writes %s as the two steps do, and nothing for what they refuse", (_name, schema, values) => {
    const write = writerOf(schema);
    for (const value of values) expect(write(value)).toBe(twoSteps(schema, value));
    // Both kinds are among the values, or the comparison says little.
    expect(values.some((value) => write(value) !== undefined)).toBe(true);
  });

  it("leaves a value that a check rewrites to the two steps", () => {
    const schema = z.string().trim();
    expect([writerOf(schema)("a"), writerOf(schema)(" a ")]).toEqual(['"a"', undefined]);
    expect(twoSteps(schema, " a ")).toBe('"a"');
  });

  it.each(LEFT)("leaves %s to the two steps, also inside another schema", (_name, schema) => {
    expect(jsonWriter(schema)).toBeUndefined();
    expect(jsonWriter(z.object({ list: z.array(z.union([z.int(), schema])) }))).toBeUndefined();
  });

  it("leaves a schema that holds itself to the two steps", () => {
    // biome-ignore lint/suspicious/noExplicitAny: a recursive schema
    const Tree: z.ZodType = z.object({ name: z.string(), get children(): any { return z.array(Tree); } });
    expect(jsonWriter(Tree)).toBeUndefined();
  });

  it("writes any text and any number as the two steps do", () => {
    const schema = z.object({ text: z.string(), number: z.number() });
    const write = writerOf(schema);
    fc.assert(
      fc.property(fc.record({ text: fc.string({ unit: fc.oneof(fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)), fc.string({ minLength: 1, maxLength: 1 })) }), number: fc.double() }), (value) => {
        expect(write(value)).toBe(twoSteps(schema, value));
      }),
    );
  });
});

/** Values `schema` takes, of a schema the routes use; a `null` prototype never comes from a handler. */
function valuesOf(schema: z.core.$ZodType): fc.Arbitrary<unknown> {
  const { def } = schema._zod as z.core.$ZodTypes["_zod"];
  const taken = (value: unknown): boolean => z.safeEncode(schema, value as never).success;
  switch (def.type) {
    case "object": {
      const shape = Object.entries(def.shape);
      const requiredKeys = shape.filter(([, field]) => field._zod.def.type !== "optional").map(([name]) => name);
      return fc.record(Object.fromEntries(shape.map(([name, field]) => [name, valuesOf(field)])), { requiredKeys, noNullPrototype: true });
    }
    case "array":
      return fc.array(valuesOf(def.element), { maxLength: 4 }).filter(taken);
    case "optional":
      return fc.option(valuesOf(def.innerType), { nil: undefined });
    case "nullable":
      return fc.option(valuesOf(def.innerType));
    case "union":
      return fc.oneof(...def.options.map(valuesOf));
    case "string": {
      const patterns = (def.checks ?? []).flatMap(({ _zod: { def: check } }) => (check as z.core.$ZodCheckRegexDef).pattern ?? []);
      return (patterns[0] === undefined ? fc.string({ unit: "binary" }) : fc.stringMatching(patterns[0], { size: "small" })).filter(taken);
    }
    case "number":
      return fc.oneof(fc.nat(5), fc.maxSafeInteger(), fc.double()).filter(taken);
    case "boolean":
      return fc.boolean();
    case "enum":
    case "literal":
      return fc.constantFrom(...(schema._zod.values as Set<unknown>));
    case "record":
      return fc.dictionary(fc.string(), valuesOf(def.valueType), { maxKeys: 3, noNullPrototype: true });
    case "pipe":
      return fc.oneof(...[8n, 31n, 63n, 128n, 256n].map((bits) => fc.bigInt(0n, 2n ** bits - 1n))).filter(taken);
    default:
      throw new Error(`no values for ${def.type}: add them`);
  }
}

/** Values that are wrong in most places, and right in some. */
const ODD = [undefined, null, "", "0x0g", "é", -1, 1.5, Number.NaN, 2n ** 300n, -1n, true, [], {}, [null], { a: 1 }];

/** `value` with `odd` in place of one of its parts, chosen by `picks`, or with a key added or taken away. */
function spoiled(value: unknown, picks: readonly number[], odd: unknown): unknown {
  const [pick = 0, ...rest] = picks;
  if (typeof value !== "object" || value === null || rest.length === 0) return odd;
  if (Array.isArray(value)) {
    if (value.length === 0) return [odd];
    const at = pick % value.length;
    return value.map((item, i) => (i === at ? spoiled(item, rest, odd) : item));
  }
  const names = Object.keys(value);
  const at = pick % (names.length + 1);
  const name = names[at];
  if (name === undefined) return { ...value, undeclared: odd };
  const { [name]: part, ...others } = value as Record<string, unknown>;
  return pick % 7 === 0 ? others : { ...value, [name]: spoiled(part, rest, odd) };
}

const SCHEMAS = await everyAnswerSchema();

describe("the answer of every route", () => {
  it("is one the writer covers, but for those listed here", () => {
    expect(SCHEMAS.size).toBe(declaredRoutes());
    const left = [...SCHEMAS].filter(([, schema]) => jsonWriter(schema) === undefined).map(([id]) => id);
    // A route added here is still answered, by the two steps: its schema has a part `jsonWriter` does not cover.
    expect(left).toEqual(["holdings.holdings"]);
  });

  it.each([...SCHEMAS])("%s is written as the two steps write it, and nothing they refuse is", (_id, schema) => {
    const write = jsonWriter(schema);
    if (write === undefined) return;
    fc.assert(
      fc.property(valuesOf(schema), fc.array(fc.nat(1_000), { minLength: 1, maxLength: 6 }), fc.constantFrom(...ODD), (value, picks, odd) => {
        const text = write(value);
        expect(text).toBeDefined();
        expect(text).toBe(twoSteps(schema, value));
        const wrong = spoiled(value, picks, odd);
        expect(write(wrong)).toBe(twoSteps(schema, wrong));
      }),
      { numRuns: 200 },
    );
  });
});
