import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import { defineArea } from "../../src/modules/area.js";
import type { ApiRegistry } from "../../src/modules/declaration.js";
import { type MiddlewareContext, type RouteMiddleware, waitForHeight } from "../../src/modules/middleware.js";
import { type BinaryFile, binaryData, defineBinaryQueryRoute, defineBinaryRoute, defineRoute, RouteError } from "../../src/modules/route.js";
import { moduleApiFetch } from "../../src/runner/api-session.js";
import { startModuleApi } from "../../src/runner/api-server.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { MAX_HELD, MAX_HELD_BYTES } from "../../src/runner/height-holds.js";
import { ApiRoutes, ModuleApi, RELEASED_WAIT_MS } from "../../src/runner/module-api.js";
import { ProcessContexts } from "../../src/runner/process-context.js";
import { TopicBus } from "../../src/runner/topic-bus.js";

/**
 * Route middleware (`src/modules/middleware.ts`) through the module API and UmbraDB's listener, over a stand-in
 * database whose committed height the test moves:
 * - what a middleware is given, on the three kinds of route, and the order they run in: before a read opens;
 * - what each outcome of a middleware answers, an input the schema refuses, and a list that is none;
 * - the height a module serves: the last committed one, or the one it gives;
 * - `waitForHeight`, on a height in the URL and in the body: held, answered once the height is committed, or at its
 *   limit; the two bounds; no read while held; a client that leaves; a close.
 *
 * The holds themselves, on fake timers: `./height-holds.test.ts`. Through the real process on PostgreSQL:
 * `./route-middleware.process.test.ts`.
 */

const AREA = defineArea({ name: "m" });
const HASH = new Uint8Array(32).fill(0xab);
const JSON_TYPE = { "content-type": "application/json" };

const servers: ModuleApiServer[] = [];
afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

/** A module API over `registrations` (one a module), its committed height at `height` until {@link World.commit}. */
interface World {
  readonly api: ModuleApi;
  /** Every failure reported. */
  readonly errors: unknown[];
  /** How many reads were opened, and how many are open. */
  readonly reads: { opened: number; open: number };
  commit(height: bigint): void;
  /** Serves it on a free port; the origin. */
  listen(): Promise<string>;
}

function world(
  registrations: Readonly<Record<string, (api: ApiRegistry) => void>>,
  options: { readonly height?: bigint | null; readonly nextHeightWaitMs?: number } = {},
): World {
  const routes = new ApiRoutes();
  for (const [module, register] of Object.entries(registrations)) {
    const registration = routes.open(module);
    register(registration.registry);
    registration.close();
  }
  routes.check();
  let height = options.height === undefined ? 8n : options.height;
  const topics = new TopicBus([], height);
  const errors: unknown[] = [];
  const reads = { opened: 0, open: 0 };
  const api = new ModuleApi(routes, {
    db: {
      async read(body) {
        reads.opened++;
        reads.open++;
        try {
          const read: ReadHandle = Object.freeze({ height, query: async () => [{ hash: HASH }] });
          return await body(read);
        } finally {
          reads.open--;
        }
      },
    },
    timeoutMs: 1_000,
    topics,
    onError: (error) => void errors.push(error),
    ...(options.nextHeightWaitMs === undefined ? {} : { nextHeightWaitMs: options.nextHeightWaitMs }),
  });
  return {
    api,
    errors,
    reads,
    commit(next) {
      height = next;
      topics.committed({ height: next, hash: `0x${"cd".repeat(32)}` } as never);
    },
    async listen() {
      const server = await listenModuleApi(api, "127.0.0.1:0");
      servers.push(server);
      return `http://127.0.0.1:${server.port}`;
    },
  };
}

/** A `GET` route whose handler answers the input's height and the height it read at, with `middleware`. */
const stateRoute = (middleware?: readonly RouteMiddleware<{ height: number }>[], handled?: () => void) =>
  defineRoute({
    area: AREA,
    name: "state",
    input: z.object({ height: z.int().min(0) }),
    output: z.strictObject({ asked: z.int(), read: z.string() }),
    http: { method: "GET", path: "/:height/state" },
    ...(middleware === undefined ? {} : { middleware }),
    async handle({ height }, context) {
      handled?.();
      if (BigInt(height) > context.height) throw new RouteError("unavailable", "height-ahead", "not yet", { http: { status: 409 } });
      return { asked: height, read: String(context.height) };
    },
  });

/** A `POST` route that takes its height in its body. */
const searchRoute = (middleware?: readonly RouteMiddleware<{ at: { height: bigint } }>[]) =>
  defineRoute({
    area: AREA,
    name: "search",
    input: z.object({ at: z.object({ height: z.string().transform((text) => BigInt(text)) }) }),
    output: z.strictObject({ asked: z.string(), read: z.string() }),
    http: { method: "POST", path: "/search" },
    ...(middleware === undefined ? {} : { middleware }),
    async handle({ at }, context) {
      if (at.height > context.height) throw new RouteError("unavailable", "height-ahead", "not yet", { http: { status: 409 } });
      return { asked: String(at.height), read: String(context.height) };
    },
  });

const post = (body: unknown): RequestInit => ({ method: "POST", headers: JSON_TYPE, body: JSON.stringify(body) });

/** Waits until `held` requests are held, 5 s at most. */
async function holding(api: ModuleApi, held: number): Promise<void> {
  const until = Date.now() + 5_000;
  while (api.held !== held) {
    if (Date.now() > until) throw new Error(`${api.held} requests are held, not ${held}`);
    await sleep(2);
  }
}

describe("what a middleware is given, and when it runs", () => {
  it("one frozen object with the input the handler gets, the route, the handler's headers, the signal and the two heights", async () => {
    const seen: MiddlewareContext[] = [];
    const inputs: unknown[] = [];
    const keep: RouteMiddleware = (context) => void seen.push(context);
    const file = (input: unknown): BinaryFile => {
      inputs.push(input);
      return binaryData(new Uint8Array([1, 2, 3]), "application/octet-stream", "tag");
    };
    const w = world({
      "mod-m": (api) => {
        api.route(
          defineRoute({
            area: AREA,
            name: "json",
            input: z.object({ height: z.int(), full: z.boolean().default(false) }),
            output: z.null(),
            http: { method: "GET", path: "/:height" },
            middleware: [keep],
            handle: async (input) => (inputs.push(input), null),
          }),
        );
        api.route(
          defineRoute({
            area: AREA,
            name: "posted",
            input: z.object({ list: z.array(z.int()) }),
            output: z.null(),
            http: { method: "POST", path: "/posted" },
            middleware: [keep],
            handle: async (input) => (inputs.push(input), null),
          }),
        );
        api.binaryRoute(
          defineBinaryRoute({ area: AREA, name: "file", input: z.object({ name: z.string() }), http: { method: "GET", path: "/file/:name" }, middleware: [keep], handle: async (input) => file(input) }),
        );
        api.binaryQueryRoute(
          defineBinaryQueryRoute({ area: AREA, name: "query", input: z.object({ height: z.int() }), http: { method: "POST", path: "/:height/query" }, middleware: [keep], handle: async (input) => file(input) }),
        );
      },
    });
    const origin = await w.listen();
    const sent = {
      json: await fetch(`${origin}/m/7?full=true`, { headers: { "If-None-Match": '"a"', Authorization: "x" } }),
      posted: await fetch(`${origin}/m/posted`, post({ list: [1, 2] })),
      // The core's own two parameters are no part of a binary route's input.
      file: await fetch(`${origin}/m/file/a?ifMatch=tag`, { headers: { Range: "bytes=0-1" } }),
      query: await fetch(`${origin}/m/7/query`, { method: "POST", body: new Uint8Array([9]) }),
    };
    expect(Object.values(sent).map((answer) => answer.status)).toEqual([200, 200, 206, 200]);
    expect(seen.map((context) => context.input)).toEqual([{ height: 7, full: true }, { list: [1, 2] }, { name: "a" }, { height: 7 }]);
    expect(inputs).toEqual(seen.map((context) => context.input));
    expect(seen.map((context) => context.route)).toEqual([
      { id: "m.json", module: "mod-m", method: "GET", path: "/m/:height" },
      { id: "m.posted", module: "mod-m", method: "POST", path: "/m/posted" },
      { id: "m.file", module: "mod-m", method: "GET", path: "/m/file/:name" },
      { id: "m.query", module: "mod-m", method: "POST", path: "/m/:height/query" },
    ]);
    // The Accept-Encoding is fetch's own.
    const fetched = { acceptEncoding: "gzip, deflate" };
    expect(seen.map((context) => context.headers)).toEqual([{ ...fetched, ifNoneMatch: '"a"' }, fetched, { acceptEncoding: "identity", range: "bytes=0-1" }, fetched]);
    for (const context of seen) {
      expect(Object.keys(context).sort()).toEqual(["headers", "input", "latestHeight", "route", "signal", "untilHeight"]);
      expect([Object.isFrozen(context), Object.isFrozen(context.route), Object.isFrozen(context.headers)]).toEqual([true, true, true]);
      expect([context.signal instanceof AbortSignal, context.latestHeight()]).toEqual([true, 8n]);
    }
  });

  it("runs them one after another in the route's order, before the read opens", async () => {
    const order: string[] = [];
    const step =
      (name: string, reads: () => number): RouteMiddleware =>
      async () => {
        order.push(`${name} starts, ${reads()} reads`);
        await sleep(5);
        order.push(`${name} ends`);
      };
    const w: World = world({ m: (api) => api.route(stateRoute([step("a", () => w.reads.opened), step("b", () => w.reads.opened)], () => order.push("the route"))) });
    expect((await w.api.answer({ method: "GET", path: "/m/8/state" })).status).toBe(200);
    expect(order).toEqual(["a starts, 0 reads", "a ends", "b starts, 0 reads", "b ends", "the route"]);
    expect(w.reads.opened).toBe(1);
  });

  it("gives a middleware a signal that is never aborted when the caller gives none", async () => {
    let signal: AbortSignal | undefined;
    const w = world({ m: (api) => api.route(stateRoute([(context) => void (signal = context.signal)])) });
    await w.api.answer({ method: "GET", path: "/m/8/state" });
    expect([signal instanceof AbortSignal, signal?.aborted]).toEqual([true, false]);
  });

  it("keeps the list as it was registered", async () => {
    const list: RouteMiddleware<{ height: number }>[] = [];
    const w = world({ m: (api) => api.route(stateRoute(list)) });
    list.push(() => {
      throw new RouteError("unavailable", "late", "added after the registration");
    });
    expect((await w.api.answer({ method: "GET", path: "/m/8/state" })).status).toBe(200);
  });
});

describe("what a middleware's outcome answers", () => {
  const refused = (error: () => unknown): RouteMiddleware => async () => {
    throw error();
  };

  it("an input the schema refuses runs none: the route answers its 400, as without middleware", async () => {
    const ran = vi.fn();
    const [plain, wrapped] = [world({ m: (api) => api.route(stateRoute()) }), world({ m: (api) => api.route(stateRoute([ran])) }, { nextHeightWaitMs: 10_000 })];
    for (const path of ["/m/x/state", "/m/-1/state"]) {
      const answer = await wrapped.api.answer({ method: "GET", path });
      expect(answer.status, path).toBe(400);
      expect(answer, path).toEqual(await plain.api.answer({ method: "GET", path }));
    }
    expect([ran.mock.calls.length, wrapped.errors.length]).toEqual([0, 0]);
  });

  it("a range or an ifMatch a binary route refuses runs none either: its 400 is answered at once", async () => {
    const ran = vi.fn();
    const file = (middleware: readonly RouteMiddleware[]) =>
      world({
        m: (api) =>
          api.binaryRoute(
            defineBinaryRoute({
              area: AREA,
              name: "file",
              input: z.object({ height: z.int() }),
              http: { method: "GET", path: "/:height/file" },
              middleware,
              handle: async () => binaryData(new Uint8Array(8), "application/octet-stream"),
            }),
          ),
      });
    const [plain, wrapped] = [file([]), file([ran])];
    const ask = (w: World, query: string, headers = {}) => w.api.answer({ method: "GET", path: "/m/9/file", query: new URLSearchParams(query), headers });
    for (const [query, headers] of [["range=abc", {}], ["ifMatch=%22a", {}], ["range=0-3", { range: "bytes=0-3" }]] as const) {
      const answer = await ask(wrapped, query, headers);
      expect(answer.status, query).toBe(400);
      expect(answer, query).toEqual(await ask(plain, query, headers));
    }
    expect([ran.mock.calls.length, wrapped.errors.length]).toEqual([0, 0]);
    // What the route takes goes through it.
    expect((await ask(wrapped, "range=0-3")).status).toBe(206);
    expect((await ask(wrapped, "", { range: "bytes=0-3" })).status).toBe(206);
    expect(ran.mock.calls.length).toBe(2);
  });

  it("a RouteError it throws is answered as a route's is, its hint included, with no height's headers and no read", async () => {
    const after = vi.fn();
    const hint = { http: { status: 429, headers: { "Retry-After": "3" }, body: { code: "slow-down" } } };
    const cases = [
      [() => new RouteError("resource-exhausted", "slow", "slow down"), 429, { error: { code: "slow", message: "slow down" } }, undefined],
      [() => new RouteError("resource-exhausted", "slow", "slow down", hint), 429, { code: "slow-down" }, "3"],
    ] as const;
    for (const [error, status, body, retry] of cases) {
      const w = world({ m: (api) => api.route(stateRoute([refused(error), after])) });
      const answer = await fetch(`${await w.listen()}/m/8/state`);
      expect([answer.status, await answer.json(), answer.headers.get("retry-after")]).toEqual([status, body, retry ?? null]);
      expect([answer.headers.get("x-umbra-height"), answer.headers.get("x-umbra-hash"), answer.headers.get("x-umbra-view")]).toEqual([null, null, null]);
      expect(answer.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect([w.reads.opened, w.errors.length]).toEqual([0, 0]);
    }
    expect(after).not.toHaveBeenCalled();
  });

  it("anything else it throws is a 500 with a fixed message, reported, and no read is opened", async () => {
    const unsendable = new RouteError("unavailable", "odd", "odd", { http: { status: 409, body: { value: undefined, bad: Number.NaN } } });
    for (const error of [new Error("secret"), "text", undefined, unsendable]) {
      const w = world({ m: (api) => api.route(stateRoute([refused(() => error)])) });
      const answer = await w.api.answer({ method: "GET", path: "/m/8/state" });
      expect(answer.status).toBe(500);
      expect(JSON.parse(answer.body as string)).toEqual({ error: { code: "internal-error", message: "the module API could not answer the request" } });
      expect([w.reads.opened, w.errors.length]).toEqual([0, 1]);
      if (error !== unsendable) expect(w.errors[0]).toBe(error);
    }
    // One that throws before it returns a promise.
    const w = world({
      m: (api) =>
        api.route(
          stateRoute([
            () => {
              throw new Error("at once");
            },
          ]),
        ),
    });
    expect((await w.api.answer({ method: "GET", path: "/m/8/state" })).status).toBe(500);
  });

  it("once its client left, nothing more runs and nothing is reported, whether it returned or threw", async () => {
    for (const ends of ["returns", "throws"] as const) {
      const handled = vi.fn();
      const second = vi.fn();
      const client = new AbortController();
      const first: RouteMiddleware = async () => {
        client.abort();
        if (ends === "throws") throw new Error("cut short");
      };
      const w = world({ m: (api) => api.route(stateRoute([first, second], handled)) });
      await w.api.answer({ method: "GET", path: "/m/8/state" }, { signal: client.signal });
      expect([second.mock.calls.length, handled.mock.calls.length, w.reads.opened, w.errors.length], ends).toEqual([0, 0, 0, 0]);
    }
  });

  it.each([
    ["null", null],
    ["an object", {}],
    ["text", "waitForHeight"],
    ["a function by itself", () => undefined],
    ["a list with text in it", [waitForHeight(() => 1), "x"]],
    ["a list with nothing in it at 0", [undefined]],
    ["a list with a hole", new Array(1)],
  ])("refuses at registration a list that is none: %s", (_what, middleware: unknown) => {
    const register = (kind: "route" | "binaryRoute" | "binaryQueryRoute") => () =>
      world({
        "mod-m": (api) => {
          const http = kind === "binaryQueryRoute" ? { method: "POST", path: "/f" } : { method: "GET", path: "/f" };
          (api[kind] as (route: unknown) => void)({ area: AREA, name: "listed", input: z.object({}), output: z.null(), http, middleware, handle: async () => null });
        },
      });
    for (const kind of ["route", "binaryRoute", "binaryQueryRoute"] as const) {
      expect(register(kind)).toThrow(new TypeError("mod-m registered the route listed, whose middleware is not an array of functions"));
    }
  });
});

describe("the height a module serves", () => {
  /** What `latestHeight` gives in a module that registers `served`. */
  async function latest(served: ((api: ApiRegistry) => void) | undefined, height: bigint | null = 8n): Promise<bigint | null | undefined> {
    let seen: bigint | null | undefined;
    const w = world(
      {
        m: (api) => {
          served?.(api);
          api.route(stateRoute([(context) => void (seen = context.latestHeight())]));
        },
      },
      { height },
    );
    await w.api.answer({ method: "GET", path: "/m/8/state" });
    return seen;
  }

  it("is the last committed one, unless the module gives its own", async () => {
    expect(await latest(undefined)).toBe(8n);
    expect(await latest(undefined, null)).toBeNull();
    expect(await latest((api) => api.servedHeight(() => 5))).toBe(5n);
    expect(await latest((api) => api.servedHeight(() => 5n))).toBe(5n);
    expect(await latest((api) => api.servedHeight(() => 0))).toBe(0n);
    expect(await latest((api) => api.servedHeight(() => 5), null)).toBe(5n);
  });

  it.each([null, undefined, -1, 1.5, Number.NaN, 2 ** 53, -1n, "8", Promise.resolve(8)])("is none for %o, never the committed one", async (value) => {
    expect(await latest((api) => api.servedHeight((() => value) as never))).toBeNull();
  });

  it("is none for a function that throws", async () => {
    expect(
      await latest((api) =>
        api.servedHeight(() => {
          throw new Error("no state");
        }),
      ),
    ).toBeNull();
  });

  it("is each module's own", async () => {
    const w = world(
      {
        a: (api) => {
          api.servedHeight(() => 20);
          api.route({ ...stateRoute([waitForHeight(({ input }) => input.height)]), name: "ofA", http: { method: "GET", path: "/a/:height" } });
        },
        b: (api) => api.route({ ...stateRoute([waitForHeight(({ input }) => input.height)]), name: "ofB", http: { method: "GET", path: "/b/:height" } }),
      },
      { nextHeightWaitMs: 10_000 },
    );
    // 9 is next for b, which serves the committed 8, and long served by a.
    expect((await w.api.answer({ method: "GET", path: "/m/a/9" })).status).toBe(409);
    const held = w.api.answer({ method: "GET", path: "/m/b/9" });
    await holding(w.api, 1);
    w.commit(9n);
    expect((await held).status).toBe(200);
  });

  it("is given once, by a function, in on-start-api: anything else is a TypeError", () => {
    let kept: ApiRegistry | undefined;
    world({ "mod-m": (api) => void (kept = api) });
    expect(() => kept?.servedHeight(() => 1)).toThrow(new TypeError("mod-m registered the height it serves after its on-start-api callback ended: modules register their API once, at startup"));
    expect(() => world({ "mod-m": (api) => api.servedHeight(8 as never) })).toThrow(new TypeError("mod-m registered the height it serves with something that is not a function"));
    expect(() =>
      world({
        "mod-m": (api) => {
          api.servedHeight(() => 1);
          api.servedHeight(() => 2);
        },
      }),
    ).toThrow(new TypeError("mod-m registered the height it serves twice: it is given once, for all the module's routes"));
  });
});

describe("waitForHeight", () => {
  /** A module that waits on both its routes, and another that waits for nothing. */
  const waiting = (options: { readonly nextHeightWaitMs?: number; readonly height?: bigint | null } = { nextHeightWaitMs: 10_000 }, handled?: () => void): World =>
    world(
      {
        m: (api) => {
          api.route(stateRoute([waitForHeight(({ input }) => input.height)], handled));
          api.route(searchRoute([waitForHeight(({ input }) => input.at.height)]));
        },
        other: (api) => {
          api.route({ ...stateRoute(), name: "plain", http: { method: "GET", path: "/plain/:height" } });
        },
      },
      options,
    );

  it("holds a GET with its height in the URL and a POST with it in the body for the next committed height, and answers once it is committed", async () => {
    const w = waiting();
    const origin = await w.listen();
    const [byUrl, byBody] = [fetch(`${origin}/m/9/state`), fetch(`${origin}/m/search`, post({ at: { height: "9" } }))];
    await holding(w.api, 2);
    await sleep(150);
    expect([w.api.held, w.reads.opened]).toEqual([2, 0]);
    const committed = performance.now();
    w.commit(9n);
    const answers = await Promise.all([byUrl, byBody]);
    expect(performance.now() - committed).toBeLessThan(200);
    expect(answers.map((answer) => [answer.status, answer.headers.get("x-umbra-height")])).toEqual([
      [200, "9"],
      [200, "9"],
    ]);
    expect([await answers[0]!.json(), await answers[1]!.json()]).toEqual([
      { asked: 9, read: "9" },
      { asked: "9", read: "9" },
    ]);
    expect([w.api.held, w.errors.length]).toEqual([0, 0]);
  });

  it("lets every other request go on at once: a height served, one further ahead, none named, before the first height, and without the setting", async () => {
    const untouched = async (w: World, path: string, status: number) => {
      const answered = w.api.answer({ method: "GET", path });
      // Never held, not even for a turn.
      const held: number[] = [];
      for (let i = 0; i < 20; i++) {
        held.push(w.api.held);
        await Promise.resolve();
      }
      expect([(await answered).status, Math.max(...held)], path).toEqual([status, 0]);
    };
    const w = waiting();
    for (const [height, status] of [[0, 200], [7, 200], [8, 200], [10, 409], [11, 409]] as const) await untouched(w, `/m/${height}/state`, status);
    await untouched(waiting({ nextHeightWaitMs: 10_000, height: null }), "/m/0/state", 503);
    for (const options of [{}, { nextHeightWaitMs: 0 }]) await untouched(waiting(options), "/m/9/state", 409);
    const unnamed = world({ m: (api) => api.route(stateRoute([waitForHeight(() => undefined)])) }, { nextHeightWaitMs: 10_000 });
    await untouched(unnamed, "/m/9/state", 409);
  });

  it("answers with the route's own refusal once the limit has passed", async () => {
    const w = waiting({ nextHeightWaitMs: 300 });
    const plain = await waiting({}).api.answer({ method: "GET", path: "/m/9/state" });
    const began = performance.now();
    const answer = await w.api.answer({ method: "GET", path: "/m/9/state" });
    const ms = performance.now() - began;
    expect(answer).toEqual(plain);
    expect(answer.status).toBe(409);
    expect(ms).toBeGreaterThanOrEqual(299);
    expect(ms).toBeLessThan(3_000);
  });

  it("never rejects, and waits for nothing, given what is no height", async () => {
    const waits: Promise<void>[] = [];
    const w = world(
      { m: (api) => api.route(stateRoute([({ untilHeight }) => void waits.push(...[1.5, -1, Number.NaN, Infinity, -1n, "9", undefined, null].map((height) => untilHeight(height as never)))])) },
      { nextHeightWaitMs: 10_000 },
    );
    expect((await w.api.answer({ method: "GET", path: "/m/8/state" })).status).toBe(200);
    await Promise.all(waits);
    expect([waits.length, w.api.held]).toEqual([8, 0]);
  });

  it(`holds ${MAX_HELD} requests with no read open, while another module's route answers; the next one is answered at once`, async () => {
    const w = waiting();
    const origin = await w.listen();
    const plain = async () => {
      const began = performance.now();
      const answer = await fetch(`${origin}/m/plain/8`);
      expect([answer.status, await answer.json()]).toEqual([200, { asked: 8, read: "8" }]);
      return performance.now() - began;
    };
    await plain();
    const without = Math.max(...(await series(5, plain)));
    const opened = w.reads.opened;
    const held = Array.from({ length: MAX_HELD }, () => fetch(`${origin}/m/9/state`));
    await holding(w.api, 256);
    expect([w.reads.opened - opened, w.reads.open]).toEqual([0, 0]);
    const within = Math.max(...(await series(5, plain)));
    expect(within).toBeLessThan(without + 1_000);
    const began = performance.now();
    expect((await fetch(`${origin}/m/9/state`)).status).toBe(409);
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(w.api.held).toBe(256);
    w.commit(9n);
    const answers = await Promise.all(held);
    expect(new Set(answers.map((answer) => answer.status))).toEqual(new Set([200]));
    await Promise.all(answers.map((answer) => answer.arrayBuffer()));
    expect([w.api.held, w.errors.length]).toEqual([0, 0]);
  });

  it("holds 64 MiB of bodies: a request whose body would pass it is answered at once, one without a body is held", async () => {
    const sixteen = 16_777_216;
    const w = world(
      {
        m: (api) => {
          api.binaryQueryRoute(
            defineBinaryQueryRoute({
              area: AREA,
              name: "query",
              input: z.object({ height: z.int() }),
              http: { method: "POST", path: "/:height/query" },
              maxRequestBytes: sixteen,
              middleware: [waitForHeight(({ input }) => input.height)],
              handle: async (_input, body) => binaryData(new Uint8Array([body.byteLength % 251]), "application/octet-stream"),
            }),
          );
          api.route(searchRoute([waitForHeight(({ input }) => input.at.height)]));
        },
      },
      { nextHeightWaitMs: 10_000 },
    );
    const body = new Uint8Array(sixteen);
    const held = Array.from({ length: 4 }, () => w.api.answer({ method: "POST", path: "/m/9/query", body }));
    expect([4 * sixteen, w.api.held]).toEqual([MAX_HELD_BYTES, 4]);
    expect((await w.api.answer({ method: "POST", path: "/m/9/query", body: new Uint8Array(1) })).status).toBe(200);
    // A JSON body counts as the bytes it was sent in.
    expect((await w.api.answer({ method: "POST", path: "/m/search", body: JSON.stringify({ at: { height: "9" } }) })).status).toBe(409);
    expect(w.api.held).toBe(4);
    const empty = w.api.answer({ method: "POST", path: "/m/9/query" });
    expect(w.api.held).toBe(5);
    w.commit(9n);
    expect((await Promise.all([...held, empty])).map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
  });

  it("gives back the place of a client that disconnects from the listener, and never runs its route", async () => {
    const handled = vi.fn();
    const w = waiting({ nextHeightWaitMs: 10_000 }, handled);
    const origin = await w.listen();
    const client = new AbortController();
    const gone = fetch(`${origin}/m/9/state`, { signal: client.signal }).catch((error: unknown) => error);
    await holding(w.api, 1);
    const left = performance.now();
    client.abort();
    await holding(w.api, 0);
    expect(performance.now() - left).toBeLessThan(3_000);
    expect(await gone).toBeInstanceOf(Error);
    w.commit(9n);
    await sleep(150);
    expect([handled.mock.calls.length, w.reads.opened, w.errors.length]).toEqual([0, 0, 0]);
  });

  /** Sends `count` requests for `/m/9/state` on one connection, none waiting for the answer before it. */
  const pipelined = (origin: string, count: number) => {
    const { hostname, port } = new URL(origin);
    const socket = connect(Number(port), hostname);
    let received = "";
    socket.setEncoding("utf8").on("data", (text: string) => void (received += text));
    socket.write("GET /m/9/state HTTP/1.1\r\nHost: m\r\n\r\n".repeat(count));
    return { socket, answered: () => received.split("HTTP/1.1 200 OK").length - 1 };
  };

  it("gives back every place of a client that sent its requests on one connection and disconnects, and runs none of their routes", async () => {
    const handled = vi.fn();
    const w = waiting({ nextHeightWaitMs: 10_000 }, handled);
    const { socket } = pipelined(await w.listen(), 20);
    await holding(w.api, 20);
    const left = performance.now();
    socket.destroy();
    await holding(w.api, 0);
    expect(performance.now() - left).toBeLessThan(3_000);
    w.commit(9n);
    await sleep(150);
    expect([handled.mock.calls.length, w.reads.opened, w.errors.length]).toEqual([0, 0, 0]);
  });

  it("answers every request of one connection once the height is committed, and keeps the connection for more", async () => {
    const w = waiting({ nextHeightWaitMs: 10_000 });
    const { socket, answered } = pipelined(await w.listen(), 20);
    await holding(w.api, 20);
    w.commit(9n);
    await vi.waitFor(() => expect(answered()).toBe(20), 5_000);
    socket.write("GET /m/9/state HTTP/1.1\r\nHost: m\r\n\r\n");
    await vi.waitFor(() => expect(answered()).toBe(21), 5_000);
    socket.destroy();
    expect([w.api.held, w.errors.length]).toEqual([0, 0]);
  });

  it("gives back the place of a client that disconnects from the fetch-style handler, and never runs its route", async () => {
    const handled = vi.fn();
    const w = waiting({ nextHeightWaitMs: 10_000 }, handled);
    const answer = moduleApiFetch(w.api, { core: null });
    const client = new AbortController();
    const gone = answer(new Request("http://page/m/9/state", { signal: client.signal }));
    await holding(w.api, 1);
    const left = performance.now();
    client.abort();
    await holding(w.api, 0);
    expect(performance.now() - left).toBeLessThan(3_000);
    await gone;
    expect([handled.mock.calls.length, w.reads.opened, w.errors.length]).toEqual([0, 0, 0]);
  });

  it("gives back the place of a wait its middleware did not wait out, once the middleware ended", async () => {
    const shorter: RouteMiddleware<{ height: number }> = ({ input, untilHeight }) => Promise.race([untilHeight(input.height), untilHeight(input.height), sleep(50).then(() => undefined)]);
    const w = world({ m: (api) => api.route(stateRoute([shorter])) }, { nextHeightWaitMs: 10_000 });
    const answer = w.api.answer({ method: "GET", path: "/m/9/state" });
    expect(w.api.held).toBe(2);
    expect((await answer).status).toBe(409);
    expect([w.api.held, w.errors.length]).toEqual([0, 0]);
  });

  it("a disconnect ends any middleware's request, once that middleware has settled", async () => {
    const handled = vi.fn();
    const aborted: boolean[] = [];
    const slow: RouteMiddleware = ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted.push(signal.aborted);
          resolve();
        });
      });
    const w = world({ m: (api) => api.route(stateRoute([slow], handled)) });
    const origin = await w.listen();
    const client = new AbortController();
    const gone = fetch(`${origin}/m/8/state`, { signal: client.signal }).catch(() => undefined);
    await sleep(50);
    client.abort();
    await gone;
    await vi.waitFor(() => expect(aborted).toEqual([true]));
    await sleep(20);
    expect([handled.mock.calls.length, w.reads.opened, w.errors.length]).toEqual([0, 0, 0]);
  });
});

describe("a close of the module API", () => {
  it("ends the holds and answers their requests with the route's own refusal; holds nothing after, and still answers", async () => {
    const w = world({ m: (api) => api.route(stateRoute([waitForHeight(({ input }) => input.height)])) }, { nextHeightWaitMs: 10_000 });
    const origin = await w.listen();
    const held = Array.from({ length: 20 }, () => fetch(`${origin}/m/9/state`));
    await holding(w.api, 20);
    await w.api.close();
    // Written before the close resolved: the listener may close now.
    await servers.at(-1)?.close();
    const answers = await Promise.all(held);
    expect(new Set(answers.map((answer) => answer.status))).toEqual(new Set([409]));
    expect([w.api.held, w.errors.length]).toEqual([0, 0]);
    expect((await w.api.answer({ method: "GET", path: "/m/9/state" })).status).toBe(409);
    await w.api.close();
  });

  it("with nothing held resolves at once, and never waits for a request that was not held", async () => {
    const w = world({ m: (api) => api.route(stateRoute([() => sleep(400).then(() => undefined)])) }, { nextHeightWaitMs: 10_000 });
    const running = w.api.answer({ method: "GET", path: "/m/8/state" });
    // Before any timer's turn, however slow the machine is.
    let turned = false;
    setTimeout(() => (turned = true), 0);
    await w.api.close();
    expect(turned).toBe(false);
    expect((await running).status).toBe(200);
  });

  it(`waits ${RELEASED_WAIT_MS} ms at most for the requests it released, and reports a failure after that only of one whose client is still there`, async () => {
    let fail: (error: Error) => void = () => undefined;
    const cut = new Promise<never>((_resolve, reject) => (fail = reject));
    cut.catch(() => undefined);
    const w = world(
      {
        m: (api) =>
          api.route({
            ...stateRoute([waitForHeight(({ input }) => input.height)]),
            handle: () => cut,
          }),
      },
      { nextHeightWaitMs: 10_000 },
    );
    const client = new AbortController();
    const gone = w.api.answer({ method: "GET", path: "/m/9/state" }, { signal: client.signal });
    const there = w.api.answer({ method: "GET", path: "/m/9/state" });
    await holding(w.api, 2);
    const began = performance.now();
    await w.api.close();
    const ms = performance.now() - began;
    expect(ms).toBeGreaterThanOrEqual(RELEASED_WAIT_MS - 1);
    expect(ms).toBeLessThan(RELEASED_WAIT_MS + 3_000);
    // The listener closed the first one's connection, a host's server kept the other's; the database closes under both.
    client.abort();
    const closed = new Error("the database is closed");
    fail(closed);
    expect([(await gone).status, (await there).status, w.errors]).toEqual([500, 500, [closed]]);
  });
});

describe("the close of a started module API", () => {
  it("ends what its listener and its mounted handlers hold, though the mounted one is another module API, and passes the setting on", async () => {
    const routes = new ApiRoutes();
    const registration = routes.open("m");
    registration.registry.route(stateRoute([waitForHeight(({ input }) => input.height)]));
    registration.close();
    const graph = { modules: [], ranges: [] };
    const contexts = new ProcessContexts({ graph });
    contexts.seal();
    const read: ReadHandle = Object.freeze({ height: 8n, query: async () => [{ hash: HASH }] });
    let mounted: ModuleApi | undefined;
    const errors: unknown[] = [];
    const started = await startModuleApi({
      graph,
      contexts,
      db: { read: (body) => body(read) },
      address: "127.0.0.1:0",
      apiReadTimeoutMs: 1_000,
      nextHeightWaitMs: 10_000,
      topics: new TopicBus([], 8n),
      routes,
      onError: (error) => void errors.push(error),
      mounted: { moduleApi: (served, options) => (mounted = new ModuleApi(served, options)) },
    });
    const byListener = fetch(`http://127.0.0.1:${started.server!.port}/m/9/state`);
    const byHandler = started.fetch(new Request("http://page/m/9/state"));
    await Promise.all([holding(started.api, 1), holding(mounted!, 1)]);
    const began = performance.now();
    await started.close();
    expect(performance.now() - began).toBeLessThan(RELEASED_WAIT_MS + 3_000);
    expect([(await byListener).status, (await byHandler).status, started.api.held, mounted!.held, errors.length]).toEqual([409, 409, 0, 0, 0]);
  });
});

describe("what TypeScript checks", () => {
  it("select against the route's own input: a field it lacks, and one that is no height, do not compile", () => {
    const Input = z.object({ height: z.int(), name: z.string(), at: z.bigint().optional() });
    const route = { area: AREA, name: "typed", input: Input, output: z.null(), http: { method: "GET", path: "/typed" }, handle: async () => null } as const;
    const routes = [
      defineRoute({ ...route, middleware: [waitForHeight(({ input }) => input.height), waitForHeight(({ input }) => input.at)] }),
      defineRoute({
        ...route,
        middleware: [
          waitForHeight(
            // @ts-expect-error the input has no field `hieght`.
            ({ input }) => input.hieght,
          ),
        ],
      }),
      defineRoute({
        ...route,
        middleware: [
          // @ts-expect-error `name` is text, no height.
          waitForHeight(({ input }) => input.name),
        ],
      }),
    ];
    expect(routes.map((defined) => defined.middleware?.length)).toEqual([2, 1, 1]);
  });
});

/** `run`, `times` times one after another. */
async function series<T>(times: number, run: () => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < times; i++) out.push(await run());
  return out;
}
