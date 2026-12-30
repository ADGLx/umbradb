import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import type { ApiRegistry, RequestHeaders } from "../../src/modules/declaration.js";
import { defineArea } from "../../src/modules/area.js";
import {
  afterRead,
  type BinaryFile,
  type BinaryRoute,
  binaryData,
  defineBinaryQueryRoute,
  defineBinaryRoute,
  defineRoute,
  type KnownFile,
  RouteError,
} from "../../src/modules/route.js";
import { type ApiResponse, ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";

/**
 * What a binary route answers beside a file's plain bytes (`src/runner/route-binary.ts`), over a stand-in database at
 * height 7: a file's own headers, its gzip form for a client that takes it, JSON for an input that asks for it, and a
 * file finished once the read ended, with what is known of it before.
 */

const AREA = defineArea({ name: "m" });
const BYTES = Uint8Array.from({ length: 5_000 }, (_, index) => index % 7);
const CHAIN = { "X-Umbra-View": "finalized", "X-Umbra-Height": "7", "X-Umbra-Hash": `0x${"ab".repeat(32)}` };
const Format = z.strictObject({ format: z.enum(["json"]).optional() });
const Json = z.strictObject({ size: z.int() });

/** The module API over `register`'s registrations of module `m`; `seen` says whether a read is open and what was reported. */
function standIn(register: (api: ApiRegistry) => void) {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  register(registration.registry);
  registration.close();
  routes.check();
  const seen = { open: false, errors: [] as unknown[] };
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const api = new ModuleApi(routes, {
    db: {
      async read(body) {
        seen.open = true;
        try {
          return await body(read);
        } finally {
          seen.open = false;
        }
      },
    },
    timeoutMs: 1_000,
    onError: (error) => void seen.errors.push(error),
  });
  return { api, seen };
}

type Handle = BinaryRoute<typeof Format, typeof Json>["handle"];
type Settings = Partial<Pick<BinaryRoute<typeof Format, typeof Json>, "gzip" | "json" | "maxAnswerBytes">>;

/** `GET /m/file` answering `handle`'s, with `settings`: what asks for it with some headers and parameters. */
function served(handle: Handle, settings: Settings = {}) {
  const { api, seen } = standIn((registry) =>
    registry.binaryRoute(defineBinaryRoute({ area: AREA, name: "file", http: { method: "GET", path: "/file" }, input: Format, ...settings, handle })),
  );
  const ask = (headers: RequestHeaders = {}, query: Record<string, string> = {}): Promise<ApiResponse> =>
    api.answer({ method: "GET", path: "/m/file", headers, query: Object.entries(query) });
  return { ask, seen };
}

const codeOf = (response: ApiResponse) => [response.status, JSON.parse(response.body as string).error.code];
/** `response`'s headers with the names in lower case. */
const lower = (response: ApiResponse) => Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]));

describe("a file's own headers", () => {
  const headers = { "X-Umbra-State-Height": "5", "X-Colour": "blue" };

  it("are on every answer the file is given with, and on none that refuses before it", async () => {
    const { ask } = served(async () => ({ ...binaryData(BYTES, "image/png", "v1"), headers }));
    const answers = [
      await ask(),
      await ask({ range: "bytes=0-9" }),
      await ask({ ifNoneMatch: '"v1"' }),
      await ask({ ifMatch: '"v0"' }),
      await ask({ range: "bytes=9999-" }),
    ];
    expect(answers.map(({ status }) => status)).toEqual([200, 206, 304, 412, 416]);
    for (const answer of answers) expect(answer.headers).toMatchObject({ ...headers, ...CHAIN, etag: '"v1"' });
    // A route that has one form does not vary by Accept-Encoding.
    expect(lower(answers[0]!)).not.toHaveProperty("vary");
    const refused = await ask({}, { format: "png" });
    expect(refused.status).toBe(400);
    expect(refused.headers).not.toHaveProperty("X-Colour");
  });

  it("are on a binary query route's answer", async () => {
    const { api } = standIn((registry) =>
      registry.binaryQueryRoute(
        defineBinaryQueryRoute({ area: AREA, name: "ask", http: { method: "POST", path: "/ask" }, input: z.object({}), handle: async (_input, body) => ({ ...binaryData(body, "image/png", "q1"), headers }) }),
      ),
    );
    const answer = await api.answer({ method: "POST", path: "/m/ask", body: Uint8Array.of(1, 2) });
    expect(answer).toMatchObject({ status: 200, body: Uint8Array.of(1, 2), headers: { ...headers, ...CHAIN, etag: '"q1"', "content-length": "2" } });
  });

  it.each([
    ["a name HTTP cannot carry", { "X Colour": "blue" }],
    ["a value HTTP cannot carry", { "X-Colour": "blue\r\nX-Other: 1" }],
    ["a value that is not text", { "X-Colour": 5 }],
    ["one name in two letter cases", { "X-Colour": "blue", "x-colour": "red" }],
    ["one the core writes for every answer", { "Cache-Control": "public" }],
    ["one the core writes for this answer", { "X-Umbra-Height": "8" }],
    ["Vary", { Vary: "X-Colour" }],
    ["one that changes how the answer is carried", { "Content-Encoding": "br" }],
    ["__proto__", JSON.parse('{"__proto__":"x"}')],
    ["no plain object", ["X-Colour"]],
  ])("%s is a bug in the module, answered 500 and reported", async (_about, bad) => {
    const { ask, seen } = served(async () => ({ ...binaryData(BYTES, "image/png"), headers: bad as Record<string, string> }));
    expect(codeOf(await ask())).toEqual([500, "internal-error"]);
    expect(seen.errors).toEqual([expect.objectContaining({ message: expect.stringMatching(/^a file's headers /) })]);
  });
});

describe("a route that declares gzip", () => {
  /** The file as the handler gives it: compressed where the context says it may be, unless `never`. */
  const handle = (offered: boolean[], never = false): Handle => async (_input, { gzip }) => {
    offered.push(gzip);
    return gzip && !never ? { ...binaryData(gzipSync(BYTES), "image/png", "v1"), encoding: "gzip" } : binaryData(BYTES, "image/png", "v1");
  };

  it("answers the compressed bytes to a client that takes them, named as such, and the plain ones to another", async () => {
    const offered: boolean[] = [];
    const { ask } = served(handle(offered), { gzip: true });
    const zipped = await ask({ acceptEncoding: "gzip, deflate" });
    expect(zipped).toMatchObject({ status: 200, headers: { "content-type": "image/png", "content-encoding": "gzip", etag: '"v1-gzip"', vary: "Accept-Encoding", ...CHAIN } });
    expect(new Uint8Array(gunzipSync(zipped.body as Uint8Array))).toEqual(BYTES);
    for (const headers of [{}, { acceptEncoding: "br" }]) {
      const plain = await ask(headers);
      expect(plain).toMatchObject({ status: 200, body: BYTES, headers: { etag: '"v1"', vary: "Accept-Encoding" } });
      expect(lower(plain)).not.toHaveProperty("content-encoding");
    }
    expect(offered).toEqual([true, false, false]);
  });

  it("answers ranges, and requests with an If-Match, from the plain bytes under their own ETag", async () => {
    const offered: boolean[] = [];
    const { ask } = served(handle(offered), { gzip: true });
    const acceptEncoding = "gzip";
    for (const answer of [
      await ask({ acceptEncoding, range: "bytes=10-19" }),
      await ask({ acceptEncoding }, { range: "10-19" }),
      await ask({ acceptEncoding, range: "bytes=10-19", ifRange: '"v1"' }),
      await ask({ acceptEncoding, range: "bytes=10-19", ifMatch: '"v1"' }),
    ]) {
      expect(answer).toMatchObject({ status: 206, body: BYTES.subarray(10, 20), headers: { "content-range": "bytes 10-19/5000", etag: '"v1"', vary: "Accept-Encoding" } });
      expect(lower(answer)).not.toHaveProperty("content-encoding");
    }
    expect(await ask({ acceptEncoding, ifMatch: '"v1"' })).toMatchObject({ status: 200, body: BYTES, headers: { etag: '"v1"' } });
    // The compressed form's tag names other bytes: its holder cannot continue it with a part of the plain ones.
    expect(await ask({ acceptEncoding, range: "bytes=10-19", ifRange: '"v1-gzip"' })).toMatchObject({ status: 200, body: BYTES });
    expect((await ask({ acceptEncoding, ifMatch: '"v1-gzip"' })).status).toBe(412);
    expect(offered).not.toContain(true);
  });

  it("answers 304 to a client that holds either form, naming the one it holds", async () => {
    const { ask } = served(handle([]), { gzip: true });
    for (const [ifNoneMatch, acceptEncoding, etag] of [
      ['"v1"', "identity", '"v1"'],
      ['"v1"', "gzip", '"v1"'],
      ['"v1-gzip"', "gzip", '"v1-gzip"'],
      ['"v1-gzip"', "identity", '"v1-gzip"'],
      ['"v0", W/"v1-gzip"', "gzip", '"v1-gzip"'],
      ['"v1", "v1-gzip"', "gzip", '"v1-gzip"'],
    ] as const) {
      const answer = await ask({ ifNoneMatch, acceptEncoding });
      expect([ifNoneMatch, acceptEncoding, answer.status, answer.headers.etag, answer.headers.vary]).toEqual([ifNoneMatch, acceptEncoding, 304, etag, "Accept-Encoding"]);
      expect(lower(answer)).not.toHaveProperty("content-encoding");
      expect(lower(answer)).not.toHaveProperty("content-type");
    }
    expect((await ask({ ifNoneMatch: '"v0"', acceptEncoding: "gzip" })).status).toBe(200);
  });

  it("lets its handler give the plain bytes to a client that takes gzip", async () => {
    const { ask } = served(handle([], true), { gzip: true });
    const answer = await ask({ acceptEncoding: "gzip" });
    expect(answer).toMatchObject({ status: 200, body: BYTES, headers: { etag: '"v1"', vary: "Accept-Encoding" } });
  });

  it("is a bug where a handler compresses what was not to be, and a route's gzip that is no boolean is refused", async () => {
    const compressed = async () => ({ ...binaryData(gzipSync(BYTES), "image/png"), encoding: "gzip" as const });
    for (const [settings, headers] of [[{ gzip: true }, {}], [{ gzip: true }, { acceptEncoding: "gzip", range: "bytes=0-1" }], [{}, { acceptEncoding: "gzip" }]] as const) {
      const { ask, seen } = served(compressed, settings);
      expect(codeOf(await ask(headers))).toEqual([500, "internal-error"]);
      expect((seen.errors[0] as Error).message).toContain("whose encoding is gzip, which its context did not ask for");
    }
    expect(() => served(compressed, { gzip: "yes" as never })).toThrow("whose gzip is not a boolean");
  });
});

describe("a route that declares json", () => {
  const handle: Handle = async ({ format }) => (format === "json" ? { json: { size: BYTES.length } } : binaryData(BYTES, "image/png", "v1"));

  it("answers JSON where its handler does, exactly as a JSON route, and bytes otherwise", async () => {
    const { api } = standIn((registry) => {
      registry.binaryRoute(defineBinaryRoute({ area: AREA, name: "file", http: { method: "GET", path: "/file" }, input: Format, gzip: true, json: Json, handle }));
      registry.route(defineRoute({ area: AREA, name: "route", http: { method: "GET", path: "/route" }, input: Format, output: Json, handle: async () => ({ size: BYTES.length }) }));
    });
    const query: [string, string][] = [["format", "json"]];
    const direct = await api.answer({ method: "GET", path: "/m/route", query });
    expect(direct).toMatchObject({ status: 200, body: '{"size":5000}' });
    // A range, a precondition and an Accept-Encoding are about the file, not the JSON.
    for (const headers of [{}, { acceptEncoding: "gzip", range: "bytes=0-1", ifNoneMatch: "*" }]) {
      expect(await api.answer({ method: "GET", path: "/m/file", query, headers })).toEqual(direct);
    }
    expect(await api.answer({ method: "GET", path: "/m/file" })).toMatchObject({ status: 200, body: BYTES });
  });

  it("is a bug where the schema refuses the value, or where the route declares none; a schema JSON cannot carry is refused", async () => {
    const wrong = served(async () => ({ json: { size: "large" } }) as never, { json: Json });
    expect(codeOf(await wrong.ask())).toEqual([500, "internal-error"]);
    expect((wrong.seen.errors[0] as Error).message).toContain("built an answer its output schema refuses");
    const undeclared = served(async () => ({ json: { size: 1 } }));
    expect(codeOf(await undeclared.ask())).toEqual([500, "internal-error"]);
    expect((undeclared.seen.errors[0] as Error).message).toContain("declares no json schema");
    expect(() => served(handle, { json: z.date() as never })).toThrow(TypeError);
    expect(() => served(handle, { json: {} as never })).toThrow("whose json is not a zod schema");
  });
});

describe("a file finished once the read ended", () => {
  const known: KnownFile = { etag: "v1", headers: { "X-Colour": "blue" } };
  const file: BinaryFile = { ...binaryData(BYTES, "image/png"), ...known };

  it("is answered as one given at once: whole, by range, compressed, refused; its bytes are read after the read too", async () => {
    const openInRead: boolean[] = [];
    const give = (gzip: boolean): BinaryFile => (gzip ? { ...file, ...binaryData(gzipSync(BYTES), "image/png"), ...known, encoding: "gzip" } : file);
    const direct = served(async (_input, { gzip }) => give(gzip), { gzip: true });
    const after = served(
      async (_input, { gzip }) =>
        afterRead(async (signal) => {
          expect(signal.aborted).toBe(false);
          const given = give(gzip);
          return { ...given, read: (start: number, end: number) => (openInRead.push(after.seen.open), given.read(start, end)) };
        }, known),
      { gzip: true },
    );
    for (const headers of [{}, { range: "bytes=1-5" }, { acceptEncoding: "gzip" }, { ifNoneMatch: '"v1"' }, { ifMatch: '"v0"' }, { range: "bytes=9999-" }]) {
      expect(await after.ask(headers)).toEqual(await direct.ask(headers));
    }
    expect(openInRead).toEqual([false, false, false]);
    expect(after.seen.errors).toEqual([]);
  });

  it("is not finished for a client that holds it, when what is known names it", async () => {
    let finished = 0;
    const handle = (given?: KnownFile): Handle => async () => afterRead(async () => (finished++, file), given);
    const { ask } = served(handle(known), { gzip: true, maxAnswerBytes: 10 });
    for (const ifNoneMatch of ['"v1"', '"v1-gzip"', "*"]) {
      expect(await ask({ ifNoneMatch, acceptEncoding: "gzip" })).toMatchObject({ status: 304, headers: { ...CHAIN, "X-Colour": "blue", vary: "Accept-Encoding" } });
    }
    expect(finished).toBe(0);
    // Another version, a part, or an If-Match: the file itself is needed. So it is where nothing is known.
    expect(codeOf(await ask({ ifNoneMatch: '"v0"' }))).toEqual([429, "answer-too-large"]);
    expect((await ask({ ifNoneMatch: '"v1"', range: "bytes=0-1" })).status).toBe(304);
    expect((await served(handle()).ask({ ifNoneMatch: '"v1"' })).status).toBe(304);
    expect(finished).toBe(3);
  });

  it("may be JSON, and a RouteError of finish is the route's refusal", async () => {
    const { ask } = served(
      async ({ format }) =>
        afterRead(async () => {
          if (format === "json") return { json: { size: 1 } };
          throw new RouteError("resource-exhausted", "too-much", "not this one");
        }),
      { json: Json },
    );
    expect(await ask({}, { format: "json" })).toMatchObject({ status: 200, body: '{"size":1}' });
    expect(codeOf(await ask())).toEqual([429, "too-much"]);
  });

  it("works on a binary query route, which gives its session back first", async () => {
    let openInFinish: boolean | undefined;
    const { api, seen } = standIn((registry) =>
      registry.binaryQueryRoute(
        defineBinaryQueryRoute({
          area: AREA,
          name: "ask",
          http: { method: "POST", path: "/ask" },
          input: z.object({}),
          handle: async (_input, body) =>
            afterRead(async () => {
              openInFinish = seen.open;
              return binaryData(body.slice().reverse(), "image/png");
            }),
        }),
      ),
    );
    expect(await api.answer({ method: "POST", path: "/m/ask", body: Uint8Array.of(1, 2) })).toMatchObject({ status: 200, body: Uint8Array.of(2, 1), headers: { "content-length": "2" } });
    expect(openInFinish).toBe(false);
  });

  it("is a bug when what is known of it is no tag or header", async () => {
    for (const bad of [{ etag: 'a"b' }, { etag: "v1", headers: { "X-Umbra-Height": "8" } }]) {
      const { ask, seen } = served(async () => afterRead(async () => file, bad));
      expect(codeOf(await ask({ ifNoneMatch: '"v1"' }))).toEqual([500, "internal-error"]);
      expect(seen.errors).toHaveLength(1);
    }
  });
});
