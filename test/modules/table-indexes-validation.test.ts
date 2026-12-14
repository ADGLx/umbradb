import { describe, expect, it } from "vitest";
import { UmbraError } from "../../src/db/errors.js";
import { tableIndexRequests } from "../../src/modules/adapters.js";
import { validateDeclarations } from "../../src/modules/validation.js";
import { declaration, userModules } from "./declarations.js";

// A module's `tableIndexes`: each names an item the module requires or may use, one or more distinct columns, and a
// `where` whose `$n` are all given. Each refusal is `invalid-declaration`, naming the field. The item's table is resolved against
// the database's providers when startup builds the index.

const INDEX = { item: "block-header", table: "headers", columns: ["height"] };

function refusal(tableIndexes: unknown): UmbraError {
  try {
    validateDeclarations(userModules([{ ...declaration("m"), tableIndexes }]));
  } catch (error) {
    if (error instanceof UmbraError) return error;
    throw error;
  }
  return expect.unreachable("expected a refusal");
}

describe("tableIndexes in a declaration", () => {
  it("accepts indexes with and without a where, with params of every kind, none, and an empty list", () => {
    const modules = [
      declaration("plain", { tableIndexes: [INDEX] }),
      declaration("partial", {
        tableIndexes: [
          { ...INDEX, columns: ["hash", "height"], where: "hash IS NOT NULL" },
          { ...INDEX, where: "hash = $1 OR height > $2 OR $3 OR $4 OR $5 IS NULL OR $6 = 'x'", params: [new Uint8Array([1]), 5n, true, 1, null, "y"] },
        ],
      }),
      declaration("none"),
      declaration("empty", { tableIndexes: [] }),
    ];
    expect(validateDeclarations(userModules(modules)).user).toEqual(modules);
  });

  const cases: { name: string; indexes: unknown; field: string; says: string }[] = [
    { name: "not a list", indexes: INDEX, field: "tableIndexes", says: "a list of table indexes" },
    { name: "an index that is not an object", indexes: ["headers"], field: "tableIndexes[0]", says: "a table index" },
    { name: "an unknown property", indexes: [{ ...INDEX, name: "by-height" }], field: "tableIndexes[0].name", says: "item, table, columns" },
    { name: "an item the module does not require", indexes: [{ ...INDEX, item: "chain-events" }], field: "tableIndexes[0].item", says: "add chain-events to requires" },
    { name: "no table", indexes: [{ item: "block-header", columns: ["height"] }], field: "tableIndexes[0].table", says: "a string" },
    { name: "no columns", indexes: [{ ...INDEX, columns: [] }], field: "tableIndexes[0].columns", says: "one or more column names" },
    { name: "a column twice", indexes: [{ ...INDEX, columns: ["height", "height"] }], field: "tableIndexes[0].columns", says: "each once" },
    { name: "an empty where", indexes: [{ ...INDEX, where: " " }], field: "tableIndexes[0].where", says: "a condition" },
    { name: "params without a where", indexes: [{ ...INDEX, params: [1] }], field: "tableIndexes[0].params", says: "without a where" },
    { name: "a param of another kind", indexes: [{ ...INDEX, where: "height > $1", params: [{}] }], field: "tableIndexes[0].params", says: "finite numbers" },
    { name: "a param that is not finite", indexes: [{ ...INDEX, where: "height > $1", params: [Number.NaN] }], field: "tableIndexes[0].params", says: "finite numbers" },
    { name: "a $n beyond the params", indexes: [{ ...INDEX, where: "height > $2", params: [1] }], field: "tableIndexes[0].where", says: "$1 to $1" },
    { name: "a $n with no params", indexes: [{ ...INDEX, where: "height > $1" }], field: "tableIndexes[0].where", says: "without $n" },
    { name: "$0", indexes: [{ ...INDEX, where: "height > $0", params: [1] }], field: "tableIndexes[0].where", says: "$1 to $1" },
  ];
  for (const c of cases) {
    it(`refuses ${c.name} (invalid-declaration)`, () => {
      const error = refusal(c.indexes);
      expect(error.code).toBe("invalid-declaration");
      expect(error.details).toMatchObject({ origin: "user", index: 0, field: c.field });
      expect(error.message).toContain(c.says);
    });
  }
});

describe("tableIndexRequests", () => {
  const provider = declaration("provider");
  const requester = (index: Record<string, unknown>) =>
    declaration("requester", { requires: ["provider-rows"], tableIndexes: [{ item: "provider-rows", table: "rows", columns: ["height"], ...index }] });

  it("resolves each index to its provider's schema, keeping where and params", () => {
    const where = { where: "height > $1", params: [7n] };
    expect(tableIndexRequests(requester(where), [provider])).toEqual([
      { schema: "provider", table: "rows", columns: ["height"], where: "height > $1", params: [7n] },
    ]);
    expect(tableIndexRequests(declaration("other"), [provider])).toEqual([]);
  });

  it("refuses an item no module provides as a table, a public item in a private process, and a table the item does not list", () => {
    for (const [modules, index, publicItems, says] of [
      [[], {}, [], "no module of this database provides provider-rows"],
      [[], {}, ["provider-rows"], "provider-rows is a public item, which a private process only reads"],
      [[provider], { table: "other" }, [], "provider-rows's tables are rows"],
    ] as const) {
      let error: unknown;
      try {
        tableIndexRequests(requester(index), modules, new Set(publicItems));
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(UmbraError);
      expect((error as UmbraError).code).toBe("invalid-declaration");
      expect((error as UmbraError).details).toMatchObject({ module: "requester", field: "tableIndexes[0]" });
      expect((error as UmbraError).message).toContain(says);
    }
  });

  it("leaves out an index on a mayUse item no module provides, and resolves it once one does", () => {
    const user = declaration("user", { mayUse: ["provider-rows"], tableIndexes: [{ item: "provider-rows", table: "rows", columns: ["height"] }] });
    expect(validateDeclarations(userModules([user])).user).toEqual([user]);
    expect(tableIndexRequests(user, [])).toEqual([]);
    expect(tableIndexRequests(user, [provider])).toEqual([{ schema: "provider", table: "rows", columns: ["height"] }]);
    // A public item in a private process is still refused, provided or not.
    expect(() => tableIndexRequests(user, [], new Set(["provider-rows"]))).toThrow(/provider-rows is a public item/);
    // Negative control: the same index on a required item with no provider is refused.
    expect(() => tableIndexRequests(requester({}), [])).toThrow(/no module of this database provides provider-rows/);
  });
});
