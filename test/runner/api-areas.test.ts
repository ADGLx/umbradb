import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CHAIN_AREA } from "../../src/modules/areas.js";
import { UmbraError } from "../../src/db/errors.js";
import { defineArea, mergeAreas } from "../../src/modules/area.js";
import { defineRoute, type Route } from "../../src/modules/route.js";
import { defineTopic } from "../../src/modules/topic.js";
import { ApiRoutes } from "../../src/runner/module-api.js";
import { openApiDocument } from "../../src/runner/openapi.js";

/** Routes and topics are named by area, never by the module that serves them (issue #55). */

const route = (area = CHAIN_AREA, name = "getThing", path = "/thing"): Route =>
  defineRoute({ area, name, input: z.object({}), output: z.object({}), http: { method: "GET", path }, handle: async () => ({}) });

const registered = (routes: ApiRoutes, module: string, ...declared: Route[]): void => {
  const registration = routes.open(module);
  for (const r of declared) registration.registry.route(r);
  registration.close();
};

const thrown = (run: () => void): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
};

describe("areas", () => {
  it("serves a route at /<area><path> with the id <area>.<name>, whichever module registers it", () => {
    for (const module of ["mod-one", "mod-two"]) {
      const routes = new ApiRoutes();
      registered(routes, module, route());
      const [entry] = routes.routes;
      expect(entry?.id).toBe(`${CHAIN_AREA.name}.getThing`);
      expect(entry?.http.path).toBe(`/${CHAIN_AREA.name}/thing`);
      expect(entry?.module).toBe(module);
    }
  });

  it("serves path / at the area itself", () => {
    const routes = new ApiRoutes();
    registered(routes, "m", route(CHAIN_AREA, "root", "/"));
    expect(routes.routes[0]?.http.path).toBe(`/${CHAIN_AREA.name}`);
  });

  it("refuses a route without an area or without http", () => {
    const routes = new ApiRoutes();
    const registration = routes.open("m");
    const { area: _area, ...noArea } = route();
    const { http: _http, ...noHttp } = route();
    expect(() => registration.registry.route(noArea as Route)).toThrow(/whose area is not an area/);
    expect(() => registration.registry.route(noHttp as Route)).toThrow(/every route says where HTTP serves it/);
  });

  it("refuses an area name that is not lowercase words joined by -", () => {
    for (const name of ["Chain", "chain_x", "-chain", "chain-", "", "a".repeat(64)]) expect(() => defineArea({ name })).toThrow(TypeError);
    expect(defineArea({ name: "token-metadata" }).name).toBe("token-metadata");
  });

  it("lets two modules serve one area, and refuses two routes of one id with duplicate-api-route", () => {
    const shared = new ApiRoutes();
    registered(shared, "a", route(CHAIN_AREA, "getOne", "/one"));
    registered(shared, "b", route(CHAIN_AREA, "getTwo", "/two"));
    expect(() => shared.check()).not.toThrow();

    const clash = new ApiRoutes();
    registered(clash, "a", route(CHAIN_AREA, "getThing", "/one"));
    registered(clash, "b", route(CHAIN_AREA, "getThing", "/two"));
    const error = thrown(() => clash.check()) as UmbraError;
    expect(error).toBeInstanceOf(UmbraError);
    expect(error.code).toBe("duplicate-api-route");
    expect(error.details).toEqual({ kind: "route", route: `${CHAIN_AREA.name}.getThing`, modules: ["a", "b"] });
  });

  it("refuses two topics of one id across modules with duplicate-api-route", () => {
    const area = defineArea({ name: "things" });
    const topic = defineTopic(area, "changes", z.object({}));
    const error = thrown(() =>
      new ApiRoutes().check([
        { module: "a", topic },
        { module: "b", topic: defineTopic(area, "changes", z.object({})) },
      ]),
    ) as UmbraError;
    expect(error.code).toBe("duplicate-api-route");
    expect(error.details).toEqual({ kind: "topic", route: "things.changes", modules: ["a", "b"] });
  });

  it("matches areas by name: a description given once is kept, two different ones refuse with conflicting-api-area", () => {
    const bare = defineArea({ name: "things" });
    const described = defineArea({ name: "things", description: "Things." });
    expect(mergeAreas([bare, described, bare]).areas.get("things")).toEqual(described);

    const routes = new ApiRoutes();
    registered(routes, "a", route(described, "getOne", "/one"));
    registered(routes, "b", route(bare, "getTwo", "/two"));
    expect(() => routes.check()).not.toThrow();

    const other = defineTopic(defineArea({ name: "things", description: "Other things." }), "changes", z.object({}));
    const error = thrown(() => routes.check([{ module: "c", topic: other }])) as UmbraError;
    expect(error.code).toBe("conflicting-api-area");
    expect(error.details).toEqual({ area: "things", descriptions: ["Things.", "Other things."] });
  });

  it("tags each OpenAPI operation with its area, described once at the top", () => {
    const routes = new ApiRoutes();
    registered(routes, "a", route(CHAIN_AREA, "getOne", "/one"));
    registered(routes, "b", route(CHAIN_AREA, "getTwo", "/two"));
    const document = openApiDocument(routes.routes) as { tags: unknown; paths: Record<string, { get: { tags: unknown; operationId: unknown } }> };
    expect(document.tags).toEqual([{ name: CHAIN_AREA.name, description: CHAIN_AREA.description }]);
    expect(document.paths[`/${CHAIN_AREA.name}/two`]?.get).toMatchObject({ tags: [CHAIN_AREA.name], operationId: `${CHAIN_AREA.name}.getTwo` });
  });
});
