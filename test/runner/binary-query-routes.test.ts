import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineArea } from "../../src/modules/area.js";
import type { ReadHandle } from "../../src/db/api.js";
import type { ApiRegistry } from "../../src/modules/declaration.js";
import {
  type BinaryFile,
  type BinaryQueryRoute,
  binaryData,
  defineBinaryQueryRoute,
  defineBinaryRoute,
  defineRoute,
  RouteError,
} from "../../src/modules/route.js";
import { type ApiRequest, type ApiResponse, ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { ANSWER_BYTES_CEILING, REQUEST_BYTES_CEILING } from "../../src/runner/route-binary.js";
import { JSON_HEADERS } from "../../src/runner/route-http.js";

/**
 * Binary query routes (`defineBinaryQueryRoute`, `api.binaryQueryRoute`; `src/runner/route-binary.ts`) served by the
 * module API without a listener, over a stand-in database: a `POST` whose body reaches the handler as bytes and whose
 * answer is a `BinaryFile` sent whole. The limits on a body as it arrives over HTTP: `./binary-query-bodies.test.ts`.
 *
 * Also `RouteError`'s HTTP hint, which lets any route answer a refusal with a chosen status, headers and JSON body.
 */

/** Module `m`'s area, named as the module, so its paths and ids are as before areas. */
const AREA = defineArea({ name: "m" });

const HASH = new Uint8Array(32).fill(0xab);

function apiOf(register: (api: ApiRegistry) => void, height: bigint | null = 7n) {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  register(registration.registry);
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height, query: async () => [{ hash: HASH }] });
  const errors: unknown[] = [];
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 1_000, onError: (error) => void errors.push(error) });
  return { routes, api, errors };
}

/** What `register` throws. */
function refusal(register: (api: ApiRegistry) => void): string {
  try {
    apiOf(register);
  } catch (thrown) {
    expect(thrown).toBeInstanceOf(TypeError);
    return (thrown as Error).message;
  }
  throw new Error("expected the registration to be refused");
}

const sha256 = (bytes: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(bytes).digest());
const post = (path: string, body?: Uint8Array | string, rest: Partial<ApiRequest> = {}): ApiRequest => ({
  method: "POST",
  path,
  ...(body === undefined ? {} : { body }),
  ...rest,
});
const bytesOf = (response: ApiResponse) => [...(response.body as Uint8Array)];
const json = (response: ApiResponse): any => JSON.parse(response.body as string);
const errorOf = (response: ApiResponse) => [response.status, json(response).error.code];

/** A query route `POST /m/echo` answering its body, recording what each call was given. */
function echo(options: Partial<BinaryQueryRoute> = {}) {
  const seen: { input: unknown; body: Uint8Array }[] = [];
  const route = defineBinaryQueryRoute({
    area: AREA,
    name: "echo",
    http: { method: "POST", path: "/echo" },
    input: z.object({}),
    maxAnswerBytes: 4_096,
    handle: async (input, body) => {
      seen.push({ input, body });
      return binaryData(body, "application/octet-stream");
    },
    ...options,
  } as BinaryQueryRoute);
  return { seen, ...apiOf((registry) => registry.binaryQueryRoute(route)) };
}

describe("api.binaryQueryRoute: registration", () => {
  it("serves a query route at its hint's path under /<area>, with parameters, and keeps it in the catalog", async () => {
    const paths = defineBinaryQueryRoute({
      area: AREA,
      name: "paths",
      description: "A padded call to the paths table.",
      input: z.object({ height: z.int().min(0) }),
      http: { method: "POST", path: "/:height/query/paths" },
      maxRequestBytes: 4_300_000,
      handle: async ({ height }, body) => binaryData(Uint8Array.of(Number(height), body.byteLength % 256), "application/octet-stream"),
    });
    const { routes, api } = apiOf((registry) => {
      registry.binaryQueryRoute(paths);
      registry.binaryQueryRoute(defineBinaryQueryRoute({ area: AREA, name: "plain", http: { method: "POST", path: "/plain" }, input: z.object({}), handle: async () => binaryData(new Uint8Array(0), "a/b") }));
    });
    expect(routes.http.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/m/:height/query/paths"],
      ["POST", "/m/plain"],
    ]);
    expect(routes.routes[0]).toEqual({
      module: "m",
      area: { name: "m" },
      name: "paths",
      id: "m.paths",
      description: "A padded call to the paths table.",
      kind: "binary-query",
      http: { method: "POST", path: "/m/:height/query/paths" },
      input: expect.objectContaining({ type: "object", properties: { height: expect.objectContaining({ type: "integer", minimum: 0 }) } }),
      body: { type: "string", contentEncoding: "binary" },
      maxRequestBytes: 4_300_000,
      output: { type: "string", contentEncoding: "binary" },
      route: paths,
    });
    expect(routes.routes[1]).toMatchObject({ kind: "binary-query", http: { method: "POST", path: "/m/plain" } });
    expect(routes.routes[1]).not.toHaveProperty("maxRequestBytes");
    const answered = await api.answer(post("/m/9/query/paths", Uint8Array.of(1, 2, 3)));
    expect([answered.status, bytesOf(answered)]).toEqual([200, [9, 3]]);
  });

  it("refuses a GET, a limit that is no positive safe integer, a handle that is no function and an input a path cannot carry", () => {
    const ok = { area: AREA, name: "echo", http: { method: "POST", path: "/echo" }, input: z.object({}), handle: async () => binaryData(new Uint8Array(0), "a/b") } as const;
    const refused = (route: unknown) => refusal((registry) => registry.binaryQueryRoute(route as BinaryQueryRoute));
    expect(refused({ ...ok, http: undefined })).toMatch(/^m registered the route echo, whose http is not \{ method, path \}/);
    expect(refused({ ...ok, area: undefined })).toMatch(/^m registered the route echo, whose area is not an area/);
    expect(refused({ ...ok, http: { method: "GET", path: "/echo" } })).toMatch(/^m registered the route echo, whose http method is GET: a binary query route is a POST/);
    for (const maxRequestBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1024"]) {
      expect(refused({ ...ok, maxRequestBytes })).toMatch(/^m registered the route echo, whose maxRequestBytes is not a positive safe integer$/);
    }
    for (const maxAnswerBytes of [0, 1.5]) {
      expect(refused({ ...ok, maxAnswerBytes })).toMatch(/^m registered the route echo, whose maxAnswerBytes is not a positive safe integer$/);
    }
    expect(refused({ ...ok, handle: "no" })).toMatch(/whose handle is not a function/);
    expect(refused({ ...ok, input: z.array(z.string()) })).toMatch(/whose input is not an object/);
    expect(refused({ ...ok, input: z.object({ list: z.array(z.string()) }) })).toMatch(/whose input list a binary query route's parameters cannot carry/);
    expect(refused({ ...ok, http: { method: "POST", path: "/:height/q" } })).toMatch(/whose path names the parameter height, which its input schema lacks/);
    // The route's name and the registry's duplicate check are a route's.
    expect(refused({ ...ok, name: "Echo" })).toMatch(/whose name is not lowerCamelCase/);
    expect(refusal((registry) => (registry.binaryQueryRoute(ok), registry.binaryQueryRoute(ok)))).toMatch(/registered the route m.echo twice/);
  });

  it("refuses maxRequestBytes on a JSON route and on a file route, naming the route and the property", () => {
    const json = { area: AREA, name: "json", http: { method: "POST", path: "/json" }, input: z.object({}), output: z.object({}), handle: async () => ({}) } as const;
    const file = { area: AREA, name: "file", http: { method: "GET", path: "/file" }, input: z.object({}), handle: async () => binaryData(new Uint8Array(0), "a/b") } as const;
    // Declared through a variable or from JavaScript, where TypeScript does not see it; any value but undefined.
    for (const maxRequestBytes of [5_000_000, 0, "1", null]) {
      expect(refusal((registry) => registry.route({ ...json, maxRequestBytes } as never))).toBe(
        "m registered the route json, whose maxRequestBytes a JSON route does not take: only a binary query route has a body limit of its own",
      );
      expect(refusal((registry) => registry.binaryRoute({ ...file, maxRequestBytes } as never))).toBe(
        "m registered the route file, whose maxRequestBytes a binary route does not take: a binary route is a GET, which has no body",
      );
    }
    expect(() =>
      apiOf((registry) => {
        registry.route({ ...json, maxRequestBytes: undefined } as never);
        registry.binaryRoute({ ...file, maxRequestBytes: undefined } as never);
      }),
    ).not.toThrow();
    // A file route's maxAnswerBytes is its own; a JSON route's is not read, as before.
    expect(() =>
      apiOf((registry) => {
        registry.route({ ...json, maxAnswerBytes: 10 } as never);
        registry.binaryRoute({ ...file, maxAnswerBytes: 10 });
      }),
    ).not.toThrow();
  });

  it("refuses a maxRequestBytes above 16 MiB and a maxAnswerBytes above 64 MiB, naming the route, and takes each at its ceiling", async () => {
    expect([REQUEST_BYTES_CEILING, ANSWER_BYTES_CEILING]).toEqual([16_777_216, 67_108_864]);
    const ok = { area: AREA, name: "echo", http: { method: "POST", path: "/echo" }, input: z.object({}), handle: async () => binaryData(new Uint8Array(0), "a/b") } as const;
    const refused = (route: unknown) => refusal((registry) => registry.binaryQueryRoute(route as BinaryQueryRoute));
    for (const maxRequestBytes of [REQUEST_BYTES_CEILING + 1, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
      expect(refused({ ...ok, maxRequestBytes })).toBe("m registered the route echo, whose maxRequestBytes is above 16777216, the most a binary query route may declare");
    }
    for (const maxAnswerBytes of [ANSWER_BYTES_CEILING + 1, Number.MAX_SAFE_INTEGER]) {
      expect(refused({ ...ok, maxAnswerBytes })).toBe("m registered the route echo, whose maxAnswerBytes is above 67108864, the most a binary query route may declare");
    }
    // A private sync table's padded call (8,221,968 bytes) and its answer (51,906,960 bytes) are below them.
    expect(() => apiOf((registry) => registry.binaryQueryRoute(defineBinaryQueryRoute({ ...ok, maxRequestBytes: 8_221_968, maxAnswerBytes: 51_906_960 })))).not.toThrow();
    // At the ceilings: a body and an answer of exactly their size pass, one byte more is refused.
    const seen: number[] = [];
    const answers = [ANSWER_BYTES_CEILING, ANSWER_BYTES_CEILING + 1];
    const { routes, api } = apiOf((registry) =>
      registry.binaryQueryRoute(
        defineBinaryQueryRoute({
          area: AREA,
          name: "top",
          http: { method: "POST", path: "/top" },
          input: z.object({}),
          maxRequestBytes: REQUEST_BYTES_CEILING,
          maxAnswerBytes: ANSWER_BYTES_CEILING,
          handle: async (_input, body) => {
            seen.push(body.byteLength);
            const size = answers.shift() as number;
            return { contentType: "a/b", size, read: async (start: number, end: number) => new Uint8Array(end - start) };
          },
        }),
      ),
    );
    expect(routes.routes[0]).toMatchObject({ maxRequestBytes: REQUEST_BYTES_CEILING });
    const top = await api.answer(post("/m/top", new Uint8Array(REQUEST_BYTES_CEILING)));
    expect([top.status, top.headers["content-length"]]).toEqual([200, String(ANSWER_BYTES_CEILING)]);
    expect(errorOf(await api.answer(post("/m/top", new Uint8Array(REQUEST_BYTES_CEILING))))).toEqual([429, "answer-too-large"]);
    expect(errorOf(await api.answer(post("/m/top", new Uint8Array(REQUEST_BYTES_CEILING + 1))))).toEqual([413, "request-too-large"]);
    expect(seen).toEqual([REQUEST_BYTES_CEILING, REQUEST_BYTES_CEILING]);
  });
});

describe("api.binaryQueryRoute: bodies", () => {
  it("gives the handler the body's bytes untouched: every byte value, bytes that are no UTF-8, none as an empty Uint8Array", async () => {
    const { api, seen } = echo();
    const every = Uint8Array.from({ length: 256 }, (_, index) => index);
    const notUtf8 = Uint8Array.of(0xc3, 0x28, 0xff, 0xfe, 0x00, 0xed, 0xa0, 0x80);
    for (const body of [every, notUtf8]) {
      const response = await api.answer(post("/m/echo", body));
      expect([response.status, bytesOf(response)]).toEqual([200, [...body]]);
    }
    const none = await api.answer(post("/m/echo"));
    const empty = await api.answer(post("/m/echo", new Uint8Array(0)));
    expect([none.status, bytesOf(none), empty.status, bytesOf(empty)]).toEqual([200, [], 200, []]);
    expect(seen.map(({ body }) => [body instanceof Uint8Array, body.byteLength])).toEqual([
      [true, 256],
      [true, 8],
      [true, 0],
      [true, 0],
    ]);
  });

  it("refuses a body over the route's maxRequestBytes with 413 request-too-large, never calling the handler", async () => {
    const { api, seen } = echo({ maxRequestBytes: 16 });
    expect((await api.answer(post("/m/echo", new Uint8Array(16)))).status).toBe(200);
    const over = await api.answer(post("/m/echo", new Uint8Array(17)));
    expect([over.status, json(over)]).toEqual([413, { error: { code: "request-too-large", message: "the request body is larger than 16 bytes" } }]);
    expect(seen).toHaveLength(1);
  });

  it("reads the path's and the query's parameters with the input schema, 400 for one it refuses or does not declare", async () => {
    const seen: unknown[] = [];
    const { api } = apiOf((registry) =>
      registry.binaryQueryRoute(
        defineBinaryQueryRoute({
          area: AREA,
          name: "query",
          input: z.strictObject({ height: z.int().min(0), table: z.string().optional() }),
          http: { method: "POST", path: "/:height/query" },
          handle: async (input) => (seen.push(input), binaryData(new Uint8Array(1), "a/b")),
        }),
      ),
    );
    expect((await api.answer(post("/m/12/query", new Uint8Array(1), { query: [["table", "t1"]] }))).status).toBe(200);
    expect(errorOf(await api.answer(post("/m/-1/query", new Uint8Array(1))))).toEqual([400, "invalid-request"]);
    expect(errorOf(await api.answer(post("/m/x/query", new Uint8Array(1))))).toEqual([400, "invalid-request"]);
    expect(errorOf(await api.answer(post("/m/1/query", new Uint8Array(1), { query: [["other", "1"]] })))).toEqual([400, "invalid-request"]);
    expect(seen).toEqual([{ height: 12, table: "t1" }]);
  });
});

describe("api.binaryQueryRoute: answers", () => {
  it("answers the file whole with its type, its length, its ETag and the chain-data headers; a Range or If-Match is not read", async () => {
    const reads: [number, number][] = [];
    const file = binaryData(Uint8Array.from({ length: 100 }, (_, index) => index), "application/x-answer", "a1");
    const { api } = apiOf((registry) =>
      registry.binaryQueryRoute(
        defineBinaryQueryRoute({
          area: AREA,
          name: "query",
          http: { method: "POST", path: "/query" },
          input: z.object({}),
          handle: async () => ({ ...file, read: async (start: number, end: number) => (reads.push([start, end]), file.read(start, end)) }),
        }),
      ),
    );
    const response = await api.answer(post("/m/query", new Uint8Array(4), { headers: { range: "bytes=0-9", ifMatch: '"other"' } }));
    expect(response.status).toBe(200);
    expect(bytesOf(response)).toHaveLength(100);
    const { "content-type": _json, ...rest } = JSON_HEADERS;
    expect(response.headers).toEqual({
      ...rest,
      "content-type": "application/x-answer",
      "content-length": "100",
      etag: '"a1"',
      "X-Umbra-View": "finalized",
      "X-Umbra-Height": "7",
      "X-Umbra-Hash": `0x${"ab".repeat(32)}`,
    });
    expect(response.headers).not.toHaveProperty("content-range");
    expect(response.headers).not.toHaveProperty("accept-ranges");
    expect(reads).toEqual([[0, 100]]);
  });

  it("refuses an answer over maxAnswerBytes as a GET's is refused (429 answer-too-large), without reading it", async () => {
    const reads: [number, number][] = [];
    const big = binaryData(new Uint8Array(11), "a/b");
    const { api } = apiOf((registry) =>
      registry.binaryQueryRoute(
        defineBinaryQueryRoute({
          area: AREA,
          name: "query",
          http: { method: "POST", path: "/query" },
          input: z.object({}),
          maxAnswerBytes: 10,
          handle: async () => ({ ...big, read: async (start: number, end: number) => (reads.push([start, end]), big.read(start, end)) }),
        }),
      ),
    );
    expect(errorOf(await api.answer(post("/m/query", new Uint8Array(1))))).toEqual([429, "answer-too-large"]);
    expect(reads).toEqual([]);
  });

  it("answers a GET on a query route and a POST on a file route 405 with Allow, as any wrong method", async () => {
    const { api, seen } = echo();
    const file = defineBinaryRoute({ area: AREA, name: "file", http: { method: "GET", path: "/file" }, input: z.object({}), handle: async () => binaryData(new Uint8Array(1), "a/b") });
    const both = apiOf((registry) => {
      registry.binaryQueryRoute(defineBinaryQueryRoute({ area: AREA, name: "echo", http: { method: "POST", path: "/echo" }, input: z.object({}), handle: async () => binaryData(new Uint8Array(0), "a/b") }));
      registry.binaryRoute(file);
    }).api;
    const get = await api.answer({ method: "GET", path: "/m/echo" });
    expect([...errorOf(get), get.headers.Allow]).toEqual([405, "method-not-allowed", "POST"]);
    const postOnFile = await both.answer(post("/m/file", new Uint8Array(1)));
    expect([...errorOf(postOnFile), postOnFile.headers.Allow]).toEqual([405, "method-not-allowed", "GET"]);
    expect(seen).toEqual([]);
  });

  it("answers a RouteError in the envelope, 503 before block S, and 500 for an answer that is no BinaryFile", async () => {
    const refusing = defineBinaryQueryRoute({
      area: AREA,
      name: "echo",
      http: { method: "POST", path: "/echo" },
      input: z.object({}),
      handle: async () => {
        throw new RouteError("not-found", "no-table", "no such table");
      },
    });
    expect(errorOf(await apiOf((registry) => registry.binaryQueryRoute(refusing)).api.answer(post("/m/echo", new Uint8Array(1))))).toEqual([404, "no-table"]);
    expect(errorOf(await apiOf((registry) => registry.binaryQueryRoute(refusing), null).api.answer(post("/m/echo", new Uint8Array(1))))).toEqual([
      503,
      "no-committed-height",
    ]);
    for (const answer of [null, { contentType: "a/b", size: -1, read: async () => new Uint8Array(0) }, { ...binaryData(new Uint8Array(2), "a/b"), read: async () => new Uint8Array(1) }]) {
      const { api, errors } = echo({ handle: async () => answer as BinaryFile });
      expect(errorOf(await api.answer(post("/m/echo", new Uint8Array(1))))).toEqual([500, "internal-error"]);
      expect(errors).toHaveLength(1);
    }
  });
});

describe("api.binaryQueryRoute: refusals with RouteError's HTTP hint", () => {
  it("answers 410, 409 with Retry-After and 503 with a body of the module's own, as a JSON route does", async () => {
    const latest = { latest: 1020, manifest: "/m/1020/manifest" };
    const gone = { code: "height-gone", message: "the height is older than the window", ...latest };
    const ahead = { code: "height-ahead", message: "the height is not served yet", ...latest };
    const notReady = { code: "not-ready", message: "no height is published yet", latest: null, manifest: "/m/manifest" };
    const cases: [RouteError, number, Record<string, string>, unknown][] = [
      [new RouteError("out-of-range", gone.code, gone.message, { http: { status: 410, body: gone } }), 410, {}, gone],
      [new RouteError("unavailable", ahead.code, ahead.message, { http: { status: 409, headers: { "Retry-After": "2" }, body: ahead } }), 409, { "retry-after": "2" }, ahead],
      [new RouteError("unavailable", notReady.code, notReady.message, { http: { status: 503, headers: { "Retry-After": "5" }, body: notReady } }), 503, { "retry-after": "5" }, notReady],
    ];
    for (const [refused, status, headers, body] of cases) {
      const { api, errors, seen } = echo({
        handle: async () => {
          throw refused;
        },
      });
      const response = await api.answer(post("/m/echo", new Uint8Array(1)));
      expect([response.status, json(response)]).toEqual([status, body]);
      expect(response.headers).toEqual({ ...JSON_HEADERS, ...headers, "X-Umbra-View": "finalized", "X-Umbra-Height": "7", "X-Umbra-Hash": `0x${"ab".repeat(32)}` });
      expect([errors, seen]).toEqual([[], []]);
    }
  });
});

describe("api.binaryQueryRoute: a body given as text in-process", () => {
  it("takes it as its UTF-8 bytes, and a JSON route takes a body given as bytes as UTF-8 text (400 when it is none)", async () => {
    const { api, seen } = echo();
    expect(bytesOf(await api.answer(post("/m/echo", "é")))).toEqual([0xc3, 0xa9]);
    expect(seen[0]?.body).toEqual(Uint8Array.of(0xc3, 0xa9));
    const json = apiOf((registry) =>
      registry.route(defineRoute({ area: AREA, name: "json", http: { method: "POST", path: "/json" }, input: z.object({ a: z.string() }), output: z.object({ a: z.string() }), handle: async (input) => input })),
    ).api;
    const fine = await json.answer({ method: "POST", path: "/m/json", body: new TextEncoder().encode('{"a":"é"}') });
    expect([fine.status, fine.body]).toEqual([200, '{"a":"\\u00e9"}']);
    const bad = await json.answer({ method: "POST", path: "/m/json", body: Uint8Array.of(0x7b, 0xff, 0x7d) });
    expect([bad.status, JSON.parse(bad.body as string)]).toEqual([400, { error: { code: "invalid-request", message: "the request body is not UTF-8" } }]);
    // The digest of what a handler was given is the digest of what was sent.
    expect(sha256(seen[0]?.body ?? new Uint8Array(0))).toEqual(sha256(Uint8Array.of(0xc3, 0xa9)));
  });
});
