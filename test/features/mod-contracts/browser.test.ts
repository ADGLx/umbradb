import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadHandle } from "../../../src/db/api.js";
import { routesOf } from "../../../src/features/mod-contracts/routes.js";
import { SentStates } from "../../../src/features/mod-contracts/sent-states.js";
import { listenModuleApi, type ModuleApiServer } from "../../../src/runner/api-server.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import { listenOnRandomPort } from "../../../tools/tape/port.js";
import { type ChromeBrowser, launchChrome } from "../../browser/chrome.js";

/**
 * A web page in headless Chrome, on another origin, reads a contract's state from `GET /contracts/state`: the bytes,
 * which the browser asks for compressed and gives the page plain, every header the answer names the two blocks with, and
 * a 304 for the `ETag` it was given.
 */

const HASH = new Uint8Array(32).fill(0xab);
const KEY = new Uint8Array(32).fill(0x5c);
const STATE = Uint8Array.from({ length: 5_000 }, (_, index) => index % 50);
const hex = (bytes: Uint8Array) => `0x${Buffer.from(bytes).toString("hex")}`;

/** The module API with `getState` over a stand-in database at height 7, every block with one hash, and a state recorded at 5. */
function moduleApi(): ModuleApi {
  const sent = new SentStates(1_000_000, async () => STATE);
  const { getState } = routesOf({
    states: { locate: async () => ({ height: 5n, key: KEY, ledger: "v9" }), bytes: (ref, gzip, signal) => sent.bytes(ref, gzip, signal), fields: async () => [] },
    parametersAt: async () => null,
  });
  const routes = new ApiRoutes();
  routes.open("mod-contracts").registry.binaryRoute(getState);
  const read = Object.freeze({ height: 7n, query: async () => [{ hash: HASH, spec_version: 2_001_100 }] }) as unknown as ReadHandle;
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 1_000 });
}

describe("a web page that reads a contract's state, in Chrome", () => {
  let page: Server;
  let server: ModuleApiServer;
  let browser: ChromeBrowser;

  beforeAll(async () => {
    page = createServer((_request, response) => response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>page</title>"));
    const origin = `http://127.0.0.1:${await listenOnRandomPort(page)}`;
    server = await listenModuleApi(moduleApi(), "127.0.0.1:0", { corsOrigins: [origin] });
    browser = await launchChrome();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    await new Promise<void>((resolve) => page.close(() => resolve()));
  }, 120_000);

  it("reads the bytes, the blocks' headers and the ETag, and gets 304 for it", async () => {
    const pageOrigin = `http://127.0.0.1:${(page.address() as { port: number }).port}`;
    const tab = await browser.open(`${pageOrigin}/`);
    for (let tries = 0; (await tab.evaluate<string>("location.origin").catch(() => "")) !== pageOrigin; tries += 1) {
      if (tries > 200) throw new Error("the page did not load");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const url = JSON.stringify(`http://127.0.0.1:${server.port}/contracts/state?address=${hex(KEY)}`);
    const names = ["etag", ...["height", "hash", "version"].flatMap((name) => [`x-umbra-block-${name}`, `x-umbra-state-${name}`]), "x-umbra-height", "x-umbra-hash"];
    const reading = await tab.evaluate<{ status: number; bytes: number[]; headers: Record<string, string>; again: [number, number, string] }>(`(async () => {
      const answer = await fetch(${url});
      const headers = Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, answer.headers.get(name)]));
      const bytes = [...new Uint8Array(await answer.arrayBuffer())];
      const again = await fetch(${url}, { headers: { "If-None-Match": headers.etag } });
      return { status: answer.status, bytes, headers, again: [again.status, (await again.arrayBuffer()).byteLength, again.headers.get("x-umbra-state-height")] };
    })()`);
    expect(reading).toEqual({
      status: 200,
      bytes: [...STATE],
      headers: {
        // The compressed form's: Chrome asked for gzip, and gave the page the bytes plain.
        etag: `"${hex(KEY)}-gzip"`,
        "x-umbra-block-height": "7",
        "x-umbra-block-hash": hex(HASH),
        "x-umbra-block-version": "2001100",
        "x-umbra-state-height": "5",
        "x-umbra-state-hash": hex(HASH),
        "x-umbra-state-version": "2001100",
        "x-umbra-height": "7",
        "x-umbra-hash": hex(HASH),
      },
      again: [304, 0, "5"],
    });
    await tab.close();
  }, 120_000);
});
