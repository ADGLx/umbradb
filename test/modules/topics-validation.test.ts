import { describe, expect, it } from "vitest";
import { z } from "zod";
import { UmbraError } from "../../src/db/errors.js";
import { bigintText, uintText } from "../../src/helpers/bigint-text.js";
import { defineArea } from "../../src/modules/area.js";
import { validateDeclarations } from "../../src/modules/validation.js";
import { defineTopic } from "../../src/modules/topic.js";
import { declaration, userModules } from "./declarations.js";

// Validation of a module's `topics`, applied also to a declaration built without types: a list of `{ area, name, schema }`,
// each name lowerCamelCase and declared once in its area, each schema a zod schema whose wire side JSON can carry. Each
// refusal is `invalid-declaration`, naming the field.

const AREA = defineArea({ name: "probe" });
const OTHER_AREA = defineArea({ name: "other" });
const HEIGHTS = defineTopic(AREA, "heights", z.object({ height: bigintText() }));

/** The refusal of validating a module with `topics` alone as a user module. */
function refusal(topics: unknown): UmbraError {
  try {
    validateDeclarations(userModules([{ ...declaration("m"), topics }]));
  } catch (error) {
    if (error instanceof UmbraError) return error;
    throw error;
  }
  return expect.unreachable("expected a refusal");
}

describe("topics in a declaration", () => {
  it("accepts a module's topics, none, and an empty list", () => {
    const modules = [
      declaration("with-topics", { topics: [HEIGHTS, defineTopic(AREA, "rows2", z.array(z.string()), { description: "Rows." })] }),
      declaration("one-name-two-areas", { topics: [HEIGHTS, defineTopic(OTHER_AREA, "heights", HEIGHTS.schema)] }),
      declaration("no-topics"),
      declaration("empty-topics", { topics: [] }),
    ];
    expect(validateDeclarations(userModules(modules)).user).toEqual(modules);
  });

  const cases: { name: string; topics: unknown; field: string; says: string }[] = [
    { name: "not a list", topics: HEIGHTS, field: "topics", says: "a list of topics" },
    { name: "a topic that is not an object", topics: ["heights"], field: "topics[0]", says: "a topic" },
    { name: "a topic with an unknown property", topics: [{ ...HEIGHTS, args: 1 }], field: "topics[0].args", says: "name, schema" },
    { name: "a topic without its area", topics: [{ name: "heights", schema: HEIGHTS.schema }], field: "topics[0].area", says: "an area" },
    { name: "a topic whose area is a bare name", topics: [{ ...HEIGHTS, area: "probe" }], field: "topics[0].area", says: "an area" },
    { name: "a topic whose area's name is not kebab-case", topics: [{ ...HEIGHTS, area: { name: "Probe" } }], field: "topics[0].area", says: "an area" },
    { name: "a topic without its name", topics: [{ area: AREA, schema: HEIGHTS.schema }], field: "topics[0].name", says: "a string" },
    { name: "a name that is not lowerCamelCase", topics: [defineTopic(AREA, "new-blocks", z.string())], field: "topics[0].name", says: "lowerCamelCase" },
    { name: "a topic declared twice", topics: [HEIGHTS, HEIGHTS], field: "topics[1].name", says: "declares the topic probe.heights twice" },
    { name: "a schema that is not zod's", topics: [{ area: AREA, name: "heights", schema: {} }], field: "topics[0].schema", says: "a zod schema" },
    { name: "a description that is not text", topics: [{ ...HEIGHTS, description: 1 }], field: "topics[0].description", says: "a string" },
    { name: "a schema JSON cannot carry", topics: [defineTopic(AREA, "heights", z.bigint())], field: "topics[0].schema", says: "JSON cannot carry" },
  ];
  for (const c of cases) {
    it(`refuses ${c.name} (invalid-declaration)`, () => {
      const error = refusal(c.topics);
      expect(error.code).toBe("invalid-declaration");
      expect(error.details).toMatchObject({ origin: "user", index: 0, field: c.field });
      expect(error.message).toContain(c.says);
    });
  }
});

// A topic's filter (spec 00080): filter fields are top-level fields of the message that hold values, each declaring
// `optional` and `max` only, with `indexBy` one of them.

const bytes32Hex = z.string().regex(/^0x[0-9a-f]{64}$/);
const Output = z.strictObject({ value: bigintText() });
const Changes = z.strictObject({
  address: bytes32Hex,
  tokenTypes: z.array(bytes32Hex),
  memo: z.string().optional(),
  token: uintText(64),
  final: z.boolean(),
  count: z.int(),
  kind: z.union([z.literal("mint"), z.literal("burn")]),
  spent: z.array(Output),
  created: z.array(Output),
  share: z.number(),
  note: z.string().nullable(),
});

describe("a topic's filter in a declaration", () => {
  it("accepts filter fields that hold one value or a list of values: text, integers written either way, booleans", () => {
    const topics = [
      defineTopic(AREA, "changes", Changes, { filter: { address: { max: 256 } }, indexBy: "address" }),
      defineTopic(AREA, "byType", Changes, { filter: { address: { max: 256 }, tokenTypes: { optional: true } }, indexBy: "address" }),
      defineTopic(AREA, "optionalIndex", Changes, { filter: { address: { optional: true } }, indexBy: "address" }),
      defineTopic(AREA, "others", Changes, { filter: { token: { max: 64 }, final: {}, count: {}, kind: {}, memo: { optional: true, max: 1 } }, indexBy: "token" }),
    ];
    const modules = [declaration("filtered", { topics })];
    expect(validateDeclarations(userModules(modules)).user).toEqual(modules);
    expect(topics[0]).toMatchObject({ name: "changes", filter: { address: { max: 256 } }, indexBy: "address" });
  });

  const filtered = (options: unknown, schema: z.ZodType = Changes) => [{ area: AREA, name: "changes", schema, ...(options as object) }];
  const cases: { name: string; topics: unknown; field: string; says: string }[] = [
    // The four declarations of the spec's example 8.
    { name: "a filter field that is not a field of the message", topics: filtered({ filter: { owner: {} }, indexBy: "owner" }), field: "topics[0].filter.owner", says: "not a top-level field of its message" },
    { name: "a filter field that holds objects", topics: filtered({ filter: { spent: {} }, indexBy: "spent" }), field: "topics[0].filter.spent", says: "does not hold one value or a list of values" },
    { name: "a filter with no indexBy", topics: filtered({ filter: { address: {} } }), field: "topics[0].indexBy", says: "a filter and no indexBy" },
    { name: "an indexBy that is not a filter field", topics: filtered({ filter: { address: {} }, indexBy: "created" }), field: "topics[0].indexBy", says: "not one of its filter's fields" },
    { name: "an indexBy with no filter", topics: filtered({ indexBy: "address" }), field: "topics[0].indexBy", says: "indexBy and no filter" },
    { name: "a filter that is not an object", topics: filtered({ filter: ["address"], indexBy: "address" }), field: "topics[0].filter", says: "not an object" },
    { name: "a filter that names no field", topics: filtered({ filter: {} }), field: "topics[0].filter", says: "names no field" },
    { name: "a filter on a message that is not a plain object", topics: filtered({ filter: { address: {} }, indexBy: "address" }, z.array(Changes)), field: "topics[0].filter", says: "not a plain object" },
    { name: "a filter field that holds numbers with fractions", topics: filtered({ filter: { share: {} }, indexBy: "share" }), field: "topics[0].filter.share", says: "does not hold" },
    { name: "a filter field that may be null", topics: filtered({ filter: { note: {} }, indexBy: "note" }), field: "topics[0].filter.note", says: "does not hold" },
    { name: "a max of zero", topics: filtered({ filter: { address: { max: 0 } }, indexBy: "address" }), field: "topics[0].filter.address.max", says: "a positive integer" },
    { name: "a max that is no integer", topics: filtered({ filter: { address: { max: 1.5 } }, indexBy: "address" }), field: "topics[0].filter.address.max", says: "a positive integer" },
    { name: "an optional that is not a boolean", topics: filtered({ filter: { address: { optional: "yes" } }, indexBy: "address" }), field: "topics[0].filter.address.optional", says: "true or false" },
    { name: "a filter field that declares a type", topics: filtered({ filter: { address: { type: "string" } }, indexBy: "address" }), field: "topics[0].filter.address.type", says: "optional and max only" },
    { name: "a filter field that is not an object", topics: filtered({ filter: { address: true }, indexBy: "address" }), field: "topics[0].filter.address", says: "{ optional?, max? }" },
  ];
  for (const c of cases) {
    it(`refuses ${c.name} (invalid-declaration)`, () => {
      const error = refusal(c.topics);
      expect(error.code).toBe("invalid-declaration");
      expect(error.details).toMatchObject({ origin: "user", index: 0, field: c.field });
      expect(error.message).toContain(c.says);
      expect(error.message).toContain("the user module m's topic changes");
    });
  }
});
