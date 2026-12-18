import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import type { ApiRegistry } from "../../src/modules/declaration.js";
import { defineArea } from "../../src/modules/area.js";
import { binaryData, defineBinaryQueryRoute, defineBinaryRoute, defineRoute } from "../../src/modules/route.js";
import { DEFAULT_MAX_BODY_BYTES, moduleApiFetch } from "../../src/runner/api-session.js";
import { listenModuleApi, type ModuleApiServer, moduleApiHandlers } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";

/**
 * A binary query route's body as it arrives over each carrier that reaches a route: UmbraDB's listener on
 * `listen.api`, the Node.js handlers a host mounts in its own server, and the fetch-style handler. The limit is the
 * route's (`maxRequestBytes`), the listener's 1 MiB without one; it is enforced before the body is read whole:
 * - a body is counted as it arrives and refused the moment it passes the limit, with a `Content-Length` or in pieces
 *   (chunked), long before a far larger body would have ended;
 * - a `Content-Length` smaller than what is sent passes only the bytes it declares.
 * The handler is never called for a refused body, and the connection is closed after the 413, as for any 413.
 *
 * The routes of the test module `m`:
 * - `POST /m/digest` (limit 4,300,000 bytes, the size of a padded path call at 10 million outputs): answers the
 *   SHA-256 of its body;
 * - `POST /m/small` (limit 2,000,000): the same;
 * - `POST /m/echo` (no limit: 1 MiB): answers its body;
 * - `GET /m/file`: a file route, for the wrong-method cases;
 * - `POST /m/json`: a JSON route (`{ "pad": text }`, answered with the text's length), which keeps 1 MiB beside them.
 */

/** Module `m`'s area, named as the module, so its paths and ids are as before areas. */
const AREA = defineArea({ name: "m" });

const LIMIT = 4_300_000;
const SMALL = 2_000_000;
const HASH = new Uint8Array(32).fill(0xab);

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Every call of a handler: the route's name and the body's length. */
const calls: [string, number][] = [];

function moduleApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  const registry: ApiRegistry = registration.registry;
  const digest = (name: string, maxRequestBytes: number) =>
    defineBinaryQueryRoute({
      area: AREA,
      name,
      http: { method: "POST", path: `/${name}` },
      input: z.object({}),
      maxRequestBytes,
      handle: async (_input, body) => {
        calls.push([name, body.byteLength]);
        return binaryData(new TextEncoder().encode(sha256(body)), "text/plain");
      },
    });
  registry.binaryQueryRoute(digest("digest", LIMIT));
  registry.binaryQueryRoute(digest("small", SMALL));
  registry.binaryQueryRoute(
    defineBinaryQueryRoute({
      area: AREA,
      name: "echo",
      http: { method: "POST", path: "/echo" },
      input: z.object({}),
      maxAnswerBytes: DEFAULT_MAX_BODY_BYTES,
      handle: async (_input, body) => {
        calls.push(["echo", body.byteLength]);
        return binaryData(body, "application/octet-stream");
      },
    }),
  );
  registry.binaryRoute(defineBinaryRoute({ area: AREA, name: "file", http: { method: "GET", path: "/file" }, input: z.object({}), handle: async () => binaryData(Uint8Array.of(1, 2, 3), "a/b") }));
  registry.route(
    defineRoute({
      area: AREA,
      name: "json",
      http: { method: "POST", path: "/json" },
      input: z.object({ pad: z.string() }),
      output: z.object({ length: z.int() }),
      handle: async ({ pad }) => {
        calls.push(["json", pad.length]);
        return { length: pad.length };
      },
    }),
  );
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: HASH }] });
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000 });
}

/** One answer read off a socket: its status line's code, its headers (names in lower case), its body. */
interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

/** The first answer in `bytes`, once its head and its body (by `Content-Length`, or to the end) are there. */
function parseAnswer(bytes: Buffer, ended: boolean): Answer | undefined {
  const end = bytes.indexOf("\r\n\r\n");
  if (end < 0) return undefined;
  const [statusLine = "", ...lines] = bytes.subarray(0, end).toString("latin1").split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const status = Number(statusLine.split(" ")[1]);
  const rest = bytes.subarray(end + 4);
  if (headers["content-length"] !== undefined) {
    const length = Number(headers["content-length"]);
    return rest.length >= length ? { status, headers, body: rest.subarray(0, length) } : undefined;
  }
  if (headers["transfer-encoding"] === "chunked") {
    const parts: Buffer[] = [];
    let at = 0;
    for (;;) {
      const lineEnd = rest.indexOf("\r\n", at);
      if (lineEnd < 0) return undefined;
      const size = Number.parseInt(rest.subarray(at, lineEnd).toString("latin1"), 16);
      if (size === 0) return { status, headers, body: Buffer.concat(parts) };
      if (rest.length < lineEnd + 2 + size + 2) return undefined;
      parts.push(rest.subarray(lineEnd + 2, lineEnd + 2 + size));
      at = lineEnd + 2 + size + 2;
    }
  }
  return ended ? { status, headers, body: rest } : undefined;
}

/** A raw HTTP/1.1 exchange on one connection: what was sent when the first answer came, and that answer. */
interface Exchange {
  readonly answer: Answer;
  /** The body's bytes written before the first answer was read. */
  readonly sentBeforeAnswer: number;
  /** Every byte read on the connection, the first answer and any later one. */
  readonly received: Buffer;
  /** Whether the server ended the connection within a second of the first answer. */
  readonly closed: boolean;
}

/**
 * Writes `head`, then each of `pieces` after `pauseMs`, on a new connection to `port`; stops writing once an answer
 * arrives. Rejects when no answer comes within `ms`.
 */
async function exchange(port: number, head: string, pieces: readonly Uint8Array[], options: { pauseMs?: number; ms?: number } = {}): Promise<Exchange> {
  const socket: Socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  socket.on("error", () => undefined);
  await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  let received = Buffer.alloc(0);
  let ended = false;
  let answer: Answer | undefined;
  let sent = 0;
  let sentBeforeAnswer = 0;
  const answered = new Promise<void>((resolve) => {
    const look = () => {
      if (answer === undefined) {
        answer = parseAnswer(received, ended);
        if (answer !== undefined) {
          sentBeforeAnswer = sent;
          resolve();
        }
      }
    };
    socket.on("data", (data: Buffer) => {
      received = Buffer.concat([received, data]);
      look();
    });
    socket.on("end", () => {
      ended = true;
      look();
    });
  });
  socket.write(head);
  const writing = (async () => {
    for (const piece of pieces) {
      if (answer !== undefined || socket.destroyed) return;
      if (options.pauseMs !== undefined) await sleep(options.pauseMs);
      if (answer !== undefined || socket.destroyed) return;
      sent += piece.byteLength;
      const drained = socket.write(piece);
      if (!drained) await new Promise((resolve) => socket.once("drain", resolve).once("close", resolve));
    }
  })();
  const ms = options.ms ?? 20_000;
  await Promise.race([answered, sleep(ms).then(() => Promise.reject(new Error(`no answer within ${ms} ms (${sent} bytes of the body sent)`)))]);
  if (!ended) await Promise.race([new Promise((resolve) => socket.once("end", resolve).once("close", resolve)), sleep(1_000)]);
  socket.destroy();
  await writing.catch(() => undefined);
  return { answer: answer as Answer, sentBeforeAnswer, received, closed: ended };
}

/** `bytes` cut into pieces of `size`. */
const piecesOf = (bytes: Uint8Array, size: number): Uint8Array[] =>
  Array.from({ length: Math.ceil(bytes.byteLength / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size));

/** `pieces` as chunks of the chunked transfer coding, each its own chunk, then the last chunk. */
const chunked = (pieces: readonly Uint8Array[]): Uint8Array[] => [
  ...pieces.map((piece) => Buffer.concat([Buffer.from(`${piece.byteLength.toString(16)}\r\n`), piece, Buffer.from("\r\n")])),
  Buffer.from("0\r\n\r\n"),
];

const withLength = (path: string, length: number) => `POST ${path} HTTP/1.1\r\nHost: test\r\nContent-Type: application/octet-stream\r\nContent-Length: ${length}\r\n\r\n`;
const withChunks = (path: string) => `POST ${path} HTTP/1.1\r\nHost: test\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n`;
const errorCode = (answer: Answer): unknown => (JSON.parse(answer.body.toString("utf8")) as { error: { code: unknown } }).error.code;
/** The JSON route's body of exactly `size` bytes: `{"pad":"…"}`, its text of `size − 10` letters. */
const jsonOf = (size: number): Uint8Array<ArrayBuffer> => new TextEncoder().encode(`{"pad":"${"a".repeat(size - 10)}"}`);

/** The carriers whose connection the tests drive: the listener, and the handlers mounted in a host's own server. */
const carriers: { name: string; port: () => number }[] = [];
let listener: ModuleApiServer;
let host: Server;

beforeAll(async () => {
  listener = await listenModuleApi(moduleApi(), "127.0.0.1:0");
  const handlers = moduleApiHandlers(moduleApi());
  host = createServer(handlers.http);
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  carriers.push({ name: "the listener on listen.api", port: () => listener.port });
  carriers.push({ name: "the handlers mounted in a host's server", port: () => (host.address() as AddressInfo).port });
});

afterAll(async () => {
  await listener?.close();
  host?.closeAllConnections();
  await new Promise((resolve) => host?.close(resolve));
});

describe.each(["the listener on listen.api", "the handlers mounted in a host's server"])("a binary query route's body through %s", (name) => {
  const carrier = () => carriers.find((each) => each.name === name) as (typeof carriers)[number];

  it("takes a body of exactly its limit with a Content-Length, and the handler sees exactly those bytes", async () => {
    calls.length = 0;
    const body = randomBytes(LIMIT);
    const { answer } = await exchange(carrier().port(), withLength("/m/digest", LIMIT), piecesOf(body, 65_536));
    expect([answer.status, answer.body.toString("utf8"), answer.headers["content-type"]]).toEqual([200, sha256(body), "text/plain"]);
    expect(calls).toEqual([["digest", LIMIT]]);
  }, 60_000);

  it("answers 413 to a body one byte over its limit sent with its Content-Length, never calling the handler", async () => {
    calls.length = 0;
    const body = randomBytes(LIMIT + 1);
    const { answer, sentBeforeAnswer, closed } = await exchange(carrier().port(), withLength("/m/digest", LIMIT + 1), piecesOf(body, 65_536));
    expect([answer.status, errorCode(answer), answer.headers.connection, sentBeforeAnswer, closed]).toEqual([413, "request-too-large", "close", LIMIT + 1, true]);
    expect(JSON.parse(answer.body.toString("utf8")).error.message).toBe(`the request body is larger than ${LIMIT} bytes`);
    expect(calls).toEqual([]);
  }, 60_000);

  it("takes a chunked body of exactly its limit, sent in pieces with pauses", async () => {
    calls.length = 0;
    const body = randomBytes(LIMIT);
    const { answer } = await exchange(carrier().port(), withChunks("/m/digest"), chunked(piecesOf(body, 430_000)), { pauseMs: 20 });
    expect([answer.status, answer.body.toString("utf8")]).toEqual([200, sha256(body)]);
    expect(calls).toEqual([["digest", LIMIT]]);
  }, 60_000);

  it("refuses a chunked body the moment it passes its limit, long before a far larger body ends", async () => {
    calls.length = 0;
    // 40 pieces of 256 KiB, 10 MiB in all; the limit is passed in the 17th.
    const pieces = chunked(piecesOf(new Uint8Array(40 * 262_144), 262_144)).slice(0, 40);
    const { answer, sentBeforeAnswer, closed } = await exchange(carrier().port(), withChunks("/m/digest"), pieces, { pauseMs: 25 });
    expect([answer.status, errorCode(answer), answer.headers.connection, closed]).toEqual([413, "request-too-large", "close", true]);
    expect(sentBeforeAnswer).toBeGreaterThan(LIMIT);
    expect(sentBeforeAnswer).toBeLessThan(LIMIT + 8 * 262_144);
    expect(calls).toEqual([]);
  }, 60_000);

  it("passes only the bytes a false Content-Length declares: what follows is read as the next request", async () => {
    calls.length = 0;
    const body = randomBytes(1_000);
    // A Content-Length of 1,000, then more bytes in the same write: here the next request, whose answer shows where the
    // server took it to begin.
    const next = Buffer.from("POST /m/echo HTTP/1.1\r\nHost: test\r\nConnection: close\r\nContent-Length: 3\r\n\r\nabc");
    const { answer, received } = await exchange(carrier().port(), withLength("/m/digest", 1_000), [Buffer.concat([body, next])]);
    expect([answer.status, answer.body.toString("utf8")]).toEqual([200, sha256(body)]);
    expect(calls).toEqual([
      ["digest", 1_000],
      ["echo", 3],
    ]);
    expect(received.toString("latin1")).toMatch(/\r\n\r\nabc$/);
  });

  it("keeps 1 MiB for a route that declares no limit: 1,048,576 bytes pass, one more is 413", async () => {
    calls.length = 0;
    const body = randomBytes(DEFAULT_MAX_BODY_BYTES);
    const fine = await exchange(carrier().port(), withLength("/m/echo", DEFAULT_MAX_BODY_BYTES), piecesOf(body, 65_536));
    expect([fine.answer.status, Buffer.compare(fine.answer.body, body)]).toEqual([200, 0]);
    const over = await exchange(carrier().port(), withLength("/m/echo", DEFAULT_MAX_BODY_BYTES + 1), piecesOf(randomBytes(DEFAULT_MAX_BODY_BYTES + 1), 65_536));
    const overChunked = await exchange(carrier().port(), withChunks("/m/echo"), chunked([body, Uint8Array.of(1)]));
    expect([over.answer.status, overChunked.answer.status]).toEqual([413, 413]);
    expect(calls).toEqual([["echo", DEFAULT_MAX_BODY_BYTES]]);
  }, 60_000);

  it("carries the bytes untouched: every byte value, bytes that are no UTF-8, and an empty body", async () => {
    const every = Uint8Array.from({ length: 256 }, (_, i) => i);
    const notUtf8 = Uint8Array.of(0xc3, 0x28, 0xff, 0xfe, 0x00, 0xed, 0xa0, 0x80);
    for (const body of [every, notUtf8, new Uint8Array(0)]) {
      const { answer } = await exchange(carrier().port(), withLength("/m/echo", body.byteLength), [body]);
      expect([answer.status, [...answer.body], answer.headers["content-length"]]).toEqual([200, [...body], String(body.byteLength)]);
    }
  });

  it("limits two large bodies sent at once to two routes each by its own route", async () => {
    calls.length = 0;
    const body = randomBytes(3_000_000);
    const [small, large] = await Promise.all([
      exchange(carrier().port(), withChunks("/m/small"), chunked(piecesOf(body, 250_000)), { pauseMs: 5 }),
      exchange(carrier().port(), withChunks("/m/digest"), chunked(piecesOf(body, 250_000)), { pauseMs: 5 }),
    ]);
    expect([small.answer.status, large.answer.status, large.answer.body.toString("utf8")]).toEqual([413, 200, sha256(body)]);
    expect(small.sentBeforeAnswer).toBeLessThan(body.byteLength);
    expect(calls).toEqual([["digest", 3_000_000]]);
  }, 60_000);

  it("answers a GET on a query route and a POST on a file route 405, as any wrong method", async () => {
    const get = await exchange(carrier().port(), "GET /m/digest HTTP/1.1\r\nHost: test\r\n\r\n", []);
    const post = await exchange(carrier().port(), withLength("/m/file", 3), [Uint8Array.of(1, 2, 3)]);
    expect([get.answer.status, get.answer.headers.allow, post.answer.status, post.answer.headers.allow]).toEqual([405, "POST", 405, "GET"]);
  });

  it("keeps 1 MiB for a JSON route beside a query route of 4.3 MB: 1,048,576 bytes pass, one more is 413", async () => {
    calls.length = 0;
    const fine = await exchange(carrier().port(), withLength("/m/json", DEFAULT_MAX_BODY_BYTES), piecesOf(jsonOf(DEFAULT_MAX_BODY_BYTES), 65_536));
    expect([fine.answer.status, JSON.parse(fine.answer.body.toString("utf8"))]).toEqual([200, { length: DEFAULT_MAX_BODY_BYTES - 10 }]);
    const over = await exchange(carrier().port(), withLength("/m/json", DEFAULT_MAX_BODY_BYTES + 1), piecesOf(jsonOf(DEFAULT_MAX_BODY_BYTES + 1), 65_536));
    expect([over.answer.status, errorCode(over.answer), over.closed]).toEqual([413, "request-too-large", true]);
    expect(calls).toEqual([["json", DEFAULT_MAX_BODY_BYTES - 10]]);
  }, 60_000);

  it("refuses a large body at 1 MiB to a path no route answers or with a method its path lacks, under a module with a large limit", async () => {
    calls.length = 0;
    // 2 MiB declared: 1 MiB, then the one byte that passes the limit, then the rest after pauses. The server has read
    // all that was sent when it refuses, and the answer is read before the rest is sent, so no reset races the 413. A
    // route's 4.3 MB limit applied here would read the 2 MiB and answer 404 or 405.
    const body = [new Uint8Array(DEFAULT_MAX_BODY_BYTES), Uint8Array.of(0), ...piecesOf(new Uint8Array(DEFAULT_MAX_BODY_BYTES - 1), 262_144)];
    const heads = [
      withLength("/m/file", 2 * DEFAULT_MAX_BODY_BYTES),
      withLength("/m/digest/", 2 * DEFAULT_MAX_BODY_BYTES),
      withLength("/m/nothing", 2 * DEFAULT_MAX_BODY_BYTES),
      withLength("/m/digest", 2 * DEFAULT_MAX_BODY_BYTES).replace("POST", "PUT"),
    ];
    for (const head of heads) {
      const { answer, sentBeforeAnswer } = await exchange(carrier().port(), head, body, { pauseMs: 50 });
      const request = head.split(" ", 2).join(" ");
      expect([request, answer.status, errorCode(answer), answer.headers.connection]).toEqual([request, 413, "request-too-large", "close"]);
      expect(sentBeforeAnswer).toBeGreaterThan(DEFAULT_MAX_BODY_BYTES);
      expect(sentBeforeAnswer).toBeLessThan(2 * DEFAULT_MAX_BODY_BYTES);
    }
    expect(calls).toEqual([]);
  }, 60_000);
});

describe("a binary query route's body through the fetch-style handler", () => {
  const fetchOf = () => moduleApiFetch(moduleApi(), { core: null });
  /** A stream of `count` pieces of `size` bytes, counting the pieces it was asked for. */
  const stream = (count: number, size: number) => {
    const pulled = { pieces: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled.pieces === count) return controller.close();
        pulled.pieces += 1;
        controller.enqueue(new Uint8Array(size).fill(pulled.pieces % 256));
      },
    });
    return { body, pulled };
  };
  const request = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    new Request(`http://module-api${path}`, { method: "POST", body, headers, duplex: "half" } as RequestInit);

  it("takes a body of its limit as bytes, and refuses one byte more 413", async () => {
    calls.length = 0;
    const body = randomBytes(LIMIT);
    const fine = await fetchOf()(request("/m/digest", body));
    expect([fine.status, await fine.text()]).toEqual([200, sha256(body)]);
    const over = await fetchOf()(request("/m/digest", randomBytes(LIMIT + 1)));
    expect([over.status, (await over.json()).error.code]).toEqual([413, "request-too-large"]);
    expect(calls).toEqual([["digest", LIMIT]]);
  }, 60_000);

  it("refuses a stream the moment it passes the limit, a Content-Length below the limit letting no more through", async () => {
    calls.length = 0;
    const counted = stream(100, 262_144);
    const over = await fetchOf()(request("/m/digest", counted.body));
    expect(over.status).toBe(413);
    expect(counted.pulled.pieces).toBeLessThan(25);
    // A stream that declares 1,000 bytes and sends 26 MB: the declared length is not trusted, the bytes are counted.
    const understated = stream(100, 262_144);
    const declared = await fetchOf()(request("/m/digest", understated.body, { "content-length": "1000" }));
    expect(declared.status).toBe(413);
    expect(understated.pulled.pieces).toBeLessThan(25);
    expect(calls).toEqual([]);
  }, 60_000);

  it("keeps 1 MiB for a JSON route beside a query route of 4.3 MB: 1,048,576 bytes pass, one more is 413", async () => {
    calls.length = 0;
    const fine = await fetchOf()(request("/m/json", jsonOf(DEFAULT_MAX_BODY_BYTES)));
    expect([fine.status, await fine.json()]).toEqual([200, { length: DEFAULT_MAX_BODY_BYTES - 10 }]);
    const over = await fetchOf()(request("/m/json", jsonOf(DEFAULT_MAX_BODY_BYTES + 1)));
    expect([over.status, (await over.json()).error.code]).toEqual([413, "request-too-large"]);
    expect(calls).toEqual([["json", DEFAULT_MAX_BODY_BYTES - 10]]);
  });

  it("refuses a large body at 1 MiB to a path no route answers or with a method its path lacks", async () => {
    calls.length = 0;
    for (const [method, path] of [
      ["POST", "/m/file"],
      ["POST", "/m/digest/"],
      ["POST", "/m/nothing"],
      ["PUT", "/m/digest"],
    ] as const) {
      const counted = stream(8, 262_144);
      const answered = await fetchOf()(new Request(`http://module-api${path}`, { method, body: counted.body, duplex: "half" } as RequestInit));
      expect([method, path, answered.status, (await answered.json()).error.code]).toEqual([method, path, 413, "request-too-large"]);
      expect(counted.pulled.pieces).toBeLessThan(8);
    }
    expect(calls).toEqual([]);
  });

  it("carries bytes that are no UTF-8 untouched, and an empty body as no bytes", async () => {
    const notUtf8 = Uint8Array.of(0xc3, 0x28, 0xff, 0xfe, 0x00);
    const answered = await fetchOf()(request("/m/echo", notUtf8));
    expect([answered.status, [...new Uint8Array(await answered.arrayBuffer())]]).toEqual([200, [...notUtf8]]);
    const empty = await fetchOf()(new Request("http://module-api/m/echo", { method: "POST" }));
    expect([empty.status, (await empty.arrayBuffer()).byteLength]).toEqual([200, 0]);
  });
});
