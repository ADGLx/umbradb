import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import type { ApiRegistry } from "../../src/modules/declaration.js";
import { defineArea } from "../../src/modules/area.js";
import { binaryData, defineBinaryQueryRoute, defineBinaryRoute, defineRoute } from "../../src/modules/route.js";
import type { ApiDocs } from "../../src/runner/api-docs.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";

/** The documentation (`src/runner/api-docs.ts`, `src/runner/openapi.ts`) as the module API serves it, over a stand-in database. */

/** Module `m`'s area, named as the module, so its paths and ids are as before areas. */
const AREA = defineArea({ name: "m" });

const HASH = new Uint8Array(32).fill(0xab);

// biome-ignore lint/suspicious/noExplicitAny: a recursive schema
const Tree: z.ZodType<{ name: string; children: unknown[] }> = z.object({ name: z.string(), get children(): any { return z.array(Tree); } });
const TREE = { name: "a", children: [{ name: "b", children: [] }] };

function apiOf(register: (api: ApiRegistry) => void, { docs = "spec", read }: { docs?: ApiDocs; read?: () => never } = {}) {
  const routes = new ApiRoutes({ docs });
  const registration = routes.open("m");
  register(registration.registry);
  registration.close();
  routes.check();
  const handle: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: HASH }] });
  const api = new ModuleApi(routes, { db: { read: read ?? ((body) => body(handle)) }, timeoutMs: 1_000 });
  return api;
}

// biome-ignore lint/suspicious/noExplicitAny: the document is read as plain JSON
async function documentOf(api: ModuleApi): Promise<any> {
  const response = await api.answer({ method: "GET", path: "/openapi.json" });
  expect(response.status).toBe(200);
  return JSON.parse(response.body as string);
}

const routesOf = (registry: ApiRegistry) => {
  registry.route(
    defineRoute({
      area: AREA,
      name: "tree",
      description: "A tree at a depth.",
      input: z.object({ depth: z.int(), label: z.string().describe("a label").optional() }),
      output: Tree,
      http: { method: "GET", path: "/v1/tree/:depth" },
      handle: async () => TREE,
    }),
  );
  registry.route(defineRoute({ area: AREA, name: "echo", http: { method: "POST", path: "/echo" }, input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), handle: async (input) => input }));
  registry.binaryRoute(defineBinaryRoute({ area: AREA, name: "blob", http: { method: "GET", path: "/blob" }, input: z.object({}), handle: async () => binaryData(new Uint8Array(4), "application/octet-stream") }));
  registry.http("GET", "/m/raw", async () => ({ status: 200, body: null }));
};

describe("GET /openapi.json", () => {
  it("describes each route at its path and method, and leaves raw handlers out", async () => {
    const doc = await documentOf(apiOf(routesOf));
    expect(Object.keys(doc.paths).sort()).toEqual(["/m/blob", "/m/echo", "/m/v1/tree/{depth}"]);
    const tree = doc.paths["/m/v1/tree/{depth}"].get;
    expect([tree.operationId, tree.tags, tree.summary]).toEqual(["m.tree", ["m"], "A tree at a depth."]);
    expect(doc.paths["/m/echo"].post.operationId).toBe("m.echo");
  });

  it("tags each operation with its area, not its module, and lists each area once with its description", async () => {
    const ledger = defineArea({ name: "ledger", description: "The ledger's state." });
    const head = defineRoute({ area: ledger, name: "head", http: { method: "GET", path: "/head" }, input: z.object({}), output: z.null(), handle: async () => null });
    const doc = await documentOf(
      apiOf((registry) => {
        registry.route(head);
        routesOf(registry);
      }),
    );
    expect(doc.paths["/ledger/head"].get).toMatchObject({ operationId: "ledger.head", tags: ["ledger"] });
    expect(doc.tags).toEqual([{ name: "ledger", description: "The ledger's state." }, { name: "m" }]);
  });

  it("gives a GET's input as path and query parameters, and a POST's as its body", async () => {
    const doc = await documentOf(apiOf(routesOf));
    const parameters = doc.paths["/m/v1/tree/{depth}"].get.parameters.map((p: { name: string; in: string; required: boolean; description?: string }) => [p.name, p.in, p.required, p.description]);
    expect(parameters).toEqual([
      ["depth", "path", true, undefined],
      ["label", "query", false, "a label"],
    ]);
    expect(doc.paths["/m/echo"].post.requestBody.content["application/json"].schema.properties.text).toEqual({ type: "string" });
  });

  it("documents an output schema the route's real answer validates against, recursive refs resolved", async () => {
    const api = apiOf(routesOf);
    const doc = await documentOf(api);
    const answered = await api.answer({ method: "GET", path: "/m/v1/tree/3", query: [] });
    const schema = doc.paths["/m/v1/tree/{depth}"].get.responses["200"].content["application/json"].schema;
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile({ ...schema, components: doc.components });
    expect(validate(JSON.parse(answered.body as string))).toBe(true);
    expect(validate({ name: "a", children: [{ name: 1, children: [] }] })).toBe(false);
  });

  it("gives a union of literals as the enum it means, and leaves other unions alone", async () => {
    const doc = await documentOf(
      apiOf((registry) =>
        registry.route(
          defineRoute({
            area: AREA,
            name: "pick",
            input: z.object({ kind: z.union([z.literal(1), z.literal(2)]).describe("which"), mixed: z.union([z.literal("a"), z.literal(2)]), either: z.union([z.string(), z.int()]) }),
            output: z.null(),
            http: { method: "GET", path: "/pick" },
            handle: async () => null,
          }),
        ),
      ),
    );
    const schemas = Object.fromEntries(doc.paths["/m/pick"].get.parameters.map((p: { name: string; schema: unknown }) => [p.name, p.schema]));
    expect(schemas.kind).toEqual({ type: "number", enum: [1, 2], description: "which" });
    expect(schemas.mixed).toEqual({ enum: ["a", 2] });
    expect(schemas.either.anyOf.map((member: { type: string }) => member.type)).toEqual(["string", "integer"]);
  });

  it("gives a binary route its range and ifMatch parameters, naming their headers, If-None-Match and If-Range as headers, and a partial answer of any type", async () => {
    const blob = (await documentOf(apiOf(routesOf))).paths["/m/blob"].get;
    const parameters = blob.parameters.map((p: { name: string; in: string; required: boolean; description: string }) => [p.name, p.in, p.required, p.description.includes("header instead")]);
    expect(parameters).toEqual([
      ["range", "query", false, true],
      ["ifMatch", "query", false, true],
      ["If-None-Match", "header", false, false],
      ["If-Range", "header", false, false],
    ]);
    expect(Object.keys(blob.responses)).toEqual(["200", "206", "304", "default"]);
    expect(Object.keys(blob.responses["200"].content)).toEqual(["*/*"]);
    // A 304 has no body, and the ETag a 200 has.
    expect([blob.responses["304"].content, Object.keys(blob.responses["304"].headers)]).toEqual([undefined, expect.arrayContaining(["ETag", "X-Umbra-Height"])]);
  });

  it("gives a binary route's declared contentType as its answers' media type", async () => {
    const api = apiOf((registry) =>
      registry.binaryRoute(defineBinaryRoute({ area: AREA, name: "png", http: { method: "GET", path: "/png" }, input: z.object({}), contentType: "image/png", handle: async () => binaryData(new Uint8Array(1), "image/png") })),
    );
    const png = (await documentOf(api)).paths["/m/png"].get;
    expect([Object.keys(png.responses["200"].content), Object.keys(png.responses["206"].content)]).toEqual([["image/png"], ["image/png"]]);
  });

  it("gives the JSON a binary route may answer beside its bytes, on its 200 alone", async () => {
    const api = apiOf((registry) =>
      registry.binaryRoute(
        defineBinaryRoute({
          area: AREA,
          name: "both",
          http: { method: "GET", path: "/both" },
          input: z.object({}),
          contentType: "image/png",
          json: z.strictObject({ size: z.int() }),
          handle: async () => ({ json: { size: 1 } }),
        }),
      ),
    );
    const both = (await documentOf(api)).paths["/m/both"].get;
    expect([Object.keys(both.responses["200"].content), Object.keys(both.responses["206"].content)]).toEqual([["image/png", "application/json"], ["image/png"]]);
    expect(both.responses["200"].content["application/json"].schema).toMatchObject({ type: "object", required: ["size"] });
  });

  it("gives a binary query route its parameters, a body of bytes with its limit, and an answer of any type", async () => {
    const api = apiOf((registry) =>
      registry.binaryQueryRoute(
        defineBinaryQueryRoute({
          area: AREA,
          name: "ask",
          input: z.object({ height: z.coerce.number().int(), table: z.string() }),
          http: { method: "POST", path: "/:height/ask" },
          maxRequestBytes: 4096,
          handle: async () => binaryData(new Uint8Array(2), "application/octet-stream"),
        }),
      ),
    );
    const ask = (await documentOf(api)).paths["/m/{height}/ask"].post;
    expect(ask.parameters.map((p: { name: string; in: string }) => [p.name, p.in])).toEqual([
      ["height", "path"],
      ["table", "query"],
    ]);
    expect(Object.keys(ask.requestBody.content)).toEqual(["application/octet-stream"]);
    expect(ask.requestBody.description).toContain("at most 4096");
    expect(Object.keys(ask.responses)).toEqual(["200", "default"]);
    expect(Object.keys(ask.responses["200"].content)).toEqual(["*/*"]);
  });

  it("answers without reading the database", async () => {
    const doc = await documentOf(apiOf(routesOf, { read: () => { throw new Error("read"); } }));
    expect(Object.keys(doc.paths)).toHaveLength(3);
  });

  it("answers another method 405 with Allow: GET", async () => {
    const response = await apiOf(routesOf).answer({ method: "POST", path: "/openapi.json", body: "{}" });
    expect([response.status, response.headers.Allow]).toEqual([405, "GET"]);
  });

  it("refuses a module that registers its path", () => {
    expect(() => apiOf((registry) => registry.http("POST", "/openapi.json", async () => ({ status: 200, body: null })))).toThrow(
      "m registered POST /openapi.json, where the core serves the API's documentation (apiDocs)",
    );
  });
});

describe("apiDocs", () => {
  const raw = (path: string) => (registry: ApiRegistry) => registry.http("GET", path, async () => ({ status: 200, body: { mine: true } }));

  it("off serves nothing and leaves the paths to modules", async () => {
    const api = apiOf(raw("/openapi.json"), { docs: "off" });
    const response = await api.answer({ method: "GET", path: "/openapi.json" });
    expect(JSON.parse(response.body as string)).toEqual({ mine: true });
  });

  it("spec serves the documents but not the UIs, and the document links no page", async () => {
    const api = apiOf(routesOf, { docs: "spec" });
    expect((await api.answer({ method: "GET", path: "/asyncapi.json" })).status).toBe(200);
    expect((await api.answer({ method: "GET", path: "/docs" })).status).toBe(404);
    expect((await documentOf(api)).info.description).toBeUndefined();
    expect(() => apiOf(raw("/docs"), { docs: "spec" })).not.toThrow();
  });

  it("ui serves a page under a CSP without inline script, its initializer and the vendored Swagger UI", async () => {
    const api = apiOf(routesOf, { docs: "ui" });
    const page = await api.answer({ method: "GET", path: "/docs" });
    expect(page.headers["content-type"]).toMatch(/^text\/html/);
    expect(page.headers["content-security-policy"]).toContain("script-src 'self';");
    expect(page.body as string).not.toMatch(/<script>/);
    for (const asset of ["/docs/init.js", "/docs/swagger-ui-bundle.js", "/docs/swagger-ui.css"]) {
      const response = await api.answer({ method: "GET", path: asset });
      expect([asset, response.status]).toEqual([asset, 200]);
    }
    const bundle = await api.answer({ method: "GET", path: "/docs/swagger-ui-bundle.js" });
    expect(Buffer.from(bundle.body as Uint8Array).toString("utf8")).toContain("SwaggerUIBundle");
    expect((await documentOf(api)).info.description).toContain("(docs/events)");
  });

  it("ui serves the topics' page, its initializer and the vendored AsyncAPI renderer", async () => {
    const api = apiOf(routesOf, { docs: "ui" });
    const page = await api.answer({ method: "GET", path: "/docs/events" });
    expect(page.headers["content-type"]).toMatch(/^text\/html/);
    expect(page.body as string).not.toMatch(/<script>/);
    for (const asset of ["/docs/events.js", "/docs/asyncapi-standalone.js", "/docs/asyncapi.css"]) {
      const response = await api.answer({ method: "GET", path: asset });
      expect([asset, response.status]).toEqual([asset, 200]);
    }
    const bundle = await api.answer({ method: "GET", path: "/docs/asyncapi-standalone.js" });
    expect(Buffer.from(bundle.body as Uint8Array).toString("utf8")).toContain("AsyncApiStandalone");
  });

  it("ui reserves the UI's paths", () => {
    expect(() => apiOf(raw("/docs"), { docs: "ui" })).toThrow("where the core serves the API's documentation");
  });
});
