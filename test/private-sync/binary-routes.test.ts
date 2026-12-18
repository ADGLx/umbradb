import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import { defineArea } from "../../src/modules/area.js";
import { binaryData, defineBinaryQueryRoute, defineBinaryRoute } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { readVector, type Side, send, writeVector } from "./http-vectors.js";

/**
 * The client document `docs/private-sync/common/binary-routes.md` and its vectors, `./vectors/binary-routes/*.txt`:
 * each vector is one HTTP/1.1 exchange as a client sees it. The test sends each vector's request, byte for byte, to
 * UmbraDB's listener serving the test module `demo`, and checks that the answer is the vector's: its status line,
 * every header in order (but `Date` and `X-Umbra-Version`, which change with the time and the build) and its body.
 *
 * The module `demo`, at committed height 7:
 * - `GET /demo/file/:name`: a file route; `commitments` is 72 bytes (two entries of 36 bytes: 0x00 to 0x47), its ETag
 *   the SHA-256 of those bytes in hex;
 * - `POST /demo/:height/query/:name`: a query route with a limit of 4,300,000 bytes, answering the SHA-256 of the body
 *   it was sent.
 *
 * Vector format (also in the document; read and written by `./http-vectors.ts`): a `#` line saying what it shows;
 * `REQUEST`, the request's head as sent (lines end with CRLF on the wire), an empty line, `BODY <n>` and the body in
 * hex, 36 bytes a line, or `BODY <n> text` and the body on one line for a JSON body; `RESPONSE`, the same for the
 * answer, its body after any chunked coding is undone. `UMBRADB_WRITE_VECTORS=1` writes the vectors from
 * the answers instead of reading them (for a change of the routes' answers, reviewed in the diff).
 */

const VECTORS = path.join(path.dirname(fileURLToPath(import.meta.url)), "vectors", "binary-routes");
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";

const FILE = Uint8Array.from({ length: 72 }, (_, index) => index);
const ETAG = createHash("sha256").update(FILE).digest("hex");
const sha256 = (bytes: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(bytes).digest());

function demoApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("demo");
  const area = defineArea({ name: "demo" });
  registration.registry.binaryRoute(
    defineBinaryRoute({
      area,
      name: "file",
      input: z.object({ name: z.enum(["commitments"]) }),
      http: { method: "GET", path: "/file/:name" },
      handle: async () => binaryData(FILE, "application/octet-stream", ETAG),
    }),
  );
  registration.registry.binaryQueryRoute(
    defineBinaryQueryRoute({
      area,
      name: "query",
      input: z.object({ height: z.int().min(0), name: z.enum(["commitments"]) }),
      http: { method: "POST", path: "/:height/query/:name" },
      maxRequestBytes: 4_300_000,
      handle: async (_input, body) => binaryData(sha256(body), "application/octet-stream"),
    }),
  );
  registration.registry.binaryQueryRoute(
    defineBinaryQueryRoute({
      area,
      name: "short",
      input: z.object({ height: z.int().min(0) }),
      http: { method: "POST", path: "/:height/short-query" },
      maxRequestBytes: 16,
      handle: async (_input, body) => binaryData(sha256(body), "application/octet-stream"),
    }),
  );
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000 });
}

/** The exchanges the vectors hold, by file name: what each shows and its request. */
const REQUESTS: Readonly<Record<string, { about: string; request: Side }>> = {
  "file-range.txt": {
    about: "A file route: the second 36-byte entry, by Range, only while the file is the one If-Match names (206).",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example", "Range: bytes=36-71", `If-Match: "${ETAG}"`], body: new Uint8Array(0) },
  },
  "file-range-parameters.txt": {
    about: "The same read with the range and ifMatch parameters in place of the headers: bytes= and the quotes may be left out (206).",
    request: { head: [`GET /demo/file/commitments?range=36-&ifMatch=${ETAG} HTTP/1.1`, "Host: umbradb.example"], body: new Uint8Array(0) },
  },
  "file-whole.txt": {
    about: "A file route without a range: the whole file (200), sent chunked, with its ETag.",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example"], body: new Uint8Array(0) },
  },
  "file-moved-on.txt": {
    about: "A read whose If-Match names a version the file no longer is: 412, nothing of the file, the current ETag.",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example", "Range: bytes=36-71", `If-Match: "${"0".repeat(64)}"`], body: new Uint8Array(0) },
  },
  "file-past-end.txt": {
    about: "A range none of whose bytes exist: 416, Content-Range giving the file's size.",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example", "Range: bytes=72-"], body: new Uint8Array(0) },
  },
  "query.txt": {
    about: "A query route: a POST of bytes, answered with bytes (here the SHA-256 of the body) and their length (200).",
    request: {
      head: ["POST /demo/7/query/commitments HTTP/1.1", "Host: umbradb.example", "Content-Type: application/octet-stream", "Content-Length: 8"],
      body: Uint8Array.of(0x00, 0x01, 0x02, 0x03, 0xfc, 0xfd, 0xfe, 0xff),
    },
  },
  "query-too-large.txt": {
    about: "A query one byte over its route's limit (16 bytes here): 413, the route never called, then the connection closes.",
    request: {
      head: ["POST /demo/7/short-query HTTP/1.1", "Host: umbradb.example", "Content-Type: application/octet-stream", "Content-Length: 17"],
      body: Uint8Array.from({ length: 17 }, (_, index) => index),
    },
  },
};

let server: ModuleApiServer;
beforeAll(async () => {
  server = await listenModuleApi(demoApi(), "127.0.0.1:0");
});
afterAll(async () => {
  await server?.close();
});

describe("the binary routes' client document and its vectors", () => {
  it("has a vector for each exchange, and no other file", () => {
    if (WRITE) return;
    expect(readdirSync(VECTORS).sort()).toEqual(Object.keys(REQUESTS).sort());
  });

  it.each(Object.keys(REQUESTS))("%s: the listener answers the vector's request with the vector's answer", async (name) => {
    const { about, request } = REQUESTS[name] as (typeof REQUESTS)[string];
    if (WRITE) writeFileSync(path.join(VECTORS, name), writeVector({ about, request, response: await send(server.port, request) }));
    const vector = readVector(readFileSync(path.join(VECTORS, name), "utf8"));
    expect([vector.about, vector.request.head, [...vector.request.body]]).toEqual([about, request.head, [...request.body]]);
    const answer = await send(server.port, vector.request);
    expect(answer.head).toEqual(vector.response.head);
    expect(Buffer.from(answer.body).toString("hex")).toBe(Buffer.from(vector.response.body).toString("hex"));
  });

  it("states what the vectors show: the 36-byte entry, the file's ETag, the query's SHA-256", () => {
    if (WRITE) return;
    const range = readVector(readFileSync(path.join(VECTORS, "file-range.txt"), "utf8"));
    expect([...range.response.body]).toEqual([...FILE.subarray(36, 72)]);
    expect(range.response.head).toContain(`etag: "${ETAG}"`);
    const query = readVector(readFileSync(path.join(VECTORS, "query.txt"), "utf8"));
    expect([...query.response.body]).toEqual([...sha256(query.request.body)]);
  });

  it("is what the document shows: each vector file is linked from it", () => {
    const document = readFileSync(path.join(VECTORS, "..", "..", "..", "..", "docs", "private-sync", "common", "binary-routes.md"), "utf8");
    for (const name of Object.keys(REQUESTS)) expect(document).toContain(`vectors/binary-routes/${name}`);
  });
});
