import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { CORE_BLOCK_COMMIT_MIGRATIONS, cursorHeight } from "../../src/backbone/core-block-commit/sql.js";
import type { Database, ReadHandle } from "../../src/db/api.js";
import { openPostgres } from "../../src/db/postgres.js";
import { SHIELDED_AREA } from "../../src/modules/areas.js";
import { type AnyBinaryQueryRoute, afterRead, defineRoute, RouteError } from "../../src/modules/route.js";
import { type ApiResponse, ApiRoutes, ModuleApi, type ModuleApiOptions } from "../../src/runner/module-api.js";
import {
  assembleCall,
  BadRequest,
  HeightLeft,
  NoTable,
  planCalls,
  queryRoute,
  type RouteRefusal,
  ServerBusy,
  type ServedState,
  type TableAnswerer,
} from "../../src/private-sync/tables/index.js";
import { BACKENDS } from "../db/backends.js";
import { connectionOfUrl } from "../db/connection.js";
import { patched, shieldedMainnet } from "./tables/manifests.js";
import { standInAnswerer, standInScheme } from "./tables/stand-in.js";
import { stateOf } from "./tables/windows.js";

/**
 * The query route (`src/private-sync/tables/routes.ts`) and the database session of its request, served by the module
 * API with the stand-in scheme:
 * - on PostgreSQL with a read pool of one session, and on PGlite, whose reads are one queue: while the answers of two
 *   calls are made, another route answers, and each call's answer names the height of its read;
 * - over a stand-in database: what needs no table is refused inside the read, the tables are asked after it, and their
 *   refusals (`410`, `404`, `503 server-busy`) carry the read's headers; an answer past the core's limit is `504`.
 */

const M = shieldedMainnet();
const HASH = new Uint8Array(32).fill(0xab);
const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** A promise with its `resolve`. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A module whose state a test replaces, its stand-in answerer, and one full call to its `commitments`. */
async function shielded() {
  const module = {
    state: stateOf("mod-shielded", M.genesis, [M]) as ServedState,
    current(): ServedState {
      return this.state;
    },
  };
  const { body } = await assembleCall(planCalls(M, "commitments", [{ table: 0, row: 3 }], "full")[0]!, standInScheme);
  return { module, standIn: standInAnswerer(module, () => new BadRequest("a request of another setup")), body };
}

/** The module API of `query` and of a route that answers at once, `/shielded/other`. */
function apiOf(query: AnyBinaryQueryRoute, options: Omit<ModuleApiOptions, "timeoutMs">): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("mod-shielded");
  registration.registry.binaryQueryRoute(query);
  registration.registry.route(
    defineRoute({
      area: SHIELDED_AREA,
      name: "other",
      http: { method: "GET", path: "/other" },
      input: z.object({}),
      output: z.strictObject({ text: z.string() }),
      handle: async () => ({ text: "answered" }),
    }),
  );
  registration.close();
  routes.check();
  return new ModuleApi(routes, { timeoutMs: 30_000, ...options });
}

const call = (api: ModuleApi, body: Uint8Array, height = M.height, name = "commitments"): Promise<ApiResponse> =>
  api.answer({ method: "POST", path: `/shielded/${height}/query/${name}`, query: new URLSearchParams({ genesis: M.genesis }), body });
const other = (api: ModuleApi): Promise<ApiResponse> => api.answer({ method: "GET", path: "/shielded/other" });

describe.each(BACKENDS)("the session of a call whose answer is being made, $name", (backend) => {
  let writer: Database;
  /** The database with one read session. */
  let db: Database;
  beforeAll(async () => {
    await backend.start();
    const setup = `CREATE SCHEMA core_block_commit;\n${CORE_BLOCK_COMMIT_MIGRATIONS.map(({ sql }) => sql).join("\n")}`;
    const opened = await backend.database(setup, cursorHeight);
    writer = opened.db;
    db = opened.url === undefined ? writer : openPostgres({ connection: connectionOfUrl(opened.url), committedHeight: cursorHeight, readConnections: 1 });
    await commit(1n);
  }, 180_000);
  afterAll(async () => {
    if (db !== writer) await db?.close();
    await writer?.close();
    await backend.stop();
  }, 60_000);
  const commit = (height: bigint) =>
    writer.transaction((tx) => tx.execute("INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, now())", [height, new Uint8Array(32).fill(Number(height))]));

  it("is given back: another call and another route run meanwhile, and the answer names the height of its read", async () => {
    const { module, standIn, body } = await shielded();
    const both = gate();
    const held = gate();
    let begun = 0;
    const answerer: TableAnswerer = {
      answer: async (at, requests) => {
        if (++begun === 2) both.open();
        await held.opened;
        return standIn.answer(at, requests);
      },
    };
    const api = apiOf({ ...queryRoute(module, answerer, toError, afterRead), area: SHIELDED_AREA }, { db });
    const calls = [call(api, body), call(api, body)];
    await both.opened;
    expect((await other(api)).status).toBe(200);
    await commit(2n);
    held.open();
    const direct = Buffer.from(await standIn.answer({ name: "commitments", table: 0, height: M.height }, body));
    for (const answer of await Promise.all(calls)) {
      expect(answer.status).toBe(200);
      expect(answer.headers).toMatchObject({ "X-Umbra-Height": "1", "X-Umbra-Hash": `0x${"01".repeat(32)}` });
      expect(Buffer.from(answer.body as Uint8Array).equals(direct)).toBe(true);
    }
  });

  it("negative control: with the answer made inside the read, no other route answers meanwhile", async () => {
    const { module, standIn, body } = await shielded();
    const begun = gate();
    const held = gate();
    const answerer: TableAnswerer = {
      answer: async (at, requests) => {
        begun.open();
        await held.opened;
        return standIn.answer(at, requests);
      },
    };
    const inside = queryRoute(module, answerer, toError, (finish) => finish(new AbortController().signal));
    const api = apiOf({ ...inside, handle: async (input, body) => await inside.handle(input, body), area: SHIELDED_AREA } as AnyBinaryQueryRoute, { db });
    const answering = call(api, body);
    await begun.opened;
    const waiting = other(api);
    const first = await Promise.race([waiting.then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 500))]);
    held.open();
    expect(first).toBe("blocked");
    expect([(await answering).status, (await waiting).status]).toEqual([200, 200]);
  });
});

describe("what a call is refused for inside its read, and after it", () => {
  /** The module API over a stand-in database at height 7 that says whether a read is open; `between` runs as it ends. */
  async function over(answer: (seen: { readonly open: boolean }) => Promise<Uint8Array> | undefined, options: { readonly finishTimeoutMs?: number; readonly between?: (module: { state: ServedState }) => void } = {}) {
    const { module, standIn, body } = await shielded();
    const seen = { open: false, asked: [] as boolean[], errors: [] as unknown[] };
    const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: HASH }] });
    const answerer: TableAnswerer = {
      answer: (at, requests) => {
        seen.asked.push(seen.open);
        return answer(seen) ?? standIn.answer(at, requests);
      },
    };
    const api = apiOf({ ...queryRoute(module, answerer, toError, afterRead), area: SHIELDED_AREA }, {
      db: {
        async read(run) {
          seen.open = true;
          try {
            return await run(read);
          } finally {
            seen.open = false;
            options.between?.(module);
          }
        },
      },
      onError: (error) => void seen.errors.push(error),
      ...(options.finishTimeoutMs === undefined ? {} : { finishTimeoutMs: options.finishTimeoutMs }),
    });
    return { api, body, seen, module };
  }
  const CHAIN = { "X-Umbra-Height": "7", "X-Umbra-Hash": `0x${"ab".repeat(32)}` };
  const json = (answer: ApiResponse) => JSON.parse(answer.body as string) as Record<string, unknown>;

  it("asks the tables once the read ended, and none for a call refused inside it", async () => {
    const { api, body, seen } = await over(() => undefined);
    expect((await call(api, body)).status).toBe(200);
    expect(seen.asked).toEqual([false]);
    for (const [height, name, sent, status, code] of [
      [M.height + 1, "commitments", body, 409, "height-ahead"],
      [M.height - 1, "commitments", body, 410, "height-gone"],
      [M.height, "commitments", body.subarray(1), 400, "bad-call"],
    ] as const) {
      const refused = await call(api, sent, height, name);
      expect([refused.status, json(refused).code]).toEqual([status, code]);
    }
    expect((await call(api, body, M.height, "date-map")).status).toBe(404);
    expect(seen.asked).toEqual([false]);
  });

  it("503 server-busy, with Retry-After and the read's headers, while the server makes as many answers as it takes", async () => {
    let busy = true;
    const { api, body, seen } = await over(() => (busy ? Promise.reject(new ServerBusy("as many answers as it takes")) : undefined));
    const refused = await call(api, body);
    expect([refused.status, refused.headers]).toEqual([503, expect.objectContaining({ ...CHAIN, "retry-after": "2" })]);
    expect(json(refused)).toEqual({
      code: "server-busy",
      message: "this server is answering as many calls as it takes at a time: send the same call again later",
      latest: M.height,
      manifest: `/shielded/${M.height}/manifest`,
    });
    // The same call, sent again once an answer ended.
    busy = false;
    expect((await call(api, body)).status).toBe(200);
    expect(seen.errors).toEqual([]);
  });

  it("410 height-gone when the height leaves between the read and the answer, and 404 when the name's table does", async () => {
    let gone = true;
    const next = patched(M, { top: { height: M.height + 1 } });
    const { api, body, seen, module } = await over(() => Promise.reject(gone ? new HeightLeft("the height left") : new NoTable("the name stopped")), {
      between: (of) => void (of.state = stateOf("mod-shielded", M.genesis, [next])),
    });
    const left = await call(api, body);
    expect([left.status, left.headers, json(left)]).toEqual([
      410,
      expect.objectContaining(CHAIN),
      expect.objectContaining({ code: "height-gone", latest: M.height + 1, manifest: `/shielded/${M.height + 1}/manifest` }),
    ]);
    gone = false;
    module.state = stateOf("mod-shielded", M.genesis, [M]);
    const stopped = await call(api, body);
    expect([stopped.status, stopped.headers, json(stopped)]).toEqual([
      404,
      expect.objectContaining(CHAIN),
      { error: { code: "not-found", message: "this module serves no table of that name at this height" } },
    ]);
    expect([seen.asked, seen.errors]).toEqual([[false, false], []]);
  });

  it("504 query-timeout when the answer is not made within the core's limit", async () => {
    const { api, body } = await over(() => new Promise<Uint8Array>(() => undefined), { finishTimeoutMs: 20 });
    const late = await call(api, body);
    expect([late.status, (json(late).error as { code: string }).code]).toEqual([504, "query-timeout"]);
  });
});
