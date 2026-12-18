import { createServer, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import { defineArea } from "../../src/modules/area.js";
import { binaryData, defineBinaryQueryRoute } from "../../src/modules/route.js";
import { joinBody } from "../../src/runner/api-session.js";
import { coreHeadersResponse, listenModuleApi, type ModuleApiServer, moduleApiHandlers } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";

/**
 * A request body's pieces as the Node.js carriers hold them: UmbraDB's listener and the handlers a host mounts both read
 * a body with `readBody` (`src/runner/api-socket.ts`), which joins its pieces with `joinBody`
 * (`src/runner/api-session.ts`), wrapped here (`vi.mock`) to see each join.
 * - The pieces are released once joined, so a request holds its body once, not twice, while its handler runs: the
 *   array the join was given is empty when the handler runs.
 * - A body refused for its size is never joined, though its stream ends after the refusal.
 *
 * The routes of the test module `m`: `POST /m/held` (limit 4,300,000 bytes) and `POST /m/small` (limit 16 bytes),
 * whose handler records the body's length and how many pieces the last join still holds.
 */

/** Module `m`'s area, named as the module, so its paths and ids are as before areas. */
const AREA = defineArea({ name: "m" });

const LIMIT = 4_300_000;
const SMALL = 16;

/** Each join: the pieces it was given (the array the carrier holds), how many there were then, and the body's size. */
const joins = vi.hoisted(() => ({ calls: [] as { pieces: readonly Uint8Array[]; count: number; size: number }[] }));

vi.mock("../../src/runner/api-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/runner/api-session.js")>();
  return {
    ...actual,
    joinBody: (...args: Parameters<typeof actual.joinBody>) => {
      joins.calls.push({ pieces: args[0], count: args[0].length, size: args[1] });
      return actual.joinBody(...args);
    },
  };
});

/** Each handler call: the body's length, and how many pieces the join it came from still held then. */
const handled: { size: number; held: number | undefined }[] = [];

/** The paths of the requests whose stream the server saw end, in order. */
const ended: string[] = [];
const watch = (request: IncomingMessage): void => void request.once("end", () => ended.push(request.url as string));

function moduleApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  const handle = async (_input: unknown, body: Uint8Array) => {
    handled.push({ size: body.byteLength, held: joins.calls.at(-1)?.pieces.length });
    return binaryData(Uint8Array.of(1), "application/octet-stream");
  };
  registration.registry.binaryQueryRoute(defineBinaryQueryRoute({ area: AREA, name: "held", http: { method: "POST", path: "/held" }, input: z.object({}), maxRequestBytes: LIMIT, handle }));
  registration.registry.binaryQueryRoute(defineBinaryQueryRoute({ area: AREA, name: "small", http: { method: "POST", path: "/small" }, input: z.object({}), maxRequestBytes: SMALL, handle }));
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32) }] });
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000 });
}

/**
 * The listener's answers' class, telling {@link watch} of each request. Node.js also passes it the server's options,
 * which are the defaults here, as the class's own are.
 */
const CoreHeaders = coreHeadersResponse();
class Watching<Request extends IncomingMessage = IncomingMessage> extends CoreHeaders<Request> {
  constructor(request: Request) {
    super(request);
    watch(request);
  }
}

/** `POST path` with `body` and its `Content-Length`, head and body in one write; resolves with the answer's status. */
function post(port: number, path: string, body: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: "127.0.0.1" });
    let received = Buffer.alloc(0);
    socket.on("data", (data: Buffer) => {
      received = Buffer.concat([received, data]);
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(Number(received.subarray(0, received.indexOf("\r\n")).toString("latin1").split(" ")[1])));
    const head = `POST ${path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\nContent-Length: ${body.byteLength}\r\n\r\n`;
    socket.write(Buffer.concat([Buffer.from(head, "latin1"), body]));
  });
}

/** Resolves once the server saw the stream of a request to `path` end. */
async function endOf(path: string): Promise<void> {
  for (let waited = 0; !ended.includes(path); waited += 10) {
    if (waited > 5_000) throw new Error(`the server never saw the request to ${path} end`);
    await sleep(10);
  }
}

let listener: ModuleApiServer;
let host: Server;

beforeAll(async () => {
  listener = await listenModuleApi(moduleApi(), "127.0.0.1:0", { response: Watching });
  const handlers = moduleApiHandlers(moduleApi());
  host = createServer((request, response) => {
    watch(request);
    handlers.http(request, response);
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  await listener?.close();
  host?.closeAllConnections();
  await new Promise((resolve) => host?.close(resolve));
});

const CARRIERS: readonly [string, () => number][] = [
  ["the listener on listen.api", () => listener.port],
  ["the handlers mounted in a host's server", () => (host.address() as AddressInfo).port],
];

describe.each(CARRIERS)("a request body's pieces through %s", (_name, port) => {
  it("releases the pieces once they are joined: the handler runs with the body held once", async () => {
    joins.calls.length = 0;
    handled.length = 0;
    expect(await post(port(), "/m/held", new Uint8Array(LIMIT).fill(7))).toBe(200);
    // The body came in many pieces, joined once; none of them is held while the handler runs.
    expect(joins.calls.map(({ count, size }) => [count > 1, size])).toEqual([[true, LIMIT]]);
    expect(handled).toEqual([{ size: LIMIT, held: 0 }]);
  }, 30_000);

  it("never joins a body refused for its size, though its stream ends after the refusal", async () => {
    joins.calls.length = 0;
    handled.length = 0;
    ended.length = 0;
    // At the limit, the body is joined once and handled.
    expect(await post(port(), "/m/small", new Uint8Array(SMALL))).toBe(200);
    expect(joins.calls.map(({ size }) => size)).toEqual([SMALL]);
    joins.calls.length = 0;
    // One byte over, in the same write as the head: the server reads all of it, refuses it and sees its stream end.
    expect(await post(port(), "/m/small", new Uint8Array(SMALL + 1))).toBe(413);
    await endOf("/m/small");
    expect(ended).toEqual(["/m/small", "/m/small"]);
    expect(joins.calls).toEqual([]);
    expect(handled).toEqual([{ size: SMALL, held: 0 }]);
  });
});

describe("joinBody", () => {
  it("joins the pieces into bytes of their own and empties the array that held them", () => {
    const pieces = [Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5)];
    const joined = joinBody(pieces, 5, true);
    expect(joined).toEqual({ body: Uint8Array.of(1, 2, 3, 4, 5) });
    expect(pieces).toEqual([]);
    const text = [new TextEncoder().encode("{}")];
    expect(joinBody(text, 2, false)).toEqual({ body: "{}" });
    expect(text).toEqual([]);
  });

  it("answers 500 when the memory for the body cannot be had, never throwing out of a carrier's listener", () => {
    // No system gives 2^53 − 1 bytes: the allocation fails at once with a RangeError.
    const pieces = [Uint8Array.of(1)];
    const joined = joinBody(pieces, Number.MAX_SAFE_INTEGER, true);
    expect(joined).toEqual({ refused: expect.objectContaining({ status: 500 }) });
    const refused = (joined as { refused: { body: string } }).refused;
    expect(JSON.parse(refused.body)).toEqual({ error: { code: "internal-error", message: "the server could not hold the request body" } });
    expect(pieces).toEqual([]);
  });
});
