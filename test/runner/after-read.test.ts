import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_BLOCK_COMMIT_MIGRATIONS, cursorHeight } from "../../src/backbone/core-block-commit/sql.js";
import type { Database, QueuedWrite, ReadHandle } from "../../src/db/api.js";
import { bigintText } from "../../src/helpers/bigint-text.js";
import { defineArea } from "../../src/modules/area.js";
import type { ApiRegistry } from "../../src/modules/declaration.js";
import { afterRead, defineRoute, type Route, type RouteContext, RouteError } from "../../src/modules/route.js";
import { type ApiResponse, ApiRoutes, ModuleApi, type ModuleApiOptions } from "../../src/runner/module-api.js";
import { BACKENDS } from "../db/backends.js";
import { holdsEverySession } from "../db/read-sessions.js";

/**
 * A route that finishes its answer once its read ended (`afterRead`, `src/modules/route.ts`), served by the module API:
 * - over a stand-in database: the read has ended when `finish` runs; its answer, its refusals and its queued writes are
 *   those of a handler that returns its output; the bound `finishTimeoutMs`; a raw handler may not use it (a binary
 *   route may: `./binary-forms.test.ts`);
 * - on PostgreSQL and PGlite: requests that wait in `finish` hold no database session, so another route answers, which
 *   it does not while as many wait inside their read; and the answer names the height of the request's read.
 */

const AREA = defineArea({ name: "m" });
const Output = z.strictObject({ height: bigintText(), text: z.string() });
type Handle = Route<z.ZodObject<Record<never, never>>, typeof Output>["handle"];
const route = (name: string, handle: Handle) =>
  defineRoute({ area: AREA, name, http: { method: "GET", path: `/${name}` }, input: z.object({}), output: Output, handle });

const HASH = new Uint8Array(32).fill(0xab);
const get = (path: string) => ({ method: "GET", path });
const errorOf = (response: ApiResponse) => [response.status, JSON.parse(response.body as string).error.code];

/** A promise with its `resolve`. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A module API over `register`'s registrations of module `m`. */
function apiOf(register: (api: ApiRegistry) => void, options: Omit<ModuleApiOptions, "timeoutMs">): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  register(registration.registry);
  registration.close();
  routes.check();
  return new ModuleApi(routes, { timeoutMs: 30_000, ...options });
}

describe("a route's answer finished after its read", () => {
  /** A module API over a stand-in database at height 7 that says whether a read is open, with what it wrote and reported. */
  function standIn(register: (api: ApiRegistry) => void, finishTimeoutMs?: number) {
    const seen = { open: false, written: [] as QueuedWrite[], errors: [] as unknown[] };
    const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: HASH }] });
    const api = apiOf(register, {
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
      write: async (_module, writes) => void seen.written.push(...writes),
      onError: (error) => void seen.errors.push(error),
      ...(finishTimeoutMs === undefined ? {} : { finishTimeoutMs }),
    });
    return { api, seen };
  }
  const output = ({ height }: RouteContext) => ({ height, text: "é" });

  it("FR-001, FR-002: runs finish once the read ended, and answers as the handler that returns the output", async () => {
    let openInFinish: boolean | undefined;
    const { api, seen } = standIn((registry) => {
      registry.route(route("direct", async (_input, context) => output(context)));
      registry.route(
        route("after", async (_input, context) =>
          afterRead(async (signal) => {
            openInFinish = seen.open;
            expect(signal.aborted).toBe(false);
            return output(context);
          }),
        ),
      );
    });
    const direct = await api.answer(get("/m/direct"));
    expect(direct).toMatchObject({ status: 200, headers: { "X-Umbra-Height": "7", "X-Umbra-Hash": `0x${"ab".repeat(32)}` } });
    expect(await api.answer(get("/m/after"))).toEqual(direct);
    expect(openInFinish).toBe(false);
    expect(seen.errors).toEqual([]);
  });

  it("FR-002: a RouteError of finish is answered as the handler's; any other error, or an output its schema refuses, is a 500 that is reported", async () => {
    const refuse = () => new RouteError("resource-exhausted", "too-much", "not this one");
    const { api, seen } = standIn((registry) => {
      registry.route(route("direct", async () => { throw refuse(); }));
      registry.route(route("after", async () => afterRead(async () => { throw refuse(); })));
      registry.route(route("broken", async () => afterRead(async () => { throw new Error("secret"); })));
      registry.route(route("wrong", async () => afterRead(async () => ({ height: 7n, text: 5 }) as never)));
    });
    const direct = await api.answer(get("/m/direct"));
    expect(errorOf(direct)).toEqual([429, "too-much"]);
    expect(await api.answer(get("/m/after"))).toEqual(direct);
    expect(seen.errors).toEqual([]);
    const broken = await api.answer(get("/m/broken"));
    expect(errorOf(broken)).toEqual([500, "internal-error"]);
    expect(broken.body).not.toContain("secret");
    expect(errorOf(await api.answer(get("/m/wrong")))).toEqual([500, "internal-error"]);
    expect(seen.errors.map((error) => (error as Error).message)).toEqual(["secret", expect.stringContaining("built an answer its output schema refuses")]);
  });

  it("FR-003: commits what the handler and finish queued after finish and before the answer; a refusal drops it", async () => {
    let writtenInFinish: number | undefined;
    const { api, seen } = standIn((registry) => {
      registry.route(
        route("keep", async (_input, context) => {
          context.queueWrite("first");
          return afterRead(async () => {
            writtenInFinish = seen.written.length;
            context.queueWrite("second");
            return output(context);
          });
        }),
      );
      registry.route(
        route("refuse", async (_input, { queueWrite }) => {
          queueWrite("dropped");
          return afterRead(async () => { throw new RouteError("unavailable", "later", "not now"); });
        }),
      );
    });
    expect((await api.answer(get("/m/keep"))).status).toBe(200);
    expect(writtenInFinish).toBe(0);
    expect(seen.written.map(({ sql }) => sql)).toEqual(["first", "second"]);
    expect(errorOf(await api.answer(get("/m/refuse")))).toEqual([503, "later"]);
    expect(seen.written).toHaveLength(2);
  });

  it("FR-004: past finishTimeoutMs the answer is 504 query-timeout, the signal is aborted, and what finish does then changes nothing", async () => {
    const ended = gate();
    let aborted: unknown;
    const { api, seen } = standIn((registry) => {
      registry.route(
        route("slow", async (_input, context) => {
          context.queueWrite("dropped");
          return afterRead(async (signal) => {
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
            aborted = signal.reason;
            ended.open();
            throw new RouteError("not-found", "gone", "not the answer");
          });
        }),
      );
    }, 50);
    const started = performance.now();
    const response = await api.answer(get("/m/slow"));
    expect(errorOf(response)).toEqual([504, "query-timeout"]);
    expect(JSON.parse(response.body as string).error.message).toBe("the answer was not finished 50 ms after its read ended");
    expect(performance.now() - started).toBeGreaterThan(40);
    await ended.opened;
    expect(aborted).toMatchObject({ code: "query-timeout", details: { timeoutMs: 50 } });
    expect(seen.written).toEqual([]);
    expect(seen.errors).toEqual([]);
  });

  it("FR-005: a raw handler may not answer with it", async () => {
    const { api, seen } = standIn((registry) => {
      registry.http("GET", "/raw", async () => afterRead(async () => ({ status: 200, body: "" })) as never);
    });
    expect(errorOf(await api.answer(get("/raw")))).toEqual([500, "internal-error"]);
    expect(seen.errors).toHaveLength(1);
    expect(() => afterRead({} as never)).toThrow(TypeError);
  });
});

describe.each(BACKENDS)("requests that wait after their read on $name", (backend) => {
  let db: Database;
  beforeAll(async () => {
    await backend.start();
    const setup = `CREATE SCHEMA core_block_commit;\n${CORE_BLOCK_COMMIT_MIGRATIONS.map(({ sql }) => sql).join("\n")}`;
    ({ db } = await backend.database(setup, cursorHeight));
    await commit(1n);
  }, 180_000);
  afterAll(async () => {
    await db?.close();
    await backend.stop();
  }, 60_000);
  const commit = (height: bigint) =>
    db.transaction((tx) => tx.execute("INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, now())", [height, new Uint8Array(32).fill(Number(height))]));

  /** Twenty requests of `/m/waits`, whose handler waits for the gate `inside` its read or after it, and one of `/m/other` meanwhile. */
  async function waiting(inside: boolean) {
    const held = gate();
    const all = gate();
    let begun = 0;
    const api = apiOf((registry) => {
      registry.route(
        route("waits", async (_input, { height }) => {
          const wait = async () => {
            if (++begun === 20) all.open();
            await held.opened;
            return { height, text: "waited" };
          };
          return inside ? wait() : afterRead(wait);
        }),
      );
      registry.route(route("other", async (_input, { height }) => ({ height, text: "answered" })));
    }, { db });
    const requests = Array.from({ length: 20 }, () => api.answer(get("/m/waits")));
    return { api, requests, all: all.opened, open: held.open };
  }

  it("SC-001: hold no session: another route answers, and every session can be taken", async () => {
    const { api, requests, all, open } = await waiting(false);
    await all;
    expect((await api.answer(get("/m/other"))).status).toBe(200);
    expect(await holdsEverySession(db, backend.singleQueue)).toBe(true);
    open();
    expect((await Promise.all(requests)).map(({ status }) => status)).toEqual(Array(20).fill(200));
  });

  it("negative control: the same wait inside the read keeps another route from answering", async () => {
    const { api, requests, open } = await waiting(true);
    const other = api.answer(get("/m/other"));
    const first = await Promise.race([other.then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_000))]);
    open();
    expect(first).toBe("blocked");
    await Promise.all([...requests, other]);
  });

  it("SC-007: the answer names the height and hash of the request's read when a block commits before finish ends", async () => {
    const read = gate();
    const held = gate();
    const api = apiOf((registry) => {
      registry.route(
        route("waits", async (_input, { height }) =>
          afterRead(async () => {
            read.open();
            await held.opened;
            return { height, text: "waited" };
          }),
        ),
      );
    }, { db });
    const request = api.answer(get("/m/waits"));
    await read.opened;
    await commit(2n);
    held.open();
    const response = await request;
    expect(response.headers).toMatchObject({ "X-Umbra-Height": "1", "X-Umbra-Hash": `0x${"01".repeat(32)}` });
    expect(JSON.parse(response.body as string)).toEqual({ height: "1", text: "waited" });
  });
});
