import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, Socket } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";
import { UMBRADB_VERSION } from "../../src/config/build.js";
import type { ReadHandle } from "../../src/db/api.js";
import type { ApiRegistry } from "../../src/modules/declaration.js";
import { defineArea } from "../../src/modules/area.js";
import { binaryData, defineBinaryQueryRoute, defineBinaryRoute, RouteError } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-server.js";
import { coreHeadersResponse } from "../../src/runner/api-socket.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { libraryData } from "../library/library-fixtures.js";
import { startProcess } from "./process-build.js";

/**
 * Cross-origin answers on the module API's listener, and the listener without them.
 *
 * - **Without the setting** the listener answers exactly as before the setting existed: a preflight gets 405 with
 *   `Allow`, and no answer carries an `Access-Control-*` header or a `Vary`. A request's `Origin` changes no byte of its
 *   answer but the date.
 * - **With the setting** (`apiCorsOrigins`: a list of origins, or `"*"`), a request from an allowed origin:
 *   - a preflight (`OPTIONS` with `Origin` and `Access-Control-Request-Method`) on a served path gets 204 with the
 *     methods the path answers, the request headers the routes read (`Content-Type`, `If-Match`, `If-None-Match`,
 *     `If-Range`, `Range`) and `Access-Control-Max-Age: 7200`; on a path nothing serves, what a GET there gets;
 *   - every answer, errors and refusals included, carries `Access-Control-Allow-Origin` (the origin, or `*` for `"*"`)
 *     and `Access-Control-Expose-Headers` naming the answer headers a page reads, a handler's own of either name
 *     replaced;
 *   - an `OPTIONS` without the preflight headers is answered as before.
 * - **With the setting**, a request from an origin that is not allowed, or with no `Origin`, is answered as before. Every
 *   answer carries `Vary: Origin`, merged into a handler's own `Vary`, so a cache keeps the two kinds of answer apart.
 * - Never `Access-Control-Allow-Credentials`. The WebSocket's upgrade is unchanged: a foreign `Origin` is accepted.
 * - The listener's answers' class sets the same headers on an answer whose headers are written as a flat list of names
 *   and values, in that form (no answer of the module API is written so; Node.js's `writeHead` takes it).
 * - A process takes the setting from its `core` entry.
 *
 * Over the real listener (`listenModuleApi`) and a stand-in database, each exchange on a connection of its own.
 */

const HASH = new Uint8Array(32).fill(0xab);
const BYTES = Uint8Array.from({ length: 100 }, (_, index) => index);
const CONFIG_HASH = `0x${"5e".repeat(32)}`;
const WALLET = "http://wallet.example";
/** Module `m`'s routes' area, named as the module. */
const AREA = defineArea({ name: "m" });

/** A database that answers every read at height 7. */
const STAND_IN_DB = {
  read: <T>(body: (read: ReadHandle) => Promise<T>): Promise<T> =>
    body(Object.freeze({ height: 7n, query: async () => [{ hash: HASH }] }) as unknown as ReadHandle),
};

/**
 * Module `m`'s routes: the binary route `GET /m/blob` (the file `BYTES`, its ETag `v1`), `POST /q` (its JSON body back),
 * `GET /varied` (a handler's own `Vary`), `GET /own-cors` (a handler's own `Access-Control-*` headers) and `GET /fails`
 * (a handler that throws: 500).
 */
function register(api: ApiRegistry): void {
  api.binaryRoute(
    defineBinaryRoute({ area: AREA, name: "blob", input: z.object({}), http: { method: "GET", path: "/blob" }, handle: async () => binaryData(BYTES, "application/octet-stream", "v1") }),
  );
  api.http("POST", "/q", async (req) => ({ status: 200, body: { got: req.body } }));
  api.http("GET", "/varied", async () => ({ status: 200, headers: { "Content-Type": "text/plain", Vary: "Accept-Encoding" }, body: "v" }));
  api.http("GET", "/own-cors", async () => ({ status: 200, headers: { "access-control-allow-origin": "https://other.example", "Access-Control-Expose-Headers": "X-Own", "X-Own": "1" }, body: null }));
  api.http("GET", "/fails", async () => {
    throw new Error("the handler failed");
  });
}

/** Module `m`'s module API over the stand-in database. */
function moduleApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  register(registration.registry);
  registration.close();
  routes.check();
  return new ModuleApi(routes, { db: STAND_IN_DB, timeoutMs: 1_000, onError: () => undefined });
}

/**
 * Module `m`'s binary query route `POST /m/query`: the bytes of its body back, reversed, with the ETag `q1`; an empty
 * body is refused 503 with `Retry-After: 2`, through the refusal's HTTP hint.
 */
function queryApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  registration.registry.binaryQueryRoute(
    defineBinaryQueryRoute({
      area: AREA,
      name: "query",
      input: z.object({}),
      http: { method: "POST", path: "/query" },
      handle: async (_input, body) => {
        if (body.byteLength === 0) {
          throw new RouteError("unavailable", "not-ready", "nothing to answer yet", { http: { status: 503, headers: { "retry-after": "2" } } });
        }
        return binaryData(body.slice().reverse(), "application/octet-stream", "q1");
      },
    }),
  );
  registration.close();
  routes.check();
  return new ModuleApi(routes, { db: STAND_IN_DB, timeoutMs: 1_000, onError: () => undefined });
}

/** What the listener on `port` writes back to `text` until it closes the connection, its `Date` line's value hidden. */
async function rawExchange(port: number, text: string | Uint8Array): Promise<string> {
  const answer = await new Promise<string>((resolve) => {
    const socket = new Socket();
    let received = "";
    socket.on("data", (chunk) => (received += String(chunk)));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(received));
    socket.connect(port, "127.0.0.1", () => socket.write(text));
  });
  return answer.replace(/^Date: [^\r]*\r\n/m, "Date: (date)\r\n");
}

/** A request's text: its line, `Host`, the given header lines, `Connection: close`, then the body. */
function requestText(line: string, headers: readonly string[] = [], body = ""): string {
  const length = body === "" ? [] : [`Content-Length: ${Buffer.byteLength(body)}`];
  return [line, "Host: umbra.example", ...headers, ...length, "Connection: close", "", body].join("\r\n");
}

/** The requests the tests ask, by name: each without `Origin`; `origin` adds one. */
const REQUESTS: Readonly<Record<string, readonly [string, readonly string[], string?]>> = {
  "preflight on a served path": ["OPTIONS /m/blob HTTP/1.1", ["Access-Control-Request-Method: GET", "Access-Control-Request-Headers: if-match,range"]],
  "preflight on a path nothing serves": ["OPTIONS /nothing HTTP/1.1", ["Access-Control-Request-Method: GET"]],
  "OPTIONS without the preflight headers": ["OPTIONS /m/blob HTTP/1.1", []],
  "GET of a range with If-Match": ["GET /m/blob HTTP/1.1", ["Range: bytes=0-9", 'If-Match: "v1"']],
  "GET with an If-Match that fails": ["GET /m/blob HTTP/1.1", ['If-Match: "v0"']],
  "POST of JSON": ["POST /q HTTP/1.1", ["Content-Type: application/json"], '{"a":1}'],
  "GET of a handler's own Vary": ["GET /varied HTTP/1.1", []],
  "GET of a handler's own Access-Control-* headers": ["GET /own-cors HTTP/1.1", []],
  "GET of a handler that throws": ["GET /fails HTTP/1.1", []],
  "GET of a path nothing serves": ["GET /nothing HTTP/1.1", []],
};

/** The text of request `name`, from `origin` when given. */
function asked(name: string, origin?: string): string {
  const [line, headers, body] = REQUESTS[name] as readonly [string, readonly string[], string?];
  return requestText(line, origin === undefined ? headers : [`Origin: ${origin}`, ...headers], body);
}

const JSON_TYPE = "Content-Type: application/json; charset=utf-8";
const CORE = [`X-Umbra-Version: ${UMBRADB_VERSION}`, `X-Umbra-Config-Hash: ${CONFIG_HASH}`];
const CLOSING = ["Date: (date)", "Connection: close"];
const ROUTE = ["cache-control: no-store", "x-content-type-options: nosniff", "content-security-policy: default-src 'none'; frame-ancestors 'none'", "referrer-policy: no-referrer"];
const VIEW = ["X-Umbra-View: finalized", "X-Umbra-Height: 7", `X-Umbra-Hash: 0x${"ab".repeat(32)}`];

/**
 * An answer's text from its status line, its header lines and its body, which the listener sends as one chunk (it
 * writes the head before the body); none for a 204.
 */
function answerText(status: string, headers: readonly string[], body: string | Uint8Array = ""): string {
  if (status.startsWith("204 ")) return `${[`HTTP/1.1 ${status}`, ...headers].join("\r\n")}\r\n\r\n`;
  const text = typeof body === "string" ? body : Buffer.from(body).toString("latin1");
  const length = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
  return `${[`HTTP/1.1 ${status}`, ...headers, "Transfer-Encoding: chunked"].join("\r\n")}\r\n\r\n${length.toString(16)}\r\n${text}\r\n0\r\n\r\n`;
}

/** What the listener answered each request of {@link REQUESTS} before the setting existed: the pinned bytes. */
const ANSWERS_WITHOUT_THE_SETTING: Readonly<Record<string, string>> = {
  "preflight on a served path": answerText("405 Method Not Allowed", [JSON_TYPE, "Allow: GET", ...CORE, ...CLOSING], '{"error":{"code":"method-not-allowed","message":"this path answers GET, not this method"}}'),
  "preflight on a path nothing serves": answerText("404 Not Found", [JSON_TYPE, ...CORE, ...CLOSING], '{"error":{"code":"not-found","message":"no module API route answers this method and path"}}'),
  "OPTIONS without the preflight headers": answerText("405 Method Not Allowed", [JSON_TYPE, "Allow: GET", ...CORE, ...CLOSING], '{"error":{"code":"method-not-allowed","message":"this path answers GET, not this method"}}'),
  "GET of a range with If-Match": answerText(
    "206 Partial Content",
    [...ROUTE, ...VIEW, "accept-ranges: bytes", 'etag: "v1"', "content-type: application/octet-stream", "content-range: bytes 0-9/100", ...CORE, ...CLOSING],
    BYTES.subarray(0, 10),
  ),
  "GET with an If-Match that fails": answerText(
    "412 Precondition Failed",
    [`content-type: application/json; charset=utf-8`, ...ROUTE, ...VIEW, "accept-ranges: bytes", 'etag: "v1"', ...CORE, ...CLOSING],
    '{"error":{"code":"precondition-failed","message":"the file\'s ETag is not one If-Match names"}}',
  ),
  "POST of JSON": answerText("200 OK", [JSON_TYPE, ...CORE, ...CLOSING], '{"got":{"a":1}}'),
  "GET of a handler's own Vary": answerText("200 OK", ["Content-Type: text/plain", "Vary: Accept-Encoding", ...CORE, ...CLOSING], "v"),
  "GET of a handler's own Access-Control-* headers": answerText(
    "200 OK",
    ["access-control-allow-origin: https://other.example", "Access-Control-Expose-Headers: X-Own", "X-Own: 1", JSON_TYPE, ...CORE, ...CLOSING],
    "null",
  ),
  "GET of a handler that throws": answerText("500 Internal Server Error", [JSON_TYPE, ...CORE, ...CLOSING], '{"error":{"code":"internal-error","message":"the module API could not answer the request"}}'),
  "GET of a path nothing serves": answerText("404 Not Found", [JSON_TYPE, ...CORE, ...CLOSING], '{"error":{"code":"not-found","message":"no module API route answers this method and path"}}'),
};

/** The answer headers a page may read: `Access-Control-Expose-Headers`' value. */
const EXPOSED =
  "Accept-Ranges, Allow, Content-Range, ETag, Retry-After, X-Umbra-Block-Hash, X-Umbra-Block-Height, X-Umbra-Block-Version, X-Umbra-Config-Hash, X-Umbra-Hash, X-Umbra-Height, X-Umbra-State-Hash, X-Umbra-State-Height, X-Umbra-State-Version, X-Umbra-Version, X-Umbra-View";

/** The headers an answer to a request from an allowed origin gains, `allowOrigin` the origin or `*`. */
const allowedHeaders = (allowOrigin: string): string[] => [`Access-Control-Allow-Origin: ${allowOrigin}`, `Access-Control-Expose-Headers: ${EXPOSED}`];

/** `answer` with `lines` after the core's headers. */
const afterCore = (answer: string, lines: readonly string[]): string =>
  answer.replace(`X-Umbra-Config-Hash: ${CONFIG_HASH}\r\n`, `X-Umbra-Config-Hash: ${CONFIG_HASH}\r\n${lines.map((line) => `${line}\r\n`).join("")}`);

/** What each request of {@link REQUESTS} gets with the setting on, from an allowed origin: `allowOrigin` names it. */
function answerToAllowed(name: string, allowOrigin: string): string {
  const allowed = allowedHeaders(allowOrigin);
  switch (name) {
    case "preflight on a served path":
      return answerText("204 No Content", [
        "Access-Control-Allow-Methods: GET",
        "Access-Control-Allow-Headers: Content-Type, If-Match, If-None-Match, If-Range, Range",
        "Access-Control-Max-Age: 7200",
        ...CORE,
        ...allowed,
        "Vary: Origin",
        ...CLOSING,
      ]);
    case "GET of a handler's own Vary":
      return answerText("200 OK", ["Content-Type: text/plain", "Vary: Accept-Encoding, Origin", ...CORE, ...allowed, ...CLOSING], "v");
    case "GET of a handler's own Access-Control-* headers":
      return answerText("200 OK", ["X-Own: 1", JSON_TYPE, ...CORE, ...allowed, "Vary: Origin", ...CLOSING], "null");
    default:
      return afterCore(ANSWERS_WITHOUT_THE_SETTING[name] as string, [...allowed, "Vary: Origin"]);
  }
}

/** What each request of {@link REQUESTS} gets with the setting on, from an origin not allowed or with none. */
function answerToOthers(name: string): string {
  const before = ANSWERS_WITHOUT_THE_SETTING[name] as string;
  if (name === "GET of a handler's own Vary") return before.replace("Vary: Accept-Encoding\r\n", "Vary: Accept-Encoding, Origin\r\n");
  return afterCore(before, ["Vary: Origin"]);
}

describe("the module API listener's cross-origin answers", () => {
  const servers: ModuleApiServer[] = [];
  const listen = async (options: Parameters<typeof listenModuleApi>[2] = {}): Promise<ModuleApiServer> => {
    const server = await listenModuleApi(moduleApi(), "127.0.0.1:0", { configHash: CONFIG_HASH, ...options });
    servers.push(server);
    return server;
  };
  afterAll(async () => {
    for (const server of servers) await server.close();
  });

  it("without the setting: every answer as before, a preflight 405 with Allow, no Access-Control-* header and no Vary of its own", async () => {
    const server = await listen();
    for (const name of Object.keys(REQUESTS)) {
      const plain = await rawExchange(server.port, asked(name));
      const fromWallet = await rawExchange(server.port, asked(name, WALLET));
      expect([name, plain]).toEqual([name, ANSWERS_WITHOUT_THE_SETTING[name]]);
      // The request's Origin changes nothing.
      expect([name, fromWallet]).toEqual([name, plain]);
      // The listener adds no Access-Control-* header (a handler's own are its answer's).
      if (!name.includes("own Access-Control-*")) expect(fromWallet).not.toMatch(/^access-control-/im);
    }
  });

  it("with a list of origins: a listed origin's preflight 204 with the path's methods, every answer naming the origin, a handler's own replaced", async () => {
    const server = await listen({ corsOrigins: [WALLET, "capacitor://localhost"] });
    for (const name of Object.keys(REQUESTS)) {
      const answer = await rawExchange(server.port, asked(name, WALLET));
      expect([name, answer]).toEqual([name, answerToAllowed(name, WALLET)]);
      expect(answer).not.toMatch(/^access-control-allow-credentials:/im);
    }
    // Another listed origin, of a scheme a web view's wallet has.
    expect(await rawExchange(server.port, asked("preflight on a served path", "capacitor://localhost"))).toBe(
      answerToAllowed("preflight on a served path", "capacitor://localhost"),
    );
    // A path that answers both methods: both, as the 405's Allow names them.
    const both = await listen({ corsOrigins: [WALLET] });
    const preflight = await rawExchange(both.port, requestText("OPTIONS /q HTTP/1.1", [`Origin: ${WALLET}`, "Access-Control-Request-Method: POST"]));
    expect(preflight).toMatch(/^HTTP\/1\.1 204 No Content\r\nAccess-Control-Allow-Methods: POST\r\n/);
  });

  it("with the setting: an origin not listed, or no Origin, answered as before but for Vary: Origin; a preflight 405", async () => {
    const server = await listen({ corsOrigins: [WALLET] });
    for (const name of Object.keys(REQUESTS)) {
      for (const origin of ["http://evil.example", `${WALLET}:8080`, "null", undefined]) {
        const answer = await rawExchange(server.port, asked(name, origin));
        expect([name, origin, answer]).toEqual([name, origin, answerToOthers(name)]);
      }
    }
  });

  it('with "*": any origin, null included, gets Access-Control-Allow-Origin: *; no Origin, none', async () => {
    const server = await listen({ corsOrigins: "*" });
    for (const name of Object.keys(REQUESTS)) {
      for (const origin of ["http://anything.example", "null"]) {
        const answer = await rawExchange(server.port, asked(name, origin));
        expect([name, origin, answer]).toEqual([name, origin, answerToAllowed(name, "*")]);
      }
      expect([name, await rawExchange(server.port, asked(name))]).toEqual([name, answerToOthers(name)]);
    }
  });

  it("with the setting: the listener's own refusals and Node.js's answers through its response carry the headers too", async () => {
    const server = await listen({ corsOrigins: [WALLET], maxBodyBytes: 16 });
    const origin = `Origin: ${WALLET}`;
    const refusals = {
      "413 request-too-large": requestText("POST /q HTTP/1.1", [origin], JSON.stringify({ a: "x".repeat(32) })),
      "413 to a preflight with a body over the limit": requestText("OPTIONS /q HTTP/1.1", [origin, "Access-Control-Request-Method: POST"], "x".repeat(32)),
      "400 a body not UTF-8": Buffer.concat([Buffer.from(requestText("POST /q HTTP/1.1", [origin, "Content-Length: 3"])), Buffer.from([0x22, 0xff, 0x22])]),
      "400 a URL it cannot read": `GET http://[ HTTP/1.1\r\nHost: x\r\n${origin}\r\nConnection: close\r\n\r\n`,
      "417 an unmet Expect": `GET /q HTTP/1.1\r\nHost: x\r\n${origin}\r\nExpect: something\r\nConnection: close\r\n\r\n`,
    };
    for (const [what, text] of Object.entries(refusals)) {
      const answer = await rawExchange(server.port, text);
      const status = answer.split("\r\n")[0];
      const head = (answer.split("\r\n\r\n")[0] ?? "").split("\r\n");
      const named = head.filter((line) => /^(access-control-|vary:)/i.test(line));
      expect([what, status, named]).toEqual([what, `HTTP/1.1 ${what.slice(0, 3)} ${what.startsWith("413") ? "Payload Too Large" : what.startsWith("417") ? "Expectation Failed" : "Bad Request"}`, [...allowedHeaders(WALLET), "Vary: Origin"]]);
    }
  });

  it("with the setting: an answer whose headers are written as a flat list of names and values gets the headers in that form", async () => {
    const answers: Record<string, (response: ServerResponse) => void> = {
      // A handler's own Vary, merged; its own Access-Control-* headers, replaced for an allowed origin.
      "/list": (response) =>
        response
          .writeHead(200, ["Vary", "Accept-Encoding", "access-control-allow-origin", "https://other.example", "Access-Control-Expose-Headers", "X-Own", "X-Own", "1"])
          .end("a"),
      // No Vary of its own, and a status message: Vary: Origin added.
      "/list-with-message": (response) => response.writeHead(202, "Taken", ["X-Own", "1"]).end("t"),
      // A Vary that names Origin already, kept as it is.
      "/list-varied-by-origin": (response) => response.writeHead(200, ["vary", "Origin", "X-Own", "1"]).end("o"),
    };
    const server = createServer({ ServerResponse: coreHeadersResponse(CONFIG_HASH, [WALLET]) }, (request, response) =>
      answers[request.url as string]?.(response),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const own = ["access-control-allow-origin: https://other.example", "Access-Control-Expose-Headers: X-Own"];
    try {
      for (const origin of [WALLET, "http://evil.example", undefined]) {
        const allowed = origin === WALLET ? allowedHeaders(WALLET) : [];
        const ask = (path: string) => rawExchange(port, requestText(`GET ${path} HTTP/1.1`, origin === undefined ? [] : [`Origin: ${origin}`]));
        expect([origin, await ask("/list")]).toEqual([
          origin,
          answerText("200 OK", ["Vary: Accept-Encoding, Origin", ...(origin === WALLET ? [] : own), "X-Own: 1", ...CORE, ...allowed, ...CLOSING], "a"),
        ]);
        expect([origin, await ask("/list-with-message")]).toEqual([
          origin,
          answerText("202 Taken", ["X-Own: 1", ...CORE, ...allowed, "Vary: Origin", ...CLOSING], "t"),
        ]);
        expect([origin, await ask("/list-varied-by-origin")]).toEqual([
          origin,
          answerText("200 OK", ["vary: Origin", "X-Own: 1", ...CORE, ...allowed, ...CLOSING], "o"),
        ]);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("with the setting: a binary query route's preflight, its answer of bytes and a refusal's Retry-After, every header a page reads exposed", async () => {
    const server = await listenModuleApi(queryApi(), "127.0.0.1:0", { configHash: CONFIG_HASH, corsOrigins: [WALLET] });
    servers.push(server);
    const origin = `Origin: ${WALLET}`;
    const exposed = EXPOSED.toLowerCase().split(", ");
    /** The status line and the header names of `answer`, each name in lower case. */
    const parts = (answer: string): { status: string; names: string[] } => {
      const [status = "", ...lines] = (answer.split("\r\n\r\n")[0] ?? "").split("\r\n");
      return { status, names: lines.map((line) => line.slice(0, line.indexOf(":")).toLowerCase()) };
    };
    // A page reads these without their being exposed (CORS-safelisted), or they are no page's to read: directives to
    // the browser, the connection's own, and the cross-origin headers themselves.
    const shown = new Set(["cache-control", "content-language", "content-length", "content-type", "expires", "last-modified", "pragma"]);
    const notRead = new Set(["x-content-type-options", "content-security-policy", "referrer-policy", "date", "connection", "transfer-encoding", "vary"]);
    const toRead = (names: readonly string[]): string[] =>
      names.filter((name) => !shown.has(name) && !notRead.has(name) && !name.startsWith("access-control-")).sort();

    // The preflight of a POST of bytes labelled application/octet-stream: POST, and the label's header allowed.
    const preflight = await rawExchange(
      server.port,
      requestText("OPTIONS /m/query HTTP/1.1", [origin, "Access-Control-Request-Method: POST", "Access-Control-Request-Headers: content-type"]),
    );
    expect(preflight).toMatch(/^HTTP\/1\.1 204 No Content\r\nAccess-Control-Allow-Methods: POST\r\nAccess-Control-Allow-Headers: Content-Type, If-Match, If-None-Match, If-Range, Range\r\n/);

    // Its answer: the bytes, and the headers a page reads, each one exposed.
    const head = Buffer.from(requestText("POST /m/query HTTP/1.1", [origin, "Content-Type: application/octet-stream", "Content-Length: 3"]));
    const answered = await rawExchange(server.port, Buffer.concat([head, Buffer.from([1, 2, 3])]));
    const query = parts(answered);
    expect(query.status).toBe("HTTP/1.1 200 OK");
    expect(answered.endsWith("\r\n\r\n\u0003\u0002\u0001")).toBe(true);
    expect(answered).toContain(`\r\nAccess-Control-Allow-Origin: ${WALLET}\r\nAccess-Control-Expose-Headers: ${EXPOSED}\r\n`);
    expect(toRead(query.names)).toEqual(["etag", "x-umbra-config-hash", "x-umbra-hash", "x-umbra-height", "x-umbra-version", "x-umbra-view"]);
    expect(toRead(query.names).filter((name) => !exposed.includes(name))).toEqual([]);

    // A refusal through the route's HTTP hint: its Retry-After, exposed too.
    const refused = await rawExchange(server.port, requestText("POST /m/query HTTP/1.1", [origin, "Content-Type: application/octet-stream"]));
    const refusal = parts(refused);
    expect(refusal.status).toBe("HTTP/1.1 503 Service Unavailable");
    expect(refused).toContain("\r\nretry-after: 2\r\n");
    expect(toRead(refusal.names)).toContain("retry-after");
    expect(toRead(refusal.names).filter((name) => !exposed.includes(name))).toEqual([]);
  });

  it("with the setting: the WebSocket's upgrade is unchanged, a foreign Origin accepted, its 101 without Access-Control-* headers", async () => {
    for (const corsOrigins of [[WALLET], "*", undefined] as const) {
      const server = await listen(corsOrigins === undefined ? {} : { corsOrigins });
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/any`, { origin: "http://evil.example" });
      // ws emits open at once after upgrade: both are awaited from before either comes.
      const upgraded = once(socket, "upgrade");
      const opened = once(socket, "open");
      const [upgrade] = (await upgraded) as [IncomingMessage];
      await opened;
      expect([String(corsOrigins), upgrade.statusCode, Object.keys(upgrade.headers).filter((name) => /^(access-control-|vary$)/.test(name))]).toEqual([
        String(corsOrigins),
        101,
        [],
      ]);
      socket.close();
      await once(socket, "close");
    }
  });
});

describe("a process's apiCorsOrigins", () => {
  /** A process of the core entry alone on an in-memory PGlite database, `extra` added to its settings. */
  const started = async (extra: Readonly<Record<string, unknown>>) => {
    const handle = startProcess({
      config: { data: libraryData({ kind: "pglite", memory: true }, [], { listen: { api: "127.0.0.1:0" }, ...extra }) },
      userModules: { modules: [] },
      source: new InMemoryBlockSource({ head: 1n }),
    });
    await handle.started;
    return { handle, port: handle.listening().api?.port as number };
  };

  it("is read from the core entry: a listed origin's preflight is answered 204; without it, 405 as before", async () => {
    const preflight = requestText("OPTIONS /nothing-yet HTTP/1.1", [`Origin: ${WALLET}`, "Access-Control-Request-Method: GET"]);
    const on = await started({ apiCorsOrigins: [WALLET] });
    const off = await started({});
    try {
      const fromOn = await rawExchange(on.port, preflight);
      const fromOff = await rawExchange(off.port, preflight);
      // No module serves a path: the preflight gets what a GET gets, 404, with the origin named only where it is set.
      expect(fromOn).toMatch(/^HTTP\/1\.1 404 Not Found\r\n/);
      expect(fromOn).toContain(`\r\nAccess-Control-Allow-Origin: ${WALLET}\r\n`);
      expect(fromOn).toContain("\r\nVary: Origin\r\n");
      expect(fromOff).toMatch(/^HTTP\/1\.1 404 Not Found\r\n/);
      expect(fromOff).not.toMatch(/^(access-control-|vary:)/im);
    } finally {
      await on.handle.stop();
      await off.handle.stop();
    }
  }, 120_000);
});
