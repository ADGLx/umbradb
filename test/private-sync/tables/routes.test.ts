import { describe, expect, it } from "vitest";

import {
  BadRequest,
  blockMasksBytes,
  callLayout,
  callLimits,
  countsParameter,
  HeightBusy,
  HeightLeft,
  IPIR_SP_1,
  NoTable,
  type Manifest,
  MASKS_INPUT,
  masksRoute,
  OCTET_STREAM,
  planCalls,
  assembleCall,
  QUERY_INPUT,
  queryRoute,
  type RouteRefusal,
  type Served,
  type ServedBytes,
  ServerBusy,
  servedState,
  type ServedState,
  splitAnswers,
} from "../../../src/private-sync/tables/index.js";
import { patched, shielded50Million, shieldedMainnet } from "./manifests.js";
import { TINY } from "./random.js";
import { answers, standInAnswerer, standInMasks, standInMasksSource, standInScheme } from "./stand-in.js";
import { tinyShielded } from "./tiny.js";

/**
 * The two routes' handlers called directly, as the core would call them, with a `toError` that keeps the refusal. What
 * the core makes of them over HTTP is `../call-routes.test.ts`.
 */

class Refusing extends Error {
  constructor(readonly refusal: RouteRefusal) {
    super(refusal.message);
  }
}
const toError = (refusal: RouteRefusal) => new Refusing(refusal);
/** The core's `afterRead` as these tests need it: the answer finished at once, for a client that waits. */
const finished = (finish: (signal: AbortSignal) => Promise<ServedBytes>): Promise<ServedBytes> => finish(new AbortController().signal);

/** A module whose state a test replaces. */
class Module implements Served {
  constructor(public state: ServedState) {}
  current(): ServedState {
    return this.state;
  }
}
const stateOf = (manifests: Manifest[]): ServedState =>
  servedState({ module: "mod-shielded", genesis: shieldedMainnet().genesis, prefix: "/shielded", manifests });

/** The refusal a handler throws through `toError`, or "answered". */
async function outcome(run: () => Promise<unknown>): Promise<RouteRefusal | "answered"> {
  try {
    await run();
    return "answered";
  } catch (error) {
    if (error instanceof Refusing) return error.refusal;
    throw error;
  }
}

const refuse = () => new BadRequest("not this table's setup");
/** The genesis of the vector manifests, which every query and masks request names. */
const G = shieldedMainnet().genesis;

describe("the query route", () => {
  it("declares POST /:height/query/:name with the profile's limits", () => {
    const route = queryRoute(new Module(stateOf([])), standInAnswerer(new Module(stateOf([])), refuse), toError, finished);
    expect([route.name, route.http, route.input]).toEqual(["query", { method: "POST", path: "/:height/query/:name" }, QUERY_INPUT]);
    expect([route.maxRequestBytes, route.maxAnswerBytes]).toEqual([8_221_968, 51_906_960]);
    const tiny = queryRoute(new Module(stateOf([])), standInAnswerer(new Module(stateOf([])), refuse), toError, finished, { profile: TINY, maxTables: 2 });
    expect([tiny.maxRequestBytes, tiny.maxAnswerBytes]).toEqual([callLimits(TINY, 2).maxRequestBytes, callLimits(TINY, 2).maxAnswerBytes]);
    expect(Object.isFrozen(route) && Object.isFrozen(route.http)).toBe(true);
  });

  it("answers a call with the answers of each table, in table order, as octet-stream bytes", async () => {
    const m = shielded50Million();
    const module = new Module(stateOf([m]));
    const answerer = standInAnswerer(module, refuse);
    const route = queryRoute(module, answerer, toError, finished);
    for (const name of ["commitments", "paths"]) {
      const [plan] = planCalls(m, name, [{ table: 1, row: 9 }], "full");
      const { body, requests } = await assembleCall(plan!, standInScheme);
      const file = await route.handle({ genesis: G, height: m.height, name }, body);
      const layout = callLayout(m, name);
      expect([file.contentType, file.size]).toEqual([OCTET_STREAM, layout.answerBodyBytes]);
      const bytes = await file.read(0, file.size);
      splitAnswers(plan!, bytes).forEach((got, i) => {
        expect(answers(m.profile, layout.rows, layout.cols, { name, table: got.table, height: m.height }, requests[i]!.bytes, got.answer)).toBe(true);
      });
    }
    expect(answerer.calls.map((c) => [c.name, c.table, c.requests])).toEqual([
      ["commitments", 0, 11],
      ["commitments", 1, 11],
      ["commitments", 2, 11],
      ["paths", 0, 16],
      ["paths", 1, 16],
    ]);
  });

  it("answers a short call with the answers of its requests alone, in order, asking only the tables its counts name", async () => {
    const fifty = shielded50Million();
    const module = new Module(stateOf([fifty]));
    const answerer = standInAnswerer(module, refuse);
    const route = queryRoute(module, answerer, toError, finished);
    const reads = [
      { table: 2, row: 9 },
      { table: 0, row: 4 },
      { table: 2, row: 1 },
    ];
    const [plan, ...more] = planCalls(fifty, "commitments", reads, "short");
    expect([more, countsParameter(plan!.layout)]).toEqual([[], "1,0,2"]);
    const { body, requests } = await assembleCall(plan!, standInScheme);
    const file = await route.handle({ genesis: G, height: fifty.height, name: "commitments", counts: "1,0,2" }, body);
    expect([file.contentType, file.size]).toEqual([OCTET_STREAM, 3 * 112_708]);
    const layout = callLayout(fifty, "commitments");
    splitAnswers(plan!, await file.read(0, file.size)).forEach((got, i) => {
      expect([got.table, got.row]).toEqual([plan!.requests[i]!.table, plan!.requests[i]!.row]);
      expect(answers(fifty.profile, layout.rows, layout.cols, { name: "commitments", table: got.table, height: fifty.height }, requests[i]!.bytes, got.answer)).toBe(true);
    });
    expect(answerer.calls.map((c) => [c.table, c.requests])).toEqual([
      [0, 1],
      [2, 2],
    ]);
    // As few as one request, at N = 1.
    const m = shieldedMainnet();
    const one = new Module(stateOf([m]));
    const single = await assembleCall(planCalls(m, "commitments", [{ table: 0, row: 77 }], "short")[0]!, standInScheme);
    const answered = await queryRoute(one, standInAnswerer(one, refuse), toError, finished).handle({ genesis: G, height: m.height, name: "commitments", counts: "1" }, single.body);
    expect([single.body.byteLength, answered.size]).toEqual([40_228, 5_700]);
  });

  it("refuses as bad-call a short call whose counts the height does not have, or whose body is not as long as they say", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    const answerer = standInAnswerer(module, refuse);
    const route = queryRoute(module, answerer, toError, finished);
    const one = (await assembleCall(planCalls(m, "commitments", [{ table: 0, row: 1 }], "short")[0]!, standInScheme)).body;
    const full = (await assembleCall(planCalls(m, "commitments", [], "full")[0]!, standInScheme)).body;
    for (const [counts, body] of [
      ["1,0", one],
      ["33", one],
      ["0", new Uint8Array(0)],
      ["2", one],
      ["1", full],
      ["32", one],
    ] as const) {
      const refused = (await outcome(() => route.handle({ genesis: G, height: m.height, name: "commitments", counts }, body))) as RouteRefusal;
      expect([refused.code, refused.message]).toEqual([
        "bad-call",
        "the body is not a call of this name at this height: requests of 40228 bytes, 32 to each of its 1 table in the full call (1287296 bytes), or in a short call as many as its counts name, from 0 to 32 a table and one at least; the latest height is 3605000",
      ]);
    }
    expect(answerer.calls).toEqual([]);
    // Counts of R to every table are the full call itself.
    expect((await route.handle({ genesis: G, height: m.height, name: "commitments", counts: "32" }, full)).size).toBe(182_400);
  });

  it("refuses through toError: the height's refusal, 404 for a name with no table, then bad-call for the body", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    const route = queryRoute(module, standInAnswerer(module, refuse), toError, finished, { retryAfter: { heightAhead: 7 } });
    const call = (height: number, name: string, body: Uint8Array, genesis?: string) => outcome(() => route.handle({ height, name, genesis: genesis ?? G }, body));
    const good = (await assembleCall(planCalls(m, "commitments", [], "full")[0]!, standInScheme)).body;
    const pick = (r: RouteRefusal | "answered") => (r === "answered" ? r : [r.code, r.message, r.headers]);
    expect(pick(await call(m.height + 1, "commitments", good))).toEqual(["height-ahead", expect.any(String), { "retry-after": "7" }]);
    expect(pick(await call(m.height - 1, "commitments", new Uint8Array(3)))).toEqual(["height-gone", expect.any(String), {}]);
    expect(pick(await call(m.height, "commitments", good, "0".repeat(64)))).toEqual(["chain-changed", expect.any(String), {}]);
    for (const name of ["date-map", "spends", "no-such-name"]) {
      expect(pick(await call(m.height, name, good))).toEqual(["not-found", "this module serves no table of that name at this height", {}]);
    }
    const byLength = await call(m.height, "commitments", good.subarray(1));
    expect((byLength as RouteRefusal).code).toBe("bad-call");
    expect((byLength as RouteRefusal).message).toMatch(/^the body is not a call of this name at this height: requests of 40228 bytes, 32 to each of its 1 table/);
    const refused = good.slice();
    refused[40_228 * 5] = 0;
    expect(((await call(m.height, "commitments", refused)) as RouteRefusal).message).toBe(
      "a request of the call is not one the scheme answers at this height; the latest height is 3605000",
    );
    expect(await call(m.height, "commitments", good)).toBe("answered");
    module.state = stateOf([]);
    expect(pick(await call(m.height, "commitments", good))).toEqual(["not-ready", expect.any(String), { "retry-after": "5" }]);
  });

  it("answers HeightLeft from the answerer with height-gone at the state read again (not-ready if it has none)", async () => {
    const m = shieldedMainnet();
    const next = patched(m, { top: { height: m.height + 1 } });
    const module = new Module(stateOf([m]));
    let then: ServedState = stateOf([next]);
    const route = queryRoute(
      module,
      {
        answer: async () => {
          module.state = then;
          throw new HeightLeft("the height left the window");
        },
      },
      toError,
      finished,
    );
    const body = new Uint8Array(callLayout(m, "commitments").bodyBytes);
    const gone = (await outcome(() => route.handle({ genesis: G, height: m.height, name: "commitments" }, body))) as RouteRefusal;
    expect([gone.code, gone.body?.latest, gone.body?.manifest]).toEqual(["height-gone", m.height + 1, "/shielded/3605001/manifest"]);
    module.state = stateOf([m]);
    then = stateOf([]);
    expect(((await outcome(() => route.handle({ genesis: G, height: m.height, name: "commitments" }, body))) as RouteRefusal).code).toBe("not-ready");
  });

  it("answers HeightBusy from the answerer with height-busy at the state read again (not-ready if it has none)", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    let then: ServedState = stateOf([patched(m, { top: { height: m.height + 1 } })]);
    let asked = 0;
    const route = queryRoute(
      module,
      {
        answer: async () => {
          asked++;
          module.state = then;
          throw new HeightBusy("as many copies as are made at a time");
        },
      },
      toError,
      finished,
      { retryAfter: { heightBusy: 9 } },
    );
    const body = new Uint8Array(callLayout(m, "commitments").bodyBytes);
    const busy = (await outcome(() => route.handle({ genesis: G, height: m.height, name: "commitments" }, body))) as RouteRefusal;
    expect([busy.status, busy.code, busy.headers, busy.body?.latest, busy.body?.manifest]).toEqual([503, "height-busy", { "retry-after": "9" }, m.height + 1, "/shielded/3605001/manifest"]);
    // Nothing of the call was answered: it is not asked again.
    expect(asked).toBe(1);
    module.state = stateOf([m]);
    then = stateOf([]);
    expect(((await outcome(() => route.handle({ genesis: G, height: m.height, name: "commitments" }, body))) as RouteRefusal).code).toBe("not-ready");
  });

  it("answers ServerBusy from the answerer with server-busy at the state read again (not-ready if it has none)", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    let then: ServedState = stateOf([patched(m, { top: { height: m.height + 1 } })]);
    let asked = 0;
    const answer = async () => {
      asked++;
      module.state = then;
      throw new ServerBusy("as many answers as are made at a time");
    };
    const route = queryRoute(module, { answer }, toError, finished, { retryAfter: { serverBusy: 9 } });
    const body = new Uint8Array(callLayout(m, "commitments").bodyBytes);
    const busy = (await outcome(() => route.handle({ genesis: G, height: m.height, name: "commitments" }, body))) as RouteRefusal;
    expect([busy.status, busy.code, busy.headers, busy.body?.latest, busy.body?.manifest]).toEqual([503, "server-busy", { "retry-after": "9" }, m.height + 1, "/shielded/3605001/manifest"]);
    expect(asked).toBe(1);
    module.state = stateOf([m]);
    then = stateOf([]);
    expect(((await outcome(() => route.handle({ genesis: G, height: m.height, name: "commitments" }, body))) as RouteRefusal).code).toBe("not-ready");
  });

  it("asks the tables only in what afterRead finishes, and refuses before it what needs no table", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    const answerer = standInAnswerer(module, refuse);
    const later: ((signal: AbortSignal) => Promise<ServedBytes>)[] = [];
    const route = queryRoute(module, answerer, toError, (finish) => later.push(finish));
    const body = (await assembleCall(planCalls(m, "commitments", [], "full")[0]!, standInScheme)).body;
    for (const [height, name, sent, code] of [
      [m.height + 1, "commitments", body, "height-ahead"],
      [m.height - 1, "commitments", body, "height-gone"],
      [m.height, "date-map", body, "not-found"],
      [m.height, "commitments", body.subarray(1), "bad-call"],
    ] as const) {
      expect(((await outcome(() => route.handle({ genesis: G, height, name }, sent))) as RouteRefusal).code).toBe(code);
    }
    expect(later).toEqual([]);
    await route.handle({ genesis: G, height: m.height, name: "commitments" }, body);
    expect([later.length, answerer.calls.length]).toEqual([1, 0]);
    expect((await later[0]!(new AbortController().signal)).size).toBe(callLayout(m, "commitments").answerBodyBytes);
    expect(answerer.calls).toHaveLength(1);
  });

  it("asks a table refused as busy again once another table of the call is answered: a call alone is answered whatever the places", async () => {
    const fifty = shielded50Million();
    const module = new Module(stateOf([fifty]));
    const body = new Uint8Array(callLayout(fifty, "commitments").bodyBytes);
    // Places for `most` tables at a time, each of the 3 tables needing one, held until its answer ends.
    const seam = (most: number, held = 0, broken?: number) => {
      const at: number[] = [];
      let taken = held;
      return {
        at,
        answer: async (table: { readonly table: number }) => {
          at.push(table.table);
          if (taken >= most) throw new HeightBusy("busy");
          taken++;
          await new Promise((resolve) => setImmediate(resolve));
          taken--;
          if (table.table === broken) throw new TypeError("the add-on failed");
          return new Uint8Array(callLayout(fifty, "commitments").requestsPerTable * callLayout(fifty, "commitments").answerBytes).fill(table.table + 1);
        },
      };
    };
    const bytesOf = async (b: { readonly size: number; readonly read: (start: number, end: number) => Promise<Uint8Array> }) => Buffer.from(await b.read(0, b.size));
    const ask = (s: ReturnType<typeof seam>) => queryRoute(module, s, toError, finished).handle({ genesis: G, height: fifty.height, name: "commitments" }, body);
    const all = seam(3);
    const expected = await ask(all);
    expect(all.at).toEqual([0, 1, 2]);
    const one = seam(1);
    expect(await bytesOf(await ask(one))).toEqual(await bytesOf(expected));
    expect(one.at).toEqual([0, 1, 2, 1, 2, 2]);
    // Every place taken by other calls: refused, each table asked once.
    const none = seam(1, 1);
    expect(((await outcome(() => ask(none))) as RouteRefusal).code).toBe("height-busy");
    expect(none.at).toEqual([0, 1, 2]);
    // Nobody waits for the answer any more: no table is asked again.
    const left = seam(1);
    const abandoned = queryRoute(module, left, toError, (finish) => finish(AbortSignal.abort()));
    expect(((await outcome(() => abandoned.handle({ genesis: G, height: fifty.height, name: "commitments" }, body))) as RouteRefusal).code).toBe("height-busy");
    expect(left.at).toEqual([0, 1, 2]);
    // A table that failed decides, before those refused in table order or after them: they are not asked again.
    const broken = seam(1, 0, 0);
    await expect(ask(broken)).rejects.toThrow(TypeError);
    expect(broken.at).toEqual([0, 1, 2]);
    const last = (table: number): Promise<Uint8Array> => Promise.reject(table === 2 ? new BadRequest("a request of another setup") : new HeightBusy("busy"));
    const refusal = (await outcome(() => queryRoute(module, { answer: ({ table }) => last(table) }, toError, finished).handle({ genesis: G, height: fifty.height, name: "commitments" }, body))) as RouteRefusal;
    expect(refusal.code).toBe("bad-call");
    // So does one the server has no room to answer: the call is not asked again here, but by its wallet.
    const full: number[] = [];
    const answer = ({ table }: { readonly table: number }): Promise<Uint8Array> => {
      full.push(table);
      return Promise.reject(table === 2 ? new ServerBusy("busy") : new HeightBusy("busy"));
    };
    expect(((await outcome(() => queryRoute(module, { answer }, toError, finished).handle({ genesis: G, height: fifty.height, name: "commitments" }, body))) as RouteRefusal).code).toBe("server-busy");
    expect(full).toEqual([0, 1, 2]);
  });

  it("answers NoTable from a seam as a name with no table, 404, on both routes", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    const stopped = () => Promise.reject(new NoTable("commitments stopped following"));
    const body = new Uint8Array(callLayout(m, "commitments").bodyBytes);
    const query = queryRoute(module, { answer: stopped }, toError, finished);
    const masks = masksRoute(module, { masks: stopped }, toError);
    for (const refusal of [
      await outcome(() => query.handle({ genesis: G, height: m.height, name: "commitments" }, body)),
      await outcome(() => masks.handle({ genesis: G, height: m.height, name: "commitments", table: 0, block: 0 })),
    ]) {
      expect(refusal).toMatchObject({ status: 404, code: "not-found", message: "this module serves no table of that name at this height" });
    }
  });

  it("lets any other failure of a seam through as the server's, and refuses an answer buffer of another length", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    const body = new Uint8Array(callLayout(m, "commitments").bodyBytes);
    const failing = queryRoute(module, { answer: async () => Promise.reject(new TypeError("the add-on failed")) }, toError, finished);
    await expect(failing.handle({ genesis: G, height: m.height, name: "commitments" }, body)).rejects.toThrow(TypeError);
    const short = queryRoute(module, { answer: async () => new Uint8Array(10) }, toError, finished);
    await expect(short.handle({ genesis: G, height: m.height, name: "commitments" }, body)).rejects.toThrow("table 0 of commitments answered 10 bytes, not 32 answers of 5700 bytes");
    // One table refusing and another failing: the first in table order decides.
    const fifty = shielded50Million();
    const mixed = queryRoute(
      new Module(stateOf([fifty])),
      { answer: async (at) => Promise.reject(at.table === 0 ? new BadRequest("refused") : new Error("broken")) },
      toError,
      finished,
    );
    const fiftyBody = new Uint8Array(callLayout(fifty, "commitments").bodyBytes);
    expect(((await outcome(() => mixed.handle({ genesis: G, height: fifty.height, name: "commitments" }, fiftyBody))) as RouteRefusal).code).toBe("bad-call");
    // A seam that throws rather than rejects is read the same way.
    const throwing = queryRoute(
      module,
      {
        answer: () => {
          throw new BadRequest("refused at once");
        },
      },
      toError,
      finished,
    );
    expect(((await outcome(() => throwing.handle({ genesis: G, height: m.height, name: "commitments" }, body))) as RouteRefusal).code).toBe("bad-call");
  });

  it("lets a state with no manifest of a height inside its window through as the server's failure, on both routes", async () => {
    const m = shieldedMainnet();
    const holed = new Module({ ...stateOf([m]), manifest: () => undefined });
    const body = new Uint8Array(callLayout(m, "commitments").bodyBytes);
    await expect(queryRoute(holed, standInAnswerer(holed, refuse), toError, finished).handle({ genesis: G, height: m.height, name: "commitments" }, body)).rejects.toThrow(
      "mod-shielded has no manifest of height 3605000, inside its window 3605000 to 3605000",
    );
    await expect(masksRoute(holed, standInMasksSource(IPIR_SP_1), toError).handle({ genesis: G, height: m.height, name: "commitments", table: 0, block: 0 })).rejects.toThrow(
      /no manifest of height 3605000/,
    );
  });

  it("is a failure of the server for a name split into more tables than its limits were declared for, before the answerer runs", async () => {
    const m = patched(shieldedMainnet(), { names: { commitments: { tables: 9, rows: 2048, cols: 2048 } } });
    const module = new Module(servedState({ module: "mod-shielded", genesis: m.genesis, prefix: "/shielded", manifests: [m], maxTables: 9 }));
    const answerer = standInAnswerer(module, refuse);
    const route = queryRoute(module, answerer, toError, finished);
    for (const length of [0, callLayout(m, "commitments").bodyBytes]) {
      await expect(route.handle({ genesis: G, height: m.height, name: "commitments" }, new Uint8Array(length))).rejects.toThrow(
        "commitments is split into 9 tables at height 3605000, more than the 8 this query route is declared for",
      );
    }
    expect(answerer.calls).toEqual([]);
    // The other names of the height are answered, and a route declared for 9 tables answers this one.
    const paths = (await assembleCall(planCalls(m, "paths", [], "full")[0]!, standInScheme)).body;
    expect((await route.handle({ genesis: G, height: m.height, name: "paths" }, paths)).size).toBe(callLayout(m, "paths").answerBodyBytes);
    const wide = queryRoute(module, answerer, toError, finished, { maxTables: 9 });
    expect(wide.maxRequestBytes).toBe(callLimits(IPIR_SP_1, 9).maxRequestBytes);
    const body = (await assembleCall(planCalls(m, "commitments", [], "full")[0]!, standInScheme)).body;
    expect((await wide.handle({ genesis: G, height: m.height, name: "commitments" }, body)).size).toBe(callLayout(m, "commitments").answerBodyBytes);
  });

  it("refuses to answer from a manifest of another profile than the route's", async () => {
    const m = tinyShielded();
    const module = new Module(servedState({ module: "mod-shielded", genesis: m.genesis, prefix: "/shielded", manifests: [m] }));
    const route = queryRoute(module, standInAnswerer(module, refuse), toError, finished);
    await expect(route.handle({ genesis: m.genesis, height: m.height, name: "commitments" }, new Uint8Array(0))).rejects.toThrow(
      "mod-shielded's manifest of height 100 is of the profile tiny, its routes of ipir-sp-1",
    );
    const masks = masksRoute(module, standInMasksSource(TINY), toError);
    await expect(masks.handle({ genesis: m.genesis, height: m.height, name: "commitments", table: 0, block: 0 })).rejects.toThrow(/of the profile tiny/);
  });
});

describe("the masks route", () => {
  it("declares GET /:height/masks/:name/:table/:block", () => {
    const route = masksRoute(new Module(stateOf([])), standInMasksSource(IPIR_SP_1), toError);
    expect([route.name, route.http, route.input]).toEqual(["masks", { method: "GET", path: "/:height/masks/:name/:table/:block" }, MASKS_INPUT]);
  });

  it("serves each served block's masks, the nullifier table's too; 404 past the tables or the served blocks", async () => {
    const m = shielded50Million();
    const module = new Module(stateOf([m]));
    const route = masksRoute(module, standInMasksSource(IPIR_SP_1), toError);
    const read = async (name: string, table: number, block: number) => {
      const result = await outcome(async () => {
        const file = await route.handle({ genesis: G, height: m.height, name, table, block });
        return file;
      });
      if (result !== "answered") return result.code;
      const file = await route.handle({ genesis: G, height: m.height, name, table, block });
      return file.read(0, file.size);
    };
    expect(await read("commitments", 2, 19)).toEqual(standInMasks(IPIR_SP_1, { name: "commitments", table: 2, block: 19, height: m.height }));
    // The nullifier table: one table of 23 blocks at 50 million.
    expect(await read("nullifiers", 0, 22)).toHaveLength(blockMasksBytes(IPIR_SP_1));
    expect(await read("nullifiers", 0, 23)).toBe("not-found");
    expect(await read("nullifiers", 1, 0)).toBe("not-found");
    expect(await read("paths", 1, 7)).toHaveLength(14_848);
    expect(await read("commitments", 3, 0)).toBe("not-found");
    expect(await read("commitments", 0, 20)).toBe("not-found");
    expect(await read("paths", 0, 8)).toBe("not-found");
    expect(await read("date-map", 0, 0)).toBe("not-found");
    const messages = await Promise.all(
      [
        ["commitments", 3, 0],
        ["commitments", 0, 20],
      ].map(async ([name, table, block]) => ((await outcome(() => route.handle({ genesis: G, height: m.height, name: name as string, table: table as number, block: block as number }))) as RouteRefusal).message),
    );
    expect(messages).toEqual(["that name has no such table at this height", "that table serves no such column block at this height"]);
  });

  it("refuses masks of another length as the server's failure, and answers HeightLeft as height-gone", async () => {
    const m = shieldedMainnet();
    const module = new Module(stateOf([m]));
    const short = masksRoute(module, { masks: async () => new Uint8Array(14_847) }, toError);
    await expect(short.handle({ genesis: G, height: m.height, name: "commitments", table: 0, block: 0 })).rejects.toThrow(
      "the masks of block 0 of table 0 of commitments at height 3605000 are 14847 bytes, not 14848",
    );
    const none = masksRoute(module, { masks: async () => "x" as never }, toError);
    await expect(none.handle({ genesis: G, height: m.height, name: "commitments", table: 0, block: 0 })).rejects.toThrow(/are no bytes, not 14848/);
    const left = masksRoute(module, { masks: async () => Promise.reject(new HeightLeft("gone")) }, toError);
    expect(((await outcome(() => left.handle({ genesis: G, height: m.height, name: "commitments", table: 0, block: 0 }))) as RouteRefusal).code).toBe("height-gone");
    // The masks source has no requests to refuse: a BadRequest from it is a failure of the server.
    const odd = masksRoute(module, { masks: async () => Promise.reject(new BadRequest("?")) }, toError);
    await expect(odd.handle({ genesis: G, height: m.height, name: "commitments", table: 0, block: 0 })).rejects.toThrow(BadRequest);
    const gone = masksRoute(module, standInMasksSource(IPIR_SP_1), toError);
    expect(((await outcome(() => gone.handle({ genesis: G, height: m.height - 1, name: "commitments", table: 0, block: 0 }))) as RouteRefusal).code).toBe("height-gone");
  });
});

describe("the routes' input", () => {
  it("reads a height, a name, a table and a block as counts, and requires a genesis of 64 lower-case hex digits", () => {
    const genesis = "ab".repeat(32);
    expect(QUERY_INPUT.safeParse({ height: 5, name: "paths", genesis }).success).toBe(true);
    for (const bad of [
      { height: 5, name: "paths" },
      { height: -1, name: "paths", genesis },
      { height: 1.5, name: "paths", genesis },
      { height: 5, name: "", genesis },
      { height: 5, name: "x".repeat(65), genesis },
      { height: 5, name: "paths", genesis: "AB".repeat(32) },
      { height: 5, name: "paths", genesis: "ab" },
    ]) {
      expect(QUERY_INPUT.safeParse(bad).success).toBe(false);
    }
    expect(QUERY_INPUT.safeParse({ height: 5, name: "paths", genesis, counts: "2,0,11" }).success).toBe(true);
    for (const counts of ["", "2,,1", "02", "1,", ",1", "-1", "a", "1 2", "1;2", "1".repeat(10), Array(70).fill("1").join(",")]) {
      expect(QUERY_INPUT.safeParse({ height: 5, name: "paths", genesis, counts }).success).toBe(false);
    }
    expect(MASKS_INPUT.safeParse({ height: 5, name: "paths", table: 0, block: 3, genesis }).success).toBe(true);
    expect(MASKS_INPUT.safeParse({ height: 5, name: "paths", table: 0, block: 3 }).success).toBe(false);
    expect(MASKS_INPUT.safeParse({ height: 5, name: "paths", table: -1, block: 3, genesis }).success).toBe(false);
    expect(MASKS_INPUT.safeParse({ height: 5, name: "paths", table: 0, block: 0.5, genesis }).success).toBe(false);
  });
});
