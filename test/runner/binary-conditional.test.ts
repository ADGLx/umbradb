import { Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import type { RequestHeaders } from "../../src/modules/declaration.js";
import { defineArea } from "../../src/modules/area.js";
import { type BinaryFile, binaryData, defineBinaryRoute } from "../../src/modules/route.js";
import { listenModuleApi } from "../../src/runner/api-socket.js";
import { type ApiResponse, ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";

/**
 * A binary route's conditional requests and ranges (`src/runner/route-binary.ts`) against what RFC 9110 gives: one row
 * per request, each header alone and combined, with the file's tag, a stale one and a weak one, a range inside the file
 * and one past its end, on a file under its route's answer limit and one over it.
 *
 * The module `m`, at committed height 7, serves the same 100 bytes (0 to 99) at three routes:
 * - `GET /m/file`, its `ETag` `"v1"`, under the default limit (1 MiB);
 * - `GET /m/limited`, its `ETag` `"v1"`, a limit of 40 bytes: the whole file is over it;
 * - `GET /m/untagged`, with no `ETag`, under the default limit.
 *
 * The rules each row checks (RFC 9110):
 * - §13.1.1: `If-Match` is compared strongly (a weak tag never passes); a failure is `412`.
 * - §13.1.2: `If-None-Match` is compared weakly (`W/"v1"` matches `"v1"`); a match on a `GET` is `304`, no body.
 * - §13.1.5: `If-Range` on a range: a tag that is not the file's (stale, weak, a date) has the range ignored, `200`.
 *   Without a range it is ignored.
 * - §13.2.1: a request that without its preconditions would answer neither `2xx` nor `412` (a `416`, a `429`) gets that
 *   answer, its preconditions ignored.
 * - §13.2.2: `If-Match`, then `If-None-Match`, then `If-Range`.
 * - §15.3.7: a `206` carries the `ETag` and `Cache-Control` a `200` would, and the `Content-Range` of the bytes it holds,
 *   which may be fewer than asked (a range over the route's limit is answered with its first 40 bytes).
 * - §15.4.5: a `304` carries the `ETag` and `Cache-Control` a `200` would.
 * - §15.5.17: a `416` carries `Content-Range: bytes *\/100`.
 */

const HASH = new Uint8Array(32).fill(0xab);
const SIZE = 100;
const BYTES = Uint8Array.from({ length: SIZE }, (_, index) => index);
const LIMIT = 40;
/** Module `m`'s routes' area, named as the module. */
const AREA = defineArea({ name: "m" });

/** The module API serving {@link BYTES} at `/m/file`, `/m/limited` and `/m/untagged`; `reads` records each read. */
function moduleApi(bytes: Uint8Array = BYTES, limits: { readonly limited?: number } = {}) {
  const reads: [string, number, number][] = [];
  const recorded = (route: string, file: BinaryFile): BinaryFile => ({
    ...file,
    read: async (start, end) => {
      reads.push([route, start, end]);
      return file.read(start, end);
    },
  });
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  const { registry } = registration;
  registry.binaryRoute(defineBinaryRoute({ area: AREA, name: "file", http: { method: "GET", path: "/file" }, input: z.object({}), handle: async () => recorded("file", binaryData(bytes, "application/octet-stream", "v1")) }));
  registry.binaryRoute(
    defineBinaryRoute({
      area: AREA,
      name: "limited",
      http: { method: "GET", path: "/limited" },
      input: z.object({}),
      maxAnswerBytes: limits.limited ?? LIMIT,
      handle: async () => recorded("limited", binaryData(bytes, "application/octet-stream", "v1")),
    }),
  );
  registry.binaryRoute(defineBinaryRoute({ area: AREA, name: "untagged", http: { method: "GET", path: "/untagged" }, input: z.object({}), handle: async () => recorded("untagged", binaryData(bytes, "application/octet-stream")) }));
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: HASH }] });
  const errors: unknown[] = [];
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 1_000, onError: (error) => void errors.push(error) });
  return { api, reads, errors };
}

const CURRENT = '"v1"';
const STALE = '"v0"';
const WEAK = 'W/"v1"';
const DATE = "Wed, 21 Oct 2015 07:28:00 GMT";

/** What a row expects: a file's bytes `[start, end)` (200 or 206), no body (304), or an error's code. */
type Expected =
  | { readonly status: 200 }
  | { readonly status: 206; readonly start: number; readonly end: number }
  | { readonly status: 304 }
  | { readonly status: 412 | 416 | 429; readonly code: string };

interface Row {
  readonly about: string;
  readonly route?: "file" | "limited" | "untagged";
  readonly headers?: RequestHeaders;
  readonly query?: Record<string, string>;
  readonly expected: Expected;
}

const OK: Expected = { status: 200 };
const part = (start: number, end: number): Expected => ({ status: 206, start, end });
const NOT_MODIFIED: Expected = { status: 304 };
const FAILED: Expected = { status: 412, code: "precondition-failed" };
const PAST_END: Expected = { status: 416, code: "range-not-satisfiable" };
const TOO_LARGE: Expected = { status: 429, code: "answer-too-large" };

/** The requests, each with the answer RFC 9110 gives. */
const ROWS: readonly Row[] = [
  // No precondition.
  { about: "no header: the whole file", expected: OK },
  { about: "a range: its bytes (§14.2)", headers: { range: "bytes=10-19" }, expected: part(10, 20) },
  { about: "a range past the end: 416 (§15.5.17)", headers: { range: "bytes=100-" }, expected: PAST_END },
  { about: "a range by the parameter: its bytes", query: { range: "10-19" }, expected: part(10, 20) },
  { about: "over the limit, no range: 429", route: "limited", expected: TOO_LARGE },
  { about: "over the limit, a range under it: its bytes", route: "limited", headers: { range: "bytes=10-19" }, expected: part(10, 20) },
  { about: "over the limit, a range from 0 to the end: its first 40 bytes (§15.3.7)", route: "limited", headers: { range: "bytes=0-" }, expected: part(0, 40) },
  { about: "over the limit, a range from 70 to the end: the 30 bytes, all under the limit", route: "limited", headers: { range: "bytes=70-" }, expected: part(70, 100) },
  { about: "over the limit, the last 50 bytes: the first 40 of them", route: "limited", headers: { range: "bytes=-50" }, expected: part(50, 90) },
  { about: "over the limit, several ranges, answered whole: 429", route: "limited", headers: { range: "bytes=0-1,5-6" }, expected: TOO_LARGE },
  { about: "over the limit, a range past the end: 416", route: "limited", headers: { range: "bytes=100-" }, expected: PAST_END },

  // If-Match alone (§13.1.1).
  { about: "If-Match the file's tag: the file", headers: { ifMatch: CURRENT }, expected: OK },
  { about: "If-Match *: the file", headers: { ifMatch: "*" }, expected: OK },
  { about: "If-Match a stale tag: 412", headers: { ifMatch: STALE }, expected: FAILED },
  { about: "If-Match a weak tag: 412, compared strongly", headers: { ifMatch: WEAK }, expected: FAILED },
  { about: "If-Match unreadable: 412", headers: { ifMatch: "v1" }, expected: FAILED },
  { about: "a range, If-Match the file's tag: its bytes", headers: { range: "bytes=10-19", ifMatch: CURRENT }, expected: part(10, 20) },
  { about: "a range, If-Match a stale tag: 412", headers: { range: "bytes=10-19", ifMatch: STALE }, expected: FAILED },
  {
    about: "a range past the end, If-Match a stale tag: 416, not 412 (§13.2.1; user story 5, scenario 3)",
    headers: { range: "bytes=100-", ifMatch: STALE },
    expected: PAST_END,
  },
  { about: "over the limit, no range, If-Match a stale tag: 429, not 412 (§13.2.1)", route: "limited", headers: { ifMatch: STALE }, expected: TOO_LARGE },
  { about: "over the limit, a range from 0, If-Match a stale tag: 412", route: "limited", headers: { range: "bytes=0-", ifMatch: STALE }, expected: FAILED },
  { about: "over the limit, a range from 0, If-Match the file's tag: its first 40 bytes", route: "limited", headers: { range: "bytes=0-", ifMatch: CURRENT }, expected: part(0, 40) },

  // If-None-Match alone (§13.1.2).
  { about: "If-None-Match the file's tag: 304 (user story 5, scenario 1)", headers: { ifNoneMatch: CURRENT }, expected: NOT_MODIFIED },
  { about: "If-None-Match the file's tag, weak: 304, compared weakly", headers: { ifNoneMatch: WEAK }, expected: NOT_MODIFIED },
  { about: "If-None-Match a list holding the file's tag: 304", headers: { ifNoneMatch: `${STALE}, ${CURRENT}` }, expected: NOT_MODIFIED },
  { about: "If-None-Match *: 304", headers: { ifNoneMatch: "*" }, expected: NOT_MODIFIED },
  { about: "If-None-Match a stale tag: the file", headers: { ifNoneMatch: STALE }, expected: OK },
  { about: "If-None-Match unreadable: the file", headers: { ifNoneMatch: "v1" }, expected: OK },
  { about: "a range, If-None-Match the file's tag: 304", headers: { range: "bytes=10-19", ifNoneMatch: CURRENT }, expected: NOT_MODIFIED },
  { about: "a range, If-None-Match a stale tag: its bytes", headers: { range: "bytes=10-19", ifNoneMatch: STALE }, expected: part(10, 20) },
  { about: "a range past the end, If-None-Match the file's tag: 416 (§13.2.1)", headers: { range: "bytes=100-", ifNoneMatch: CURRENT }, expected: PAST_END },
  { about: "over the limit, no range, If-None-Match the file's tag: 429 (§13.2.1)", route: "limited", headers: { ifNoneMatch: CURRENT }, expected: TOO_LARGE },
  { about: "over the limit, a range from 0, If-None-Match the file's tag: 304", route: "limited", headers: { range: "bytes=0-", ifNoneMatch: CURRENT }, expected: NOT_MODIFIED },

  // If-Range alone (§13.1.5).
  { about: "If-Range the file's tag, no range: ignored, the file", headers: { ifRange: CURRENT }, expected: OK },
  { about: "If-Range a stale tag, no range: ignored, the file", headers: { ifRange: STALE }, expected: OK },
  { about: "a range, If-Range the file's tag: its bytes", headers: { range: "bytes=10-19", ifRange: CURRENT }, expected: part(10, 20) },
  { about: "a range, If-Range a stale tag: the range ignored, the file (user story 5, scenario 2)", headers: { range: "bytes=10-19", ifRange: STALE }, expected: OK },
  { about: "a range, If-Range a weak tag: the range ignored, the file", headers: { range: "bytes=10-19", ifRange: WEAK }, expected: OK },
  { about: "a range, If-Range a date: the range ignored, the file", headers: { range: "bytes=10-19", ifRange: DATE }, expected: OK },
  { about: "a range, If-Range two tags: the range ignored, the file", headers: { range: "bytes=10-19", ifRange: `${CURRENT}, ${CURRENT}` }, expected: OK },
  { about: "a range by the parameter, If-Range a stale tag: the range ignored, the file", query: { range: "10-19" }, headers: { ifRange: STALE }, expected: OK },
  { about: "a range past the end, If-Range a stale tag: 416 (§13.2.1)", headers: { range: "bytes=100-", ifRange: STALE }, expected: PAST_END },
  { about: "over the limit, a range from 0, If-Range the file's tag: its first 40 bytes", route: "limited", headers: { range: "bytes=0-", ifRange: CURRENT }, expected: part(0, 40) },
  { about: "over the limit, a range, If-Range a stale tag: the whole file, over the limit: 429", route: "limited", headers: { range: "bytes=10-19", ifRange: STALE }, expected: TOO_LARGE },

  // Combined: If-Match, then If-None-Match, then If-Range (§13.2.2).
  { about: "If-Match a stale tag, If-None-Match the file's tag: 412", headers: { ifMatch: STALE, ifNoneMatch: CURRENT }, expected: FAILED },
  { about: "If-Match the file's tag, If-None-Match the file's tag: 304", headers: { ifMatch: CURRENT, ifNoneMatch: CURRENT }, expected: NOT_MODIFIED },
  { about: "If-Match the file's tag, If-None-Match a stale tag: the file", headers: { ifMatch: CURRENT, ifNoneMatch: STALE }, expected: OK },
  { about: "a range, If-Match a stale tag, If-Range the file's tag: 412", headers: { range: "bytes=10-19", ifMatch: STALE, ifRange: CURRENT }, expected: FAILED },
  { about: "a range, If-None-Match the file's tag, If-Range a stale tag: 304", headers: { range: "bytes=10-19", ifNoneMatch: CURRENT, ifRange: STALE }, expected: NOT_MODIFIED },
  {
    about: "a range, If-Match the file's tag, If-None-Match a stale tag, If-Range the file's tag: its bytes",
    headers: { range: "bytes=10-19", ifMatch: CURRENT, ifNoneMatch: STALE, ifRange: CURRENT },
    expected: part(10, 20),
  },
  {
    about: "a range, If-Match the file's tag, If-None-Match a stale tag, If-Range a stale tag: the file",
    headers: { range: "bytes=10-19", ifMatch: CURRENT, ifNoneMatch: STALE, ifRange: STALE },
    expected: OK,
  },
  {
    about: "a range past the end, If-Match a stale tag, If-None-Match the file's tag, If-Range a stale tag: 416",
    headers: { range: "bytes=100-", ifMatch: STALE, ifNoneMatch: CURRENT, ifRange: STALE },
    expected: PAST_END,
  },
  { about: "over the limit, no range, If-Match a stale tag, If-None-Match the file's tag: 429", route: "limited", headers: { ifMatch: STALE, ifNoneMatch: CURRENT }, expected: TOO_LARGE },

  // A file with no ETag: no tag passes If-Match or If-Range, or matches If-None-Match; * does.
  { about: "no ETag, If-Match a tag: 412", route: "untagged", headers: { ifMatch: CURRENT }, expected: FAILED },
  { about: "no ETag, If-Match *: the file", route: "untagged", headers: { ifMatch: "*" }, expected: OK },
  { about: "no ETag, If-None-Match a tag: the file", route: "untagged", headers: { ifNoneMatch: CURRENT }, expected: OK },
  { about: "no ETag, If-None-Match *: 304", route: "untagged", headers: { ifNoneMatch: "*" }, expected: NOT_MODIFIED },
  { about: "no ETag, a range, If-Range a tag: the range ignored, the file", route: "untagged", headers: { range: "bytes=10-19", ifRange: CURRENT }, expected: OK },
];

/** The headers every answer of the route carries: the chain-data view and those that keep a browser from running it. */
const EVERY_ANSWER = { "cache-control": "no-store", "x-content-type-options": "nosniff", "X-Umbra-View": "finalized", "X-Umbra-Height": "7", "X-Umbra-Hash": `0x${"ab".repeat(32)}` };

/** What the module API answered, as the row checks it. */
function checked(response: ApiResponse, route: string) {
  const { headers } = response;
  const tagged = route !== "untagged";
  const etag = response.status === 429 || !tagged ? undefined : CURRENT;
  return {
    status: response.status,
    every: Object.fromEntries(Object.keys(EVERY_ANSWER).map((name) => [name, headers[name]])),
    etag: headers.etag,
    expectedEtag: etag,
    contentRange: headers["content-range"],
    contentType: headers["content-type"],
    body: response.body,
  };
}

describe("a binary route's conditional requests and ranges, as RFC 9110 gives them", () => {
  it.each(ROWS.map((row) => [row.about, row] as const))("%s", async (_about, row) => {
    const route = row.route ?? "file";
    const { api, reads, errors } = moduleApi();
    const response = await api.answer({ method: "GET", path: `/m/${route}`, query: Object.entries(row.query ?? {}), headers: row.headers ?? {} });
    const got = checked(response, route);
    const { expected } = row;
    expect(got.status).toBe(expected.status);
    expect(got.every).toEqual(EVERY_ANSWER);
    expect(got.etag).toBe(got.expectedEtag);
    switch (expected.status) {
      case 200:
        expect([got.contentType, got.contentRange, response.body]).toEqual(["application/octet-stream", undefined, BYTES]);
        expect(reads).toEqual([[route, 0, SIZE]]);
        break;
      case 206:
        expect([got.contentType, got.contentRange, response.body]).toEqual([
          "application/octet-stream",
          `bytes ${expected.start}-${expected.end - 1}/${SIZE}`,
          BYTES.subarray(expected.start, expected.end),
        ]);
        // Only the bytes sent are read.
        expect(reads).toEqual([[route, expected.start, expected.end]]);
        break;
      case 304:
        expect([got.contentType, got.contentRange, response.body]).toEqual([undefined, undefined, ""]);
        expect(reads).toEqual([]);
        break;
      default:
        expect(JSON.parse(response.body as string).error.code).toBe(expected.code);
        expect(got.contentRange).toBe(expected.status === 416 ? `bytes */${SIZE}` : undefined);
        expect(reads).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
});

/** What the listener on `port` writes back to `text` until it closes the connection. */
async function rawExchange(port: number, text: string): Promise<string> {
  return new Promise<string>((resolve) => {
    const socket = new Socket();
    let received = "";
    socket.on("data", (chunk) => (received += String(chunk)));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(received));
    socket.connect(port, "127.0.0.1", () => socket.write(text));
  });
}

describe("a binary route's conditional requests over the listener", () => {
  it("a 304 has no body, no Content-Length and no Content-Type, and the headers a 200 has", async () => {
    const server = await listenModuleApi(moduleApi().api, "127.0.0.1:0");
    try {
      const answer = await rawExchange(server.port, ["GET /m/file HTTP/1.1", "Host: umbra.example", `If-None-Match: ${CURRENT}`, "Connection: close", "", ""].join("\r\n"));
      const [head, body] = answer.split("\r\n\r\n");
      const lines = (head as string).split("\r\n");
      expect([lines[0], body]).toEqual(["HTTP/1.1 304 Not Modified", ""]);
      const names = lines.slice(1).map((line) => line.slice(0, line.indexOf(":")).toLowerCase());
      expect(names).toEqual(expect.arrayContaining(["etag", "cache-control", "x-umbra-height", "x-umbra-version"]));
      for (const absent of ["content-length", "content-type", "transfer-encoding", "content-range"]) expect(names).not.toContain(absent);
      expect(lines).toContain(`etag: ${CURRENT}`);
    } finally {
      await server.close();
    }
  });

  it("a 20 MB file read as bytes=0- under an 8 MiB limit comes in three answers, which together are the file", async () => {
    const file = new Uint8Array(randomBytes(20_000_000));
    const max = 8 * 1_048_576;
    const server = await listenModuleApi(moduleApi(file, { limited: max }).api, "127.0.0.1:0");
    try {
      const parts: Uint8Array[] = [];
      const ranges: string[] = [];
      let next = 0;
      for (;;) {
        const response = await fetch(`http://127.0.0.1:${server.port}/m/limited`, { headers: { Range: `bytes=${next}-` } });
        if (response.status === 416) {
          // Nothing past the bytes held: the file's size is the count held.
          expect(response.headers.get("content-range")).toBe(`bytes */${file.byteLength}`);
          await response.arrayBuffer();
          break;
        }
        expect(response.status).toBe(206);
        const range = response.headers.get("content-range") as string;
        ranges.push(range);
        const [, first, last, size] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range) as RegExpExecArray;
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect([Number(first), bytes.byteLength, Number(size)]).toEqual([next, Number(last) - Number(first) + 1, file.byteLength]);
        parts.push(bytes);
        next = Number(last) + 1;
      }
      expect(ranges).toEqual([`bytes 0-${max - 1}/20000000`, `bytes ${max}-${2 * max - 1}/20000000`, `bytes ${2 * max}-19999999/20000000`]);
      expect(Buffer.concat(parts).equals(Buffer.from(file))).toBe(true);
    } finally {
      await server.close();
    }
  });
});
