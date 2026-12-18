import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { UMBRADB_VERSION } from "../../src/config/build.js";
import type { ReadHandle } from "../../src/db/api.js";
import { defineArea } from "../../src/modules/area.js";
import { binaryData, defineBinaryQueryRoute, defineBinaryRoute, RouteError } from "../../src/modules/route.js";
import type { CorsOrigins } from "../../src/runner/api-cross-origin.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-server.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { listenOnRandomPort } from "../../tools/tape/port.js";
import { type ChromeBrowser, type ChromeTab, chromeVersion, launchChrome } from "../browser/chrome.js";

/**
 * A web page in headless Chrome, served from one origin, calls the module API's listener on another: a file by range
 * with `If-Match` (a preflighted request), the file with `If-None-Match` its `ETag` (a `304`) and by range with an
 * `If-Range` of another version (the whole file), a `POST` of JSON (preflighted for its `Content-Type`), and a binary
 * query, a `POST` of bytes labelled `application/octet-stream`, answered with bytes or refused with `Retry-After`. With
 * the page's origin allowed (`apiCorsOrigins`) it reads the answers, the exposed headers among them; with another
 * origin listed, or without the setting, the browser blocks them.
 */

const BYTES = Uint8Array.from({ length: 100 }, (_, index) => index);
/** Module `m`'s routes' area, named as the module. */
const AREA = defineArea({ name: "m" });

/**
 * Module `m`'s module API: `GET /m/blob` (the file `BYTES`, its ETag `v1`), `POST /q` (its JSON body back) and the
 * binary query route `POST /m/query` (its body's bytes back, reversed, with the ETag `q1`; an empty body refused 503
 * with `Retry-After: 2`).
 */
function moduleApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  registration.registry.binaryRoute(
    defineBinaryRoute({ area: AREA, name: "blob", input: z.object({}), http: { method: "GET", path: "/blob" }, handle: async () => binaryData(BYTES, "application/octet-stream", "v1") }),
  );
  registration.registry.http("POST", "/q", async (req) => ({ status: 200, body: { got: req.body } }));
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
  const read = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] }) as unknown as ReadHandle;
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 1_000 });
}

/** What the page reads from the listener at `origin`, or the browser's refusal. */
type Reading =
  | {
      readonly file: Record<string, unknown>;
      readonly unchanged: Record<string, unknown>;
      readonly replaced: Record<string, unknown>;
      readonly posted: Record<string, unknown>;
      readonly queried: Record<string, unknown>;
      readonly refused: Record<string, unknown>;
    }
  | { readonly blocked: string };

/**
 * Has the page in `tab` fetch the file by range with `If-Match`, with `If-None-Match` and by range with `If-Range`, then
 * `POST` JSON, then `POST` bytes to the binary query route, and then none, from the listener at `origin`.
 */
function read(tab: ChromeTab, origin: string): Promise<Reading> {
  return tab.evaluate<Reading>(`(async () => {
    try {
      const file = await fetch(${JSON.stringify(`${origin}/m/blob`)}, { headers: { Range: "bytes=10-19", "If-Match": '"v1"' } });
      const headers = (answer, names) => Object.fromEntries(names.map((name) => [name, answer.headers.get(name)]));
      const bytes = [...new Uint8Array(await file.arrayBuffer())];
      const unchanged = await fetch(${JSON.stringify(`${origin}/m/blob`)}, { headers: { "If-None-Match": '"v1"' } });
      const unchangedBytes = (await unchanged.arrayBuffer()).byteLength;
      const replaced = await fetch(${JSON.stringify(`${origin}/m/blob`)}, { headers: { Range: "bytes=10-19", "If-Range": '"v0"' } });
      const replacedBytes = (await replaced.arrayBuffer()).byteLength;
      const posted = await fetch(${JSON.stringify(`${origin}/q`)}, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ a: 1 }),
      });
      const postedBody = await posted.json();
      const query = (body) =>
        fetch(${JSON.stringify(`${origin}/m/query`)}, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
      const queried = await query(new Uint8Array([1, 2, 3]));
      const answer = [...new Uint8Array(await queried.arrayBuffer())];
      const refused = await query(new Uint8Array(0));
      const refusal = await refused.json();
      return {
        file: { status: file.status, bytes, ...headers(file, ["etag", "content-range", "accept-ranges", "x-umbra-height", "x-umbra-version", "x-content-type-options"]) },
        unchanged: { status: unchanged.status, bytes: unchangedBytes, ...headers(unchanged, ["etag", "x-umbra-height"]) },
        replaced: { status: replaced.status, bytes: replacedBytes, ...headers(replaced, ["etag", "content-range"]) },
        posted: { status: posted.status, body: postedBody, version: posted.headers.get("x-umbra-version") },
        queried: { status: queried.status, bytes: answer, ...headers(queried, ["content-type", "etag", "x-umbra-height", "x-umbra-version", "x-content-type-options"]) },
        refused: { status: refused.status, code: refusal.error.code, ...headers(refused, ["retry-after", "x-umbra-version"]) },
      };
    } catch (error) {
      return { blocked: String(error) };
    }
  })()`);
}

describe("a web page on another origin, in Chrome", () => {
  let page: Server;
  let pageOrigin: string;
  let browser: ChromeBrowser;
  const servers: ModuleApiServer[] = [];

  beforeAll(async () => {
    expect(chromeVersion()).toMatch(/Chrom/);
    page = createServer((_request, response) => response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>page</title>"));
    pageOrigin = `http://127.0.0.1:${await listenOnRandomPort(page)}`;
    browser = await launchChrome();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    for (const server of servers) await server.close();
    await new Promise<void>((resolve) => (page === undefined ? resolve() : page.close(() => resolve())));
  }, 120_000);

  /** The origin of a listener given `corsOrigins` (none for undefined). */
  const listener = async (corsOrigins: CorsOrigins | undefined): Promise<string> => {
    const server = await listenModuleApi(moduleApi(), "127.0.0.1:0", corsOrigins === undefined ? {} : { corsOrigins });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  };

  it("reads a file by range with If-Match, If-None-Match and If-Range, a POST's answer and a binary query's where its origin is allowed; is blocked otherwise", async () => {
    const tab = await browser.open(`${pageOrigin}/`);
    // The page is loaded once its origin is the page server's.
    for (let tries = 0; ; tries += 1) {
      const origin = await tab.evaluate<string>("location.origin").catch(() => "");
      if (origin === pageOrigin) break;
      if (tries > 200) throw new Error(`the page did not load: ${origin}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const allowed = {
      file: {
        status: 206,
        bytes: [...BYTES.subarray(10, 20)],
        etag: '"v1"',
        "content-range": "bytes 10-19/100",
        "accept-ranges": "bytes",
        "x-umbra-height": "7",
        "x-umbra-version": UMBRADB_VERSION,
        // Not exposed: hidden from the page.
        "x-content-type-options": null,
      },
      unchanged: { status: 304, bytes: 0, etag: '"v1"', "x-umbra-height": "7" },
      replaced: { status: 200, bytes: 100, etag: '"v1"', "content-range": null },
      posted: { status: 200, body: { got: { a: 1 } }, version: UMBRADB_VERSION },
      queried: {
        status: 200,
        bytes: [3, 2, 1],
        "content-type": "application/octet-stream",
        etag: '"q1"',
        "x-umbra-height": "7",
        "x-umbra-version": UMBRADB_VERSION,
        "x-content-type-options": null,
      },
      refused: { status: 503, code: "not-ready", "retry-after": "2", "x-umbra-version": UMBRADB_VERSION },
    };
    expect(await read(tab, await listener([pageOrigin]))).toEqual(allowed);
    expect(await read(tab, await listener("*"))).toEqual(allowed);
    for (const corsOrigins of [["http://wallet.example"], undefined]) {
      const reading = await read(tab, await listener(corsOrigins));
      expect([corsOrigins, reading]).toEqual([corsOrigins, { blocked: "TypeError: Failed to fetch" }]);
    }
    await tab.close();
  }, 120_000);
});
