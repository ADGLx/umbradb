import { describe, expect, it } from "vitest";
import type { ReadHandle, ReadOptions, SchemaWriteHandle } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import { type Statement, statementText } from "../../src/db/repeated-statements.js";
import type { ApiRegistry, ModuleDeclaration, ProcessContext } from "../../src/modules/declaration.js";
import { resolveGraph } from "../../src/modules/graph.js";
import { CallbackFailure } from "../../src/runner/dispatch.js";
import {
  API_ERROR_STATUS,
  ApiError,
  type ApiRequest,
  type ApiResponse,
  ApiRoutes,
  encodeJson,
  ModuleApi,
  registerModuleApis,
} from "../../src/runner/module-api.js";
import { answerChainData, chainDataHeaders, readChainDataView, withViewExtensions } from "../../src/runner/envelope.js";
import { ProcessContexts } from "../../src/runner/process-context.js";
import { declaration } from "../modules/declarations.js";
import { BACKBONE, CORE_BLOCK_FETCH, CORE_CHAIN, entry, graphInput } from "../modules/graph-fixtures.js";

/**
 * The module API without a listener, and its `ApiRegistry`.
 * - The routes and subscription names modules register in `on-start-api` (`ApiRoutes`, `registerModuleApis`), refused
 *   when registered twice (`duplicate-api-route`).
 * - Each request answered through one read bounded by `apiReadTimeoutMs`, with the handler's answer as the handler
 *   wrote it: no envelope header or `extensions` added, no GraphQL response told apart.
 * - The envelope's helpers as a handler calls them (`ModuleApi.answer`).
 * - The wire format of bodies and errors.
 * - Subscriptions (`ModuleApi.subscribe`).
 *
 * Over a database and on `listen.api` it is `api-server.test.ts`; the API read timeouts' request half is
 * `api-timeouts.test.ts`.
 */

const HASH = Uint8Array.from({ length: 32 }, (_, i) => i);
const HEX = `0x${Buffer.from(HASH).toString("hex")}`;
const JSON_TYPE = "application/json; charset=utf-8";
const ENVELOPE = { "X-Umbra-View": "finalized", "X-Umbra-Height": "7", "X-Umbra-Hash": HEX };

/** A fake database whose reads see `height` (null: before S) with `HASH`, recording each read's options. */
function fakeDb(height: bigint | null = 7n, fail?: unknown) {
  const options: (ReadOptions | undefined)[] = [];
  const read: ReadHandle = Object.freeze({
    height,
    query: async (sql: Statement) => {
      if (statementText(sql).startsWith("SELECT hash FROM core_block_commit.blocks")) return [{ hash: HASH }];
      if (fail !== undefined) throw fail;
      return [{ n: 1n }];
    },
  });
  return {
    options,
    read,
    timeoutMs: 1_000,
    db: {
      read<T>(body: (r: ReadHandle) => Promise<T>, given?: ReadOptions): Promise<T> {
        options.push(given);
        return body(read);
      },
    },
  };
}

/** The routes of one module `m` registered by `register`, checked. */
function routesOf(register: (api: ApiRegistry) => void, module = "m"): ApiRoutes {
  const routes = new ApiRoutes();
  const registration = routes.open(module);
  register(registration.registry);
  registration.close();
  routes.check();
  return routes;
}

/** A request. */
const request = (method: string, path: string, rest: Partial<ApiRequest> = {}): ApiRequest => ({ method, path, ...rest });

/** The JSON body of `response`. */
const bodyOf = (response: ApiResponse): unknown =>
  JSON.parse(typeof response.body === "string" ? response.body : Buffer.from(response.body).toString("utf8"));

/** The error a body of `response` names. */
const errorOf = (response: ApiResponse) => (bodyOf(response) as { error: { code: string; message: string } }).error;

/** The error `body` throws. */
function thrown(body: () => unknown): unknown {
  try {
    body();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

const ok = async () => ({ status: 200, body: { ok: true } });

describe("ApiRoutes: what modules register in on-start-api", () => {
  it("collects each module's HTTP routes in registration order", () => {
    const routes = new ApiRoutes();
    const a = routes.open("a");
    a.registry.http("GET", "/blocks/:height", ok);
    a.close();
    const b = routes.open("b");
    b.registry.http("POST", "/", ok);
    b.close();
    routes.check();
    expect(routes.http.map(({ module, method, path }) => [module, method, path])).toEqual([
      ["a", "GET", "/blocks/:height"],
      ["b", "POST", "/"],
    ]);
    expect(Object.isFrozen(routes.http)).toBe(true);
  });

  it("refuses a malformed registration at the call, naming the module", () => {
    const routes = new ApiRoutes();
    const { registry } = routes.open("m");
    const bad: [string, () => void][] = [
      ["a method that is not GET or POST", () => registry.http("PUT" as "GET", "/x", ok)],
      ["a lowercase method", () => registry.http("get" as "GET", "/x", ok)],
      ["a path without its leading slash", () => registry.http("GET", "x", ok)],
      ["a longer path without its leading slash", () => registry.http("GET", "api/x", ok)],
      ["an empty segment", () => registry.http("GET", "/a//b", ok)],
      ["a trailing slash", () => registry.http("GET", "/a/", ok)],
      ["a space", () => registry.http("GET", "/a b", ok)],
      ["a query", () => registry.http("GET", "/a?b=1", ok)],
      ["a percent sign", () => registry.http("GET", "/a%20b", ok)],
      ["a parameter name that is not a name", () => registry.http("GET", "/a/:1x", ok)],
      ["a parameter named twice", () => registry.http("GET", "/:a/:a", ok)],
      ["a path that is not a string", () => registry.http("GET", 7 as unknown as string, ok)],
      ["a handler that is not a function", () => registry.http("GET", "/x", "no" as unknown as typeof ok)],
    ];
    for (const [what, call] of bad) {
      const error = thrown(call);
      expect(error, what).toBeInstanceOf(TypeError);
      expect((error as Error).message, what).toMatch(/^m registered /);
      expect((error as Error).message, what).not.toMatch(/\b(?:[A-Z]{2,5}-\d+|Q\d+)\b/);
    }
    expect(routes.http).toHaveLength(0);
  });

  it("refuses a registration once the module's on-start-api has ended", () => {
    const routes = new ApiRoutes();
    const registration = routes.open("m");
    registration.close();
    expect(() => registration.registry.http("GET", "/x", ok)).toThrow(
      "m registered GET /x after its on-start-api callback ended: modules register their API once, at startup",
    );
    expect(Object.isFrozen(registration.registry)).toBe(true);
  });

  it("refuses two modules registering the same method and path with duplicate-api-route, naming both", () => {
    const routes = new ApiRoutes();
    for (const module of ["a", "b"]) {
      const registration = routes.open(module);
      registration.registry.http("GET", "/api/v4/graphql", ok);
      registration.close();
    }
    const error = thrown(() => routes.check()) as UmbraError;
    expect(error).toBeInstanceOf(UmbraError);
    expect(error.code).toBe("duplicate-api-route");
    expect(error.details).toEqual({ kind: "http", route: "GET /api/v4/graphql", modules: ["a", "b"] });
    expect(error.message).toBe("a and b both register GET /api/v4/graphql: a route is registered once");
  });

  it("refuses the same route twice in one module, and paths that differ only in their parameters' names", () => {
    const same = new ApiRoutes();
    const one = same.open("m");
    one.registry.http("POST", "/q", ok);
    one.registry.http("POST", "/q", ok);
    one.close();
    expect((thrown(() => same.check()) as UmbraError).details).toEqual({ kind: "http", route: "POST /q", modules: ["m", "m"] });
    expect((thrown(() => same.check()) as UmbraError).message).toBe("m registers POST /q twice: a route is registered once");

    const params = new ApiRoutes();
    const a = params.open("a");
    a.registry.http("GET", "/blocks/:height", ok);
    a.close();
    const b = params.open("b");
    b.registry.http("GET", "/blocks/:number", ok);
    b.close();
    expect((thrown(() => params.check()) as UmbraError).details).toEqual({
      kind: "http",
      route: "GET /blocks/:height",
      modules: ["a", "b"],
    });
  });

  it("accepts routes that differ in method, and in a literal against a parameter", () => {
    expect(() =>
      routesOf((api) => {
        api.http("GET", "/a", ok);
        api.http("POST", "/a", ok);
        api.http("GET", "/a/:x", ok);
        api.http("GET", "/a/b", ok);
        api.http("GET", "/heights", ok);
      }),
    ).not.toThrow();
  });
});

describe("ModuleApi.answer: one request, one bounded read, the module's answer", () => {
  it("answers a route with a read bounded by apiReadTimeoutMs and the handler's answer, adding no header", async () => {
    const { db, options, read } = fakeDb();
    const seen: unknown[] = [];
    const routes = routesOf((api) =>
      api.http("GET", "/blocks/:height", async (req, r) => {
        seen.push(req, r === read);
        return { status: 200, headers: { "X-Mine": "1", "x-umbra-height": "0" }, body: { height: r.height } };
      }),
    );
    const response = await new ModuleApi(routes, { db, timeoutMs: 1_234 }).answer(
      request("GET", "/blocks/12", { query: new URLSearchParams("height=99&limit=5&limit=6") }),
    );
    expect(options).toEqual([{ timeoutMs: 1_234 }]);
    expect(seen).toEqual([{ params: { height: "12", limit: "5" }, body: undefined, headers: {} }, true]);
    expect(Object.isFrozen((seen[0] as { params: object }).params)).toBe(true);
    expect(response.status).toBe(200);
    // The handler's own headers, its own X-Umbra-Height among them, and the JSON body's type: nothing of the envelope.
    expect(response.headers).toEqual({ "X-Mine": "1", "x-umbra-height": "0", "Content-Type": JSON_TYPE });
    expect(response.body).toBe('{"height":"7"}');
  });

  it("parses a POST body as JSON, losslessly; an empty body is undefined, and a GET's body is ignored", async () => {
    const bodies: unknown[] = [];
    const routes = routesOf((api) => {
      api.http("POST", "/q", async (req) => {
        bodies.push(req.body);
        return { status: 204, body: undefined };
      });
      api.http("GET", "/q", async (req) => {
        bodies.push(req.body);
        return { status: 204, body: undefined };
      });
    });
    const api = new ModuleApi(routes, fakeDb());
    await api.answer(request("POST", "/q", { body: '{"n": 12345678901234567890, "k": "\\t"}' }));
    await api.answer(request("POST", "/q", { body: "" }));
    await api.answer(request("POST", "/q"));
    const get = await api.answer(request("GET", "/q", { body: "{not json" }));
    expect(bodies).toEqual([{ n: 12345678901234567890n, k: "\t" }, undefined, undefined, undefined]);
    expect(get.status).toBe(204);
    expect(get.body).toBe("");
    expect(get.headers["Content-Type"]).toBeUndefined();
  });

  it("refuses a POST body that is not JSON with 400 invalid-request, calling no handler and opening no read", async () => {
    let called = false;
    const { db, options } = fakeDb();
    const routes = routesOf((api) =>
      api.http("POST", "/q", async () => {
        called = true;
        return { status: 200, body: null };
      }),
    );
    const response = await new ModuleApi(routes, { db, timeoutMs: 1 }).answer(request("POST", "/q", { body: "{" }));
    expect(response.status).toBe(400);
    expect(response.headers).toEqual({ "Content-Type": JSON_TYPE });
    expect(errorOf(response)).toEqual({ code: "invalid-request", message: "the request body is not JSON" });
    expect(called).toBe(false);
    expect(options).toEqual([]);
  });

  it("answers 404 for a path no route has, 405 with Allow for a method it lacks, 400 for a path that cannot be decoded", async () => {
    const routes = routesOf((api) => {
      api.http("POST", "/q", ok);
      api.http("GET", "/q", ok);
      api.http("POST", "/only", ok);
    });
    const api = new ModuleApi(routes, fakeDb());
    const missing = await api.answer(request("GET", "/nothing/here"));
    expect(missing.status).toBe(404);
    expect(errorOf(missing)).toEqual({ code: "not-found", message: "no module API route answers this method and path" });
    const method = await api.answer(request("GET", "/only"));
    expect(method.status).toBe(405);
    expect(method.headers).toEqual({ "Content-Type": JSON_TYPE, Allow: "POST" });
    expect(errorOf(method)).toEqual({ code: "method-not-allowed", message: "this path answers POST, not this method" });
    const put = await api.answer(request("PUT", "/q"));
    expect(put.headers.Allow).toBe("GET, POST");
    const undecodable = await api.answer(request("GET", "/q%E0"));
    expect(undecodable.status).toBe(400);
    expect(errorOf(undecodable)).toEqual({ code: "invalid-request", message: "the request path is not valid percent-encoded UTF-8" });
    // A trailing slash is another path.
    expect((await api.answer(request("GET", "/q/"))).status).toBe(404);
    expect(API_ERROR_STATUS).toEqual({
      "invalid-request": 400,
      "not-found": 404,
      "method-not-allowed": 405,
      "request-too-large": 413,
      "internal-error": 500,
      "no-committed-height": 503,
      "query-timeout": 504,
    });
  });

  it("prefers a literal segment to a parameter, leftmost first, and decodes parameters", async () => {
    const hit: string[] = [];
    const routes = routesOf((api) => {
      api.http("GET", "/a/:x/c", async (req) => {
        hit.push(`param-first ${req.params.x}`);
        return { status: 200, body: null };
      });
      api.http("GET", "/a/b/:y", async (req) => {
        hit.push(`literal-first ${req.params.y}`);
        return { status: 200, body: null };
      });
      api.http("GET", "/", async () => {
        hit.push("root");
        return { status: 200, body: null };
      });
    });
    const api = new ModuleApi(routes, fakeDb());
    await api.answer(request("GET", "/a/b/c"));
    await api.answer(request("GET", "/a/z%2Fw%20x/c"));
    await api.answer(request("GET", "/%61/b/%63"));
    await api.answer(request("GET", "/"));
    expect(hit).toEqual(["literal-first c", "param-first z/w x", "literal-first c", "root"]);
    // The same with the more specific route registered first.
    const order: string[] = [];
    const reversed = routesOf((api) => {
      api.http("GET", "/p/q/:y", async () => {
        order.push("literal-first");
        return { status: 200, body: null };
      });
      api.http("GET", "/p/:x/r", async () => {
        order.push("param-first");
        return { status: 200, body: null };
      });
    });
    const second = new ModuleApi(reversed, fakeDb());
    await second.answer(request("GET", "/p/q/r"));
    await second.answer(request("GET", "/p/z/r"));
    expect(order).toEqual(["literal-first", "param-first"]);
  });

  it("answers 404 for a request path that does not start with a slash (an asterisk, an absolute form)", async () => {
    const api = new ModuleApi(
      routesOf((r) => {
        r.http("GET", "/", ok);
        r.http("GET", "/a", ok);
      }),
      fakeDb(),
    );
    expect((await api.answer(request("GET", "*"))).status).toBe(404);
    expect((await api.answer(request("GET", ""))).status).toBe(404);
    expect((await api.answer(request("GET", "xa"))).status).toBe(404);
    expect((await api.answer(request("GET", "/a"))).status).toBe(200);
  });

  it("gives a path parameter the name a query parameter also has", async () => {
    const params: unknown[] = [];
    const routes = routesOf((api) =>
      api.http("GET", "/:id", async (req) => {
        params.push(req.params);
        return { status: 200, body: null };
      }),
    );
    await new ModuleApi(routes, fakeDb()).answer(request("GET", "/7", { query: [["id", "8"], ["__proto__", "x"]] }));
    expect(params).toEqual([{ id: "7", ["__proto__"]: "x" }]);
    expect(Object.getPrototypeOf(params[0])).toBeNull();
  });

  it("calls the handler before block S commits too; a no-committed-height it does not catch is answered 503", async () => {
    const called: string[] = [];
    const errors: unknown[] = [];
    const routes = routesOf((api) => {
      api.http("GET", "/plain", async (_req, read) => {
        called.push("plain");
        return { status: 200, body: { height: read.height } };
      });
      api.http("GET", "/view", async (_req, read) => {
        called.push("view");
        const view = await readChainDataView(read);
        return { status: 200, headers: chainDataHeaders(view), body: null };
      });
      api.http("GET", "/caught", async (_req, read) => {
        called.push("caught");
        try {
          await readChainDataView(read);
          return { status: 200, body: { ready: true } };
        } catch (error) {
          if (!(error instanceof UmbraError && error.code === "no-committed-height")) throw error;
          return { status: 202, headers: { "Retry-After": "5" }, body: { ready: false } };
        }
      });
    });
    const api = new ModuleApi(routes, { ...fakeDb(null), onError: (error) => errors.push(error) });
    const plain = await api.answer(request("GET", "/plain"));
    expect([plain.status, plain.headers, plain.body]).toEqual([200, { "Content-Type": JSON_TYPE }, '{"height":null}']);
    const view = await api.answer(request("GET", "/view"));
    expect(view.status).toBe(503);
    expect(view.headers).toEqual({ "Content-Type": JSON_TYPE });
    expect(errorOf(view)).toEqual({
      code: "no-committed-height",
      message: "no height has committed yet: chain data is answered once block S commits",
    });
    const caught = await api.answer(request("GET", "/caught"));
    expect([caught.status, caught.headers, caught.body]).toEqual([
      202,
      { "Retry-After": "5", "Content-Type": JSON_TYPE },
      '{"ready":false}',
    ]);
    expect(called).toEqual(["plain", "view", "caught"]);
    // An answer the API gives for a read before S is no failure of the module's: onError is not told.
    expect(errors).toEqual([]);
  });

  it("answers 504 query-timeout when the read's timeout ended it, whatever the handler did", async () => {
    const timeout = new UmbraError(
      "query-timeout",
      "the read was ended by its timeout: a statement ran for 1000 ms (statement_timeout)",
      { timeoutMs: 1000, setting: "statement_timeout" },
    );
    const errors: unknown[] = [];
    const routes = routesOf((api) =>
      api.http("GET", "/x", async (_req, read) => {
        await read.query("SELECT pg_sleep(60)");
        return { status: 200, body: null };
      }),
    );
    const response = await new ModuleApi(routes, { ...fakeDb(7n, timeout), onError: (e) => errors.push(e) }).answer(
      request("GET", "/x"),
    );
    expect(response.status).toBe(504);
    expect(response.headers).toEqual({ "Content-Type": JSON_TYPE });
    expect(errorOf(response)).toEqual({ code: "query-timeout", message: timeout.message });
    expect(errors).toEqual([]);
  });

  it("answers 500 internal-error for a handler that fails or answers what is no answer, telling only onError why", async () => {
    const secret = new Error("postgres://user:hunter2@db/x refused");
    const answers: unknown[] = [
      undefined,
      null,
      { status: 99, body: null },
      { status: 600, body: null },
      { status: 200.5, body: null },
      { status: "200", body: null },
      { status: 200, headers: { a: 1 }, body: null },
      { status: 200, headers: "x", body: null },
      { status: 200, headers: ["x"], body: null },
      { status: 200, headers: { a: "line\r\nbreak" }, body: null },
      { status: 200, body: { cyclic: undefined as unknown } },
    ];
    (answers.at(-1) as { body: { cyclic: unknown } }).body.cyclic = (answers.at(-1) as { body: unknown }).body;
    const errors: [unknown, unknown][] = [];
    const routes = routesOf((api) => {
      api.http("GET", "/throws", async () => {
        throw secret;
      });
      api.http("GET", "/database", async (_req, read) => {
        await read.query("SELECT broken");
        return { status: 200, body: null };
      });
      answers.forEach((answer, index) => api.http("GET", `/bad${index}`, async () => answer as never));
    });
    const failing = new UmbraError("database-error", "syntax error at or near broken", { sqlstate: "42601" });
    const api = new ModuleApi(routes, { ...fakeDb(7n, failing), onError: (error, where) => errors.push([error, where]) });
    for (const path of ["/throws", "/database", ...answers.map((_, index) => `/bad${index}`)]) {
      const response = await api.answer(request("GET", path));
      expect(response.status, path).toBe(500);
      expect(response.headers, path).toEqual({ "Content-Type": JSON_TYPE });
      expect(errorOf(response), path).toEqual({ code: "internal-error", message: "the module API could not answer the request" });
      expect(response.body as string, path).not.toMatch(/hunter2|broken/);
    }
    expect(errors[0]).toEqual([secret, { module: "m", route: "GET /throws" }]);
    expect(errors[1]).toEqual([failing, { module: "m", route: "GET /database" }]);
    expect((errors[2]?.[0] as Error).message).toBe("the handler of GET /bad0 answered undefined, not { status, headers?, body }");
    expect((errors[3]?.[0] as Error).message).toBe("the handler of GET /bad1 answered null, not { status, headers?, body }");
    expect((errors[4]?.[0] as Error).message).toBe("the handler of GET /bad2 answered the status 99, not an integer from 200 to 599");
    expect((errors[8]?.[0] as Error).message).toBe("the handler of GET /bad6 answered a header a whose value is not a string");
    expect((errors[9]?.[0] as Error).message).toBe("the handler of GET /bad7 answered headers that are not an object");
    expect((errors[10]?.[0] as Error).message).toBe("the handler of GET /bad8 answered headers that are not an object");
    expect((errors[11]?.[0] as Error).message).toBe(
      'the handler of GET /bad9 answered a header "a" that HTTP cannot carry (RFC 9110 §5)',
    );
    expect(errors).toHaveLength(13);
    // Without onError, a failure is still answered 500; and so with an onError that throws.
    const quiet = new ModuleApi(routes, fakeDb());
    expect((await quiet.answer(request("GET", "/throws"))).status).toBe(500);
    const throwing = new ModuleApi(routes, {
      ...fakeDb(),
      onError: () => {
        throw new Error("the logger broke");
      },
    });
    expect((await throwing.answer(request("GET", "/throws"))).status).toBe(500);
  });

  it("leaves every body as the handler wrote it, GraphQL responses too: no extensions, no header added", async () => {
    const bodies: Record<string, unknown> = {
      "/data": { data: { a: [1, 2] } },
      "/errors": { errors: [{ message: "bad" }] },
      "/both": { data: null, errors: [], extensions: { cost: 3, height: "mine" } },
      "/rest": { data: 1, other: 2 },
      "/array": [{ data: 1 }],
      "/bad-extensions": { data: 1, extensions: [1] },
      "/no-data": { extensions: {} },
    };
    const routes = routesOf((api) => {
      for (const [path, body] of Object.entries(bodies)) api.http("POST", path, async () => ({ status: 200, body }));
    });
    const api = new ModuleApi(routes, fakeDb());
    for (const [path, body] of Object.entries(bodies)) {
      const response = await api.answer(request("POST", path));
      expect(response.body, path).toBe(JSON.stringify(body));
      expect(response.headers, path).toEqual({ "Content-Type": JSON_TYPE });
    }
  });

  it("states the view only where the handler calls the envelope's helpers: headers, extensions, answerChainData", async () => {
    const routes = routesOf((api) => {
      api.http("GET", "/headers", async (_req, read) => ({
        status: 200,
        headers: { "X-Mine": "1", ...chainDataHeaders(await readChainDataView(read)) },
        body: { ok: true },
      }));
      api.http("POST", "/graphql", async (_req, read) => ({
        status: 200,
        body: withViewExtensions({ data: { a: 1 }, extensions: { cost: 3 } }, await readChainDataView(read)),
      }));
      api.http("GET", "/answered", async (_req, read) =>
        answerChainData(read, async (view) => ({ status: 201, headers: { "x-umbra-view": "mine" }, body: { at: view.height } })),
      );
    });
    const api = new ModuleApi(routes, fakeDb());
    const headers = await api.answer(request("GET", "/headers"));
    expect(headers.headers).toEqual({ "X-Mine": "1", ...ENVELOPE, "Content-Type": JSON_TYPE });
    const graphql = await api.answer(request("POST", "/graphql"));
    expect(bodyOf(graphql)).toEqual({ data: { a: 1 }, extensions: { cost: 3, view: "finalized", height: "7", hash: HEX } });
    expect(graphql.headers).toEqual({ "Content-Type": JSON_TYPE });
    const answered = await api.answer(request("GET", "/answered"));
    expect([answered.status, answered.headers, answered.body]).toEqual([
      201,
      { ...ENVELOPE, "Content-Type": JSON_TYPE },
      '{"at":"7"}',
    ]);
    // Before block S: answerChainData answers 503 itself, without calling the module's answer.
    const before = await new ModuleApi(routes, fakeDb(null)).answer(request("GET", "/answered"));
    expect([before.status, errorOf(before).code]).toEqual([503, "no-committed-height"]);
  });

  it("writes bodies as JSON — bigints as decimal text, bytes as 0x hex — unless the handler typed its text or bytes", async () => {
    const bodies: Record<string, { headers?: Record<string, string>; body: unknown }> = {
      "/json": { body: { h: 12345678901234567890n, b: Uint8Array.of(0, 255), n: [1n, Buffer.from([1])], s: "x" } },
      "/text": { headers: { "content-type": "text/plain" }, body: "plain" },
      "/bytes": { headers: { "Content-Type": "application/octet-stream" }, body: Uint8Array.of(1, 2) },
      "/string": { body: "a string" },
      "/typed-json": { headers: { "Content-Type": "application/graphql-response+json" }, body: { data: 1 } },
      "/nothing": { body: undefined },
    };
    const routes = routesOf((api) => {
      for (const [path, answer] of Object.entries(bodies)) api.http("GET", path, async () => ({ status: 200, ...answer }));
    });
    const api = new ModuleApi(routes, fakeDb());
    const json = await api.answer(request("GET", "/json"));
    expect(json.body).toBe('{"h":"12345678901234567890","b":"0x00ff","n":["1","0x01"],"s":"x"}');
    expect(json.headers["Content-Type"]).toBe(JSON_TYPE);
    const text = await api.answer(request("GET", "/text"));
    expect([text.body, text.headers["content-type"], text.headers["Content-Type"]]).toEqual(["plain", "text/plain", undefined]);
    const bytes = await api.answer(request("GET", "/bytes"));
    expect(bytes.body).toEqual(Uint8Array.of(1, 2));
    expect(bytes.headers["Content-Type"]).toBe("application/octet-stream");
    expect((await api.answer(request("GET", "/string"))).body).toBe('"a string"');
    const typed = await api.answer(request("GET", "/typed-json"));
    expect([typed.body, typed.headers["Content-Type"]]).toEqual(['{"data":1}', "application/graphql-response+json"]);
    const nothing = await api.answer(request("GET", "/nothing"));
    expect([nothing.body, nothing.headers["Content-Type"]]).toEqual(["", undefined]);
  });

  it("encodes JSON values as the API writes them", () => {
    expect(encodeJson({ a: 1n, b: [Uint8Array.of(16)], c: undefined, d: null })).toBe('{"a":"1","b":["0x10"],"d":null}');
    expect(encodeJson(-5n)).toBe('"-5"');
    expect(encodeJson(undefined)).toBeUndefined();
    expect(() => encodeJson({ f: () => 1, x: Symbol("s") })).not.toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => encodeJson(cyclic)).toThrow(TypeError);
  });
});

// ── on-start-api through the runner's dispatch, without a database ─────────────────────────────────────────────

const UNUSED_WRITE: SchemaWriteHandle = Object.freeze({
  height: null,
  query: () => Promise.reject(new Error("not used")),
  execute: () => Promise.reject(new Error("not used")),
});

/** The test backbone with a `core-chain` that publishes the items `core-block-fetch` requires. */
const BACKBONE_PUBLISHING: readonly ModuleDeclaration[] = BACKBONE.map((part) =>
  part.id === "core-chain"
    ? {
        ...CORE_CHAIN,
        points: {
          async "on-start-db"(p) {
            for (const item of CORE_BLOCK_FETCH.requires) p.publish(item, item);
          },
        },
      }
    : part,
);

/** Sealed contexts over the graph of `user` (each from 1, or as `entries` say), on a database whose cursor is `cursor`. */
async function sealed(
  user: readonly ModuleDeclaration[],
  entries = user.map((d) => entry(d.id, 1)),
  cursor: bigint | null = null,
) {
  const graph = resolveGraph(graphInput(user, entries, { backbone: BACKBONE_PUBLISHING, cursor }));
  const contexts = new ProcessContexts({ graph });
  for (const part of graph.modules) await contexts.startDbPart(part).onStartDb?.(UNUSED_WRITE);
  contexts.seal();
  return { graph, contexts };
}

describe("registerModuleApis: on-start-api once, at startup", () => {
  it("runs on-start-api for this process's parts in startup order, each with its context and its own registry", async () => {
    const calls: [string, unknown, unknown][] = [];
    const registering = (id: string, rest: Partial<ModuleDeclaration> = {}) =>
      declaration(id, {
        provides: [],
        migrations: [],
        ...rest,
        points: {
          async "on-start-api"(this: unknown, p, api) {
            calls.push([id, p, this]);
            api.http("GET", `/${id}`, ok);
          },
        },
      });
    const b = registering("b-mod");
    const a = registering("a-mod", { requires: ["b-mod-thing"] });
    const bProvides = { ...b, provides: [{ name: "b-mod-thing", lifetimes: ["block" as const] }] };
    const ended = registering("ended");
    const { graph, contexts } = await sealed(
      [a, bProvides, ended],
      [entry("a-mod", 1), entry("b-mod", 1), entry("ended", 1, 4)],
      9n,
    );
    const routes = await registerModuleApis({ graph, contexts });
    // Kahn order: b-mod provides what a-mod requires; ended's revisions all ended below the cursor's range.
    expect(calls.map(([id]) => id)).toEqual(["b-mod", "a-mod"]);
    expect(calls[0]?.[1]).toBe(contexts.of("b-mod"));
    expect(calls[0]?.[2]).toBe(bProvides.points);
    expect(routes.http.map(({ module, path }) => [module, path])).toEqual([
      ["b-mod", "/b-mod"],
      ["a-mod", "/a-mod"],
    ]);
  });

  it("skips a module whose revisions end at the cursor, and runs one that stops above it", async () => {
    const calls: string[] = [];
    const registering = (id: string) =>
      declaration(id, {
        provides: [],
        migrations: [],
        points: {
          async "on-start-api"(_p, api) {
            calls.push(id);
            api.http("GET", `/${id}`, ok);
          },
        },
      });
    const user = [registering("at-cursor"), registering("runs"), registering("stops-later")];
    const entries = [entry("at-cursor", 1, 9), entry("runs", 1), entry("stops-later", 1, 10)];
    const { graph, contexts } = await sealed(user, entries, 9n);
    const routes = await registerModuleApis({ graph, contexts, cursor: 9n });
    expect(calls).toEqual(["runs", "stops-later"]);
    expect(routes.http.map(({ module }) => module)).toEqual(["runs", "stops-later"]);

    // On a new database every range runs, the one ending at that stop included.
    calls.length = 0;
    const fresh = await sealed(user, entries, null);
    await registerModuleApis({ ...fresh, cursor: null });
    expect(calls).toEqual(["at-cursor", "runs", "stops-later"]);
  });

  it("closes each registry when its callback ends, and refuses duplicates once every on-start-api has run", async () => {
    let kept: ApiRegistry | undefined;
    const ran: string[] = [];
    const first = declaration("first", {
      provides: [],
      migrations: [],
      points: {
        async "on-start-api"(_p, api) {
          kept = api;
          ran.push("first");
          api.http("GET", "/s", ok);
        },
      },
    });
    const second = declaration("second", {
      provides: [],
      migrations: [],
      points: {
        async "on-start-api"(_p, api) {
          ran.push("second");
          expect(() => (kept as ApiRegistry).http("GET", "/late", ok)).toThrow(/after its on-start-api callback ended/);
          api.http("GET", "/s", ok);
        },
      },
    });
    const { graph, contexts } = await sealed([first, second, declaration("third", { provides: [], migrations: [] })]);
    const error = await registerModuleApis({ graph, contexts }).catch((e: unknown) => e);
    expect(ran).toEqual(["first", "second"]);
    expect((error as UmbraError).code).toBe("duplicate-api-route");
    expect((error as UmbraError).details).toEqual({ kind: "http", route: "GET /s", modules: ["first", "second"] });
  });

  it("fails with the callback's failure, naming on-start-api and the module, and runs nothing after it", async () => {
    const ran: string[] = [];
    const breaks = declaration("breaks", {
      provides: [],
      migrations: [],
      points: {
        async "on-start-api"(_p, api) {
          ran.push("breaks");
          api.http("GET", "no-slash", ok);
        },
      },
    });
    const after = declaration("zz", {
      provides: [],
      migrations: [],
      points: {
        async "on-start-api"() {
          ran.push("zz");
        },
      },
    });
    const { graph, contexts } = await sealed([breaks, after]);
    const failure = (await registerModuleApis({ graph, contexts }).catch((e: unknown) => e)) as CallbackFailure;
    expect(failure).toBeInstanceOf(CallbackFailure);
    expect([failure.point, failure.module]).toEqual(["on-start-api", "breaks"]);
    expect(failure.cause).toBeInstanceOf(TypeError);
    expect(ran).toEqual(["breaks"]);
  });

  it("fails on a refused publish of another module made while on-start-api ran, and requires sealed contexts", async () => {
    let kept: ProcessContext | undefined;
    const keeper = declaration("keeper", {
      provides: [{ name: "thing", lifetimes: ["process"] }],
      migrations: [],
      points: {
        async "on-start-db"(p) {
          kept = p;
          p.publish("thing", 1);
        },
      },
    });
    const late = declaration("late", {
      provides: [],
      migrations: [],
      points: {
        async "on-start-api"() {
          try {
            (kept as ProcessContext).publish("thing", 2);
          } catch {
            // Caught: the startup still fails.
          }
        },
      },
    });
    const { graph, contexts } = await sealed([keeper, late]);
    const error = await registerModuleApis({ graph, contexts }).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/^keeper published the process item thing after startup/);
    const open = new ProcessContexts({ graph });
    await expect(registerModuleApis({ graph, contexts: open })).rejects.toThrow(
      "registerModuleApis: on-start-api runs once the process contexts are sealed, after every on-start-db",
    );
  });
});
