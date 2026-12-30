import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHIELDED_AREA } from "../../src/modules/areas.js";
import type { ReadHandle } from "../../src/db/api.js";
import { type AnyBinaryQueryRoute, type AnyBinaryRoute, type BinaryQueryRoute, type BinaryRoute, afterRead, RouteError } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import {
  assembleCall,
  BadRequest,
  callLayout,
  callLimits,
  countsParameter,
  HeightLeft,
  IPIR_SP_1,
  type Manifest,
  MASKS_INPUT,
  type MasksSource,
  masksRoute,
  masksToDownload,
  nullifierReadMasks,
  planCalls,
  type PlannedCall,
  QUERY_INPUT,
  queryRoute,
  type RouteRefusal,
  ROUTE_REFUSALS,
  type RowRead,
  type Served,
  type ServedState,
  splitAnswers,
  type SyncModule,
  syncNames,
  type TableAnswerer,
} from "../../src/private-sync/tables/index.js";
import { dustMainnet, patched, shielded50Million, shieldedMainnet } from "./tables/manifests.js";
import { answers, type AnswerCall, standInAnswerer, standInMasks, standInMasksSource, standInScheme } from "./tables/stand-in.js";
import { areaOf, stateOf, windowOf } from "./tables/windows.js";

/**
 * The query and masks routes of the table layer (`src/private-sync/tables/routes.ts`) served by UmbraDB's own listener,
 * as a sync module registers them: `mod-shielded` and `mod-dust` at committed height 7, the scheme's seams filled by the
 * stand-in (`./tables/stand-in.ts`, which hides nothing). What each refusal answers, the core's own answers on these
 * routes, the same size of every call on the wire, and that the route objects fit the core's types.
 */

const LATEST = 3_605_000;
const GENESIS = shieldedMainnet().genesis;
const OTHER_GENESIS = "f".repeat(64);
const HASH = `0x${"ab".repeat(32)}`;
/** The core's chain-data headers on every answer of a route, a refusal included. */
const CHAIN = { "x-umbra-view": "finalized", "x-umbra-height": "7", "x-umbra-hash": HASH };
const JSON_TYPE = "application/json; charset=utf-8";
/** The manifest route of the latest height, which a refusal names. */
const LATEST_MANIFEST = "/shielded/3605000/manifest";

/** What the sync module gives (`Served`), a state a test replaces. */
class Module implements Served {
  constructor(public state: ServedState) {}
  current(): ServedState {
    return this.state;
  }
}

/** The seams of one module, each a stand-in unless a test puts another in its place. */
class Seams implements TableAnswerer, MasksSource {
  readonly standIn: ReturnType<typeof standInAnswerer>;
  answerWith?: TableAnswerer["answer"];
  masksWith?: MasksSource["masks"];
  constructor(module: Module) {
    this.standIn = standInAnswerer(module, () => new BadRequest("a request of another setup"));
  }
  get calls(): AnswerCall[] {
    return this.standIn.calls;
  }
  answer(at: Parameters<TableAnswerer["answer"]>[0], requests: Uint8Array): Promise<Uint8Array> {
    return (this.answerWith ?? this.standIn.answer)(at, requests);
  }
  masks(at: Parameters<MasksSource["masks"]>[0]): Promise<Uint8Array> {
    return (this.masksWith ?? standInMasksSource(IPIR_SP_1).masks)(at);
  }
  reset(): void {
    this.answerWith = undefined;
    this.masksWith = undefined;
    this.standIn.calls.length = 0;
  }
}

/** The one line a sync module writes: a refusal as the core's `RouteError`, with its HTTP hint. */
const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

const shieldedWindow = (): ServedState => stateOf("mod-shielded", GENESIS, windowOf(shieldedMainnet(), LATEST - 19, LATEST));
const dustWindow = (era?: number): ServedState => stateOf("mod-dust", GENESIS, windowOf(dustMainnet(), LATEST - 19, LATEST), era);

const shielded = new Module(shieldedWindow());
const dust = new Module(dustWindow());
const seams = { "mod-shielded": new Seams(shielded), "mod-dust": new Seams(dust) };
const errors: unknown[] = [];

function moduleApi(): ModuleApi {
  const routes = new ApiRoutes();
  for (const [id, module] of [
    ["mod-shielded", shielded],
    ["mod-dust", dust],
  ] as const) {
    const registration = routes.open(id);
    const area = areaOf(id);
    registration.registry.binaryQueryRoute({ ...queryRoute(module, seams[id], toError, afterRead), area });
    registration.registry.binaryRoute({ ...masksRoute(module, seams[id], toError), area });
    registration.close();
  }
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, onError: (error) => void errors.push(error) });
}

let api: ModuleApi;
let server: ModuleApiServer;
let base: string;
beforeAll(async () => {
  api = moduleApi();
  server = await listenModuleApi(api, "127.0.0.1:0");
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server?.close();
});

/** An answer as the client reads it: status, headers (names lowercase) and body. */
interface Answer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}

async function send(method: "GET" | "POST", path: string, body?: Uint8Array, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/octet-stream" }), ...headers },
    ...(body === undefined ? {} : { body: body as Uint8Array<ArrayBuffer> }),
  });
  return { status: response.status, headers: Object.fromEntries(response.headers), body: new Uint8Array(await response.arrayBuffer()) };
}
/** The `genesis` parameter every query and masks request carries: the server's own unless a test names another. */
const OWN = `?genesis=${GENESIS}`;
/** The routes' prefix of `module`: its area's. */
const at = (module: SyncModule): string => `/${areaOf(module).name}`;
const query = (module: SyncModule, height: number | string, name: string, body: Uint8Array, search = OWN) => send("POST", `${at(module)}/${height}/query/${name}${search}`, body);
const masksOf = (module: SyncModule, height: number | string, name: string, table: number, block: number, search = OWN, headers: Record<string, string> = {}) =>
  send("GET", `${at(module)}/${height}/masks/${name}/${table}/${block}${search}`, undefined, headers);
const json = (answer: Answer): unknown => JSON.parse(Buffer.from(answer.body).toString("utf8"));

/** The first full call to `name` at the manifest's height, the stand-in's requests for `reads`. */
async function callBody(manifest: Manifest, name: string, reads: RowRead[] = []) {
  const [plan] = planCalls(manifest, name, reads, "full");
  return assembleCall(plan!, standInScheme);
}

/** Asserts `answer` is the refusal `code` with `body`'s `latest` and `manifest`, its header, and the core's headers. */
function expectRefusal(answer: Answer, code: string, latest: number | null, manifest: string, retryAfter?: string): void {
  const rule = ROUTE_REFUSALS.find((r) => r.code === code)!;
  expect(answer.status).toBe(rule.status);
  expect(answer.headers["content-type"]).toBe(JSON_TYPE);
  expect(answer.headers).toMatchObject(CHAIN);
  expect(answer.headers["retry-after"]).toBe(retryAfter);
  const body = json(answer) as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["code", "message", "latest", "manifest"]);
  expect([body.code, body.latest, body.manifest]).toEqual([code, latest, manifest]);
  expect(typeof body.message).toBe("string");
}

const reset = () => {
  shielded.state = shieldedWindow();
  dust.state = dustWindow();
  seams["mod-shielded"].reset();
  seams["mod-dust"].reset();
  errors.length = 0;
};

describe("a full call through the listener", () => {
  it("is the same size on the wire whatever the rows read, one call or two, and its answer too", async () => {
    reset();
    const m = shieldedMainnet();
    const few = await callBody(m, "commitments", [{ table: 0, row: 3 }]);
    const plans = planCalls(m, "commitments", Array.from({ length: 40 }, (_, row) => ({ table: 0, row })), "full");
    expect(plans).toHaveLength(2);
    const bodies = [few.body, ...(await Promise.all(plans.map(async (plan) => (await assembleCall(plan, standInScheme)).body)))];
    const lengths = new Set<string>();
    for (const body of bodies) {
      expect(body.byteLength).toBe(1_287_296);
      const answer = await query("mod-shielded", LATEST, "commitments", body);
      expect(answer.status).toBe(200);
      expect([answer.headers["content-type"], answer.headers.etag]).toEqual(["application/octet-stream", undefined]);
      expect(answer.headers).toMatchObject(CHAIN);
      lengths.add(answer.headers["content-length"]!);
      expect(answer.body.byteLength).toBe(182_400);
    }
    expect([...lengths]).toEqual(["182400"]);
    // Answer i answers request i: the stand-in's digest of the request and its row.
    const answer = await query("mod-shielded", LATEST, "commitments", few.body);
    const layout = callLayout(m, "commitments");
    splitAnswers(few.plan, answer.body).forEach((got, i) => {
      expect(answers(m.profile, layout.rows, layout.cols, { name: "commitments", table: got.table, height: LATEST }, few.requests[i]!.bytes, got.answer)).toBe(true);
    });
  });

  it("a wallet with nothing to read sends one full call per name it queries, each answered, and no short call", async () => {
    reset();
    const m = shieldedMainnet();
    for (const name of syncNames(m)) {
      const plans = planCalls(m, name, [], "full");
      expect(plans).toHaveLength(1);
      const { body } = await assembleCall(plans[0]!, standInScheme);
      const answer = await query("mod-shielded", LATEST, name, body);
      expect([answer.status, answer.body.byteLength]).toEqual([200, callLayout(m, name).answerBodyBytes]);
    }
    // The shielded paths are not queried at a sync: they are needed only to spend.
    expect(seams["mod-shielded"].calls.map((c) => [c.name, c.requests])).toEqual([["commitments", 32]]);
    for (const name of syncNames(m)) expect(planCalls(m, name, [], "short")).toEqual([]);
  });

  it("calls the answerer once per table, in table order, with R requests: 32 at N = 1, 16 at N = 2, 11 at N = 3, 7 at N = 5", async () => {
    reset();
    const fifty = shielded50Million();
    const five = patched(fifty, { top: { height: fifty.height - 1, oldestHeight: fifty.height - 1 }, names: { commitments: { tables: 5, rows: 32_768, cols: 20_480 } } });
    shielded.state = stateOf("mod-shielded", GENESIS, [five, fifty]);
    const recorded: (readonly [number, string, number, number])[] = [];
    for (const [m, name] of [
      [fifty, "commitments"],
      [fifty, "paths"],
      [five, "commitments"],
    ] as const) {
      seams["mod-shielded"].reset();
      const { body } = await callBody(m, name);
      expect((await query("mod-shielded", m.height, name, body)).status).toBe(200);
      for (const c of seams["mod-shielded"].calls) recorded.push([c.height, c.name, c.table, c.requests]);
    }
    expect(recorded).toEqual([
      ...[0, 1, 2].map((k) => [fifty.height, "commitments", k, 11]),
      ...[0, 1].map((k) => [fifty.height, "paths", k, 16]),
      ...[0, 1, 2, 3, 4].map((k) => [five.height, "commitments", k, 7]),
    ]);
    seams["mod-shielded"].reset();
    shielded.state = shieldedWindow();
    expect((await query("mod-shielded", LATEST, "commitments", (await callBody(shieldedMainnet(), "commitments")).body)).status).toBe(200);
    expect(seams["mod-shielded"].calls.map((c) => [c.table, c.requests])).toEqual([[0, 32]]);
  });

  it("answers each height of a split with its own layout, and refuses each height's call at the other as bad-call", async () => {
    reset();
    const m = shieldedMainnet();
    const before = patched(m, { top: { height: LATEST - 1, oldestHeight: LATEST - 1 }, names: { commitments: { tables: 1, rows: 4096 } } });
    const after = patched(m, { top: { height: LATEST, oldestHeight: LATEST - 1 }, names: { commitments: { tables: 2, rows: 2048 } } });
    shielded.state = stateOf("mod-shielded", GENESIS, [before, after]);
    const old = await callBody(before, "commitments");
    const now = await callBody(after, "commitments");
    expect((await query("mod-shielded", LATEST - 1, "commitments", old.body)).status).toBe(200);
    expect((await query("mod-shielded", LATEST, "commitments", now.body)).status).toBe(200);
    expect(seams["mod-shielded"].calls.map((c) => [c.height, c.table, c.requests])).toEqual([
      [LATEST - 1, 0, 32],
      [LATEST, 0, 16],
      [LATEST, 1, 16],
    ]);
    expectRefusal(await query("mod-shielded", LATEST, "commitments", old.body), "bad-call", LATEST, "/shielded/3605000/manifest");
    expectRefusal(await query("mod-shielded", LATEST - 1, "commitments", now.body), "bad-call", LATEST, "/shielded/3605000/manifest");
  });
});

describe("a short call through the listener", () => {
  /** The route's parameters of a call: the server's genesis, and a short call's counts. */
  const paramsOf = (plan: PlannedCall): string => {
    const counts = countsParameter(plan.layout);
    return counts === undefined ? OWN : `${OWN}&counts=${counts}`;
  };

  it("sends only its requests and gets only their answers: one at N = 1; at N = 3 the tables its counts name", async () => {
    reset();
    const m = shieldedMainnet();
    const [one] = planCalls(m, "commitments", [{ table: 0, row: 3 }], "short");
    const sent = await assembleCall(one!, standInScheme);
    expect(paramsOf(one!)).toBe(`${OWN}&counts=1`);
    const answer = await query("mod-shielded", LATEST, "commitments", sent.body, paramsOf(one!));
    expect([answer.status, sent.body.byteLength, answer.headers["content-length"], answer.headers["content-type"]]).toEqual([200, 40_228, "5700", "application/octet-stream"]);
    const layout = callLayout(m, "commitments");
    const [got] = splitAnswers(one!, answer.body);
    expect(answers(m.profile, layout.rows, layout.cols, { name: "commitments", table: 0, height: LATEST }, sent.requests[0]!.bytes, got!.answer)).toBe(true);

    const fifty = shielded50Million();
    shielded.state = stateOf("mod-shielded", GENESIS, [fifty]);
    seams["mod-shielded"].reset();
    const sizes: (readonly [string, number, string | undefined])[] = [];
    for (const reads of [[{ table: 2, row: 40 }], [{ table: 0, row: 1 }, { table: 2, row: 40 }, { table: 0, row: 2 }]]) {
      const [plan] = planCalls(fifty, "commitments", reads, "short");
      const { body } = await assembleCall(plan!, standInScheme);
      const answered = await query("mod-shielded", fifty.height, "commitments", body, paramsOf(plan!));
      expect(answered.status).toBe(200);
      sizes.push([countsParameter(plan!.layout)!, body.byteLength, answered.headers["content-length"]]);
    }
    expect(sizes).toEqual([
      ["0,0,1", 153_124, "112708"],
      ["2,0,1", 459_372, "338124"],
    ]);
    expect(seams["mod-shielded"].calls.map((c) => [c.table, c.requests])).toEqual([
      [2, 1],
      [0, 2],
      [2, 1],
    ]);
  });

  it("is refused bad-call when its counts or its length do not fit the height, and 400 when its counts are not counts", async () => {
    reset();
    const m = shieldedMainnet();
    const { body } = await assembleCall(planCalls(m, "commitments", [{ table: 0, row: 3 }], "short")[0]!, standInScheme);
    for (const counts of ["2", "1,0", "33", "0"]) {
      expectRefusal(await query("mod-shielded", LATEST, "commitments", body, `${OWN}&counts=${counts}`), "bad-call", LATEST, LATEST_MANIFEST);
    }
    for (const counts of ["", "1,,0", "x", "01"]) {
      const answer = await query("mod-shielded", LATEST, "commitments", body, `${OWN}&counts=${counts}`);
      expect([answer.status, (json(answer) as { error: { code: string } }).error.code]).toEqual([400, "invalid-request"]);
    }
    // The masks route takes no counts.
    expect((await masksOf("mod-shielded", LATEST, "commitments", 0, 0, `${OWN}&counts=1`)).status).toBe(400);
    // A short call at a height outside the window is the height's refusal.
    expectRefusal(await query("mod-shielded", LATEST - 20, "commitments", body, `${OWN}&counts=1`), "height-gone", LATEST, LATEST_MANIFEST);
    expect(seams["mod-shielded"].calls).toEqual([]);
  });
});

describe("each refusal through the listener, on the query route and on the masks route", () => {

  it("not-ready: 503 with Retry-After, latest null, whatever the height or the body", async () => {
    reset();
    shielded.state = stateOf("mod-shielded", GENESIS, []);
    for (const [height, body] of [
      [LATEST, new Uint8Array(1_287_296)],
      [0, new Uint8Array(0)],
      [LATEST + 100, new Uint8Array(5)],
    ] as const) {
      expectRefusal(await query("mod-shielded", height, "commitments", body), "not-ready", null, "/shielded/manifest", "5");
      expectRefusal(await masksOf("mod-shielded", height, "commitments", 0, 0), "not-ready", null, "/shielded/manifest", "5");
    }
    expect(seams["mod-shielded"].calls).toEqual([]);
  });

  it("height-gone: 410 at oldest − 1, the height a window of 20 has just left, and at a height of the old era's window", async () => {
    reset();
    const { body } = await callBody(shieldedMainnet(), "commitments");
    for (const height of [LATEST - 20, 0]) {
      expectRefusal(await query("mod-shielded", height, "commitments", body), "height-gone", LATEST, LATEST_MANIFEST);
      expectRefusal(await masksOf("mod-shielded", height, "commitments", 0, 0), "height-gone", LATEST, LATEST_MANIFEST);
    }
    // A body of the wrong length at a height outside the window is the height's refusal.
    expectRefusal(await query("mod-shielded", LATEST - 20, "commitments", new Uint8Array(7)), "height-gone", LATEST, LATEST_MANIFEST);
    // The oldest and the latest are answered.
    for (const height of [LATEST - 19, LATEST]) {
      expect((await query("mod-shielded", height, "commitments", body)).status).toBe(200);
      expect((await masksOf("mod-shielded", height, "commitments", 0, 0)).status).toBe(200);
    }
  });

  it("height-ahead: 409 with Retry-After at latest + 1", async () => {
    reset();
    const { body } = await callBody(shieldedMainnet(), "commitments");
    expectRefusal(await query("mod-shielded", LATEST + 1, "commitments", body), "height-ahead", LATEST, LATEST_MANIFEST, "2");
    expectRefusal(await masksOf("mod-shielded", LATEST + 1, "commitments", 0, 0), "height-ahead", LATEST, LATEST_MANIFEST, "2");
  });

  it("a window of one height (just after a start) answers that height only", async () => {
    reset();
    shielded.state = stateOf("mod-shielded", GENESIS, [shieldedMainnet()]);
    const { body } = await callBody(shieldedMainnet(), "commitments");
    expect((await query("mod-shielded", LATEST, "commitments", body)).status).toBe(200);
    expectRefusal(await query("mod-shielded", LATEST - 1, "commitments", body), "height-gone", LATEST, LATEST_MANIFEST);
    expectRefusal(await query("mod-shielded", LATEST + 1, "commitments", body), "height-ahead", LATEST, LATEST_MANIFEST, "2");
  });

  it("era-changed: 410 from mod-dust below the era's first height, before height-gone; never from mod-shielded", async () => {
    reset();
    const era = LATEST - 5;
    dust.state = dustWindow(era);
    const { body } = await callBody(dustMainnet(), "first-coins");
    for (const height of [era - 1, LATEST - 19, 1000]) {
      expectRefusal(await query("mod-dust", height, "first-coins", body), "era-changed", LATEST, "/dust/3605000/manifest");
      expectRefusal(await masksOf("mod-dust", height, "first-coins", 0, 0), "era-changed", LATEST, "/dust/3605000/manifest");
    }
    expect((await query("mod-dust", era, "first-coins", body)).status).toBe(200);
    // mod-shielded has no era: a height below the window is height-gone.
    expectRefusal(await query("mod-shielded", 1000, "commitments", body), "height-gone", LATEST, LATEST_MANIFEST);
  });

  it("a wallet of a restarted chain: without its genesis the request is 400, with it chain-changed, at a height the new window holds", async () => {
    reset();
    // The old chain's wallet holds a call built at a height the new chain's window also has.
    const { body } = await callBody(shieldedMainnet(), "commitments");
    for (const answer of [await query("mod-shielded", LATEST, "commitments", body, ""), await masksOf("mod-shielded", LATEST, "commitments", 0, 0, "")]) {
      expect([answer.status, (json(answer) as { error: { code: string; message: string } }).error]).toEqual([
        400,
        { code: "invalid-request", message: expect.stringMatching(/^input\/genesis: /) },
      ]);
    }
    expectRefusal(await query("mod-shielded", LATEST, "commitments", body, `?genesis=${OTHER_GENESIS}`), "chain-changed", LATEST, LATEST_MANIFEST);
    expect(seams["mod-shielded"].calls).toEqual([]);
  });

  it("chain-changed: 410 when the request names another genesis, before the height; the server's own genesis passes", async () => {
    reset();
    const { body } = await callBody(shieldedMainnet(), "commitments");
    for (const height of [LATEST, 0, LATEST + 1]) {
      expectRefusal(await query("mod-shielded", height, "commitments", body, `?genesis=${OTHER_GENESIS}`), "chain-changed", LATEST, LATEST_MANIFEST);
      expectRefusal(await masksOf("mod-shielded", height, "commitments", 0, 0, `?genesis=${OTHER_GENESIS}`), "chain-changed", LATEST, LATEST_MANIFEST);
    }
    expect((await query("mod-shielded", LATEST, "commitments", body, `?genesis=${GENESIS}`)).status).toBe(200);
    expect((await masksOf("mod-shielded", LATEST, "commitments", 0, 0, `?genesis=${GENESIS}`)).status).toBe(200);
  });

  it("bad-call: 400 for a body one byte short, one byte long, empty, and one the answerer refuses", async () => {
    reset();
    const { body } = await callBody(shieldedMainnet(), "commitments");
    const long = new Uint8Array(body.byteLength + 1);
    long.set(body);
    const refused = body.slice();
    refused[40_228 * 31] = 0;
    for (const sent of [body.subarray(1), long, new Uint8Array(0), refused]) {
      expectRefusal(await query("mod-shielded", LATEST, "commitments", sent), "bad-call", LATEST, LATEST_MANIFEST);
    }
    expect(json(await query("mod-shielded", LATEST, "commitments", refused))).toMatchObject({
      message: "a request of the call is not one the scheme answers at this height; the latest height is 3605000",
    });
    // Only the bodies of the right length reached the answerer: the refused one, sent twice.
    expect(seams["mod-shielded"].calls).toHaveLength(2);
  });
});

describe("404: what a route does not serve", () => {
  it("answers 404 in the core's envelope for a name with no table, a name absent at that height, a table or a block past the served", async () => {
    reset();
    const m = shieldedMainnet();
    const without = patched(m, { names: { nullifiers: null } });
    shielded.state = stateOf("mod-shielded", GENESIS, [patched(m, { top: { height: LATEST - 1, oldestHeight: LATEST - 1 } }), without]);
    const { body } = await callBody(m, "commitments");
    const notFound = (answer: Answer, message: string) => {
      expect([answer.status, answer.headers["content-type"], json(answer)]).toEqual([404, JSON_TYPE, { error: { code: "not-found", message } }]);
      expect(answer.headers).toMatchObject(CHAIN);
    };
    const noName = "this module serves no table of that name at this height";
    notFound(await query("mod-shielded", LATEST, "date-map", body), noName);
    notFound(await query("mod-shielded", LATEST, "nullifiers", body), noName);
    notFound(await masksOf("mod-shielded", LATEST, "nullifiers", 0, 0), noName);
    notFound(await query("mod-dust", LATEST, "commitments", body), noName);
    // At the height before, the submodule was there.
    expect((await masksOf("mod-shielded", LATEST - 1, "nullifiers", 0, 0)).status).toBe(200);
    notFound(await masksOf("mod-shielded", LATEST, "commitments", 1, 0), "that name has no such table at this height");
    notFound(await masksOf("mod-shielded", LATEST, "commitments", 0, 1), "that table serves no such column block at this height");
    notFound(await masksOf("mod-shielded", LATEST, "paths", 0, 2), "that table serves no such column block at this height");
  });
});

describe("the core's own answers on these routes, as the client documents state them", () => {
  it("refuses a body one byte over the route's limit with 413 request-too-large in the core's envelope, without calling the handler", async () => {
    reset();
    const limit = callLimits(IPIR_SP_1).maxRequestBytes;
    const answer = await api.answer({ method: "POST", path: `/shielded/${LATEST}/query/commitments`, body: new Uint8Array(limit + 1) });
    expect([answer.status, JSON.parse(answer.body as string)]).toEqual([413, { error: { code: "request-too-large", message: `the request body is larger than ${limit} bytes` } }]);
    expect(seams["mod-shielded"].calls).toEqual([]);
    // At the limit the body is read, and refused by its length at the height.
    const atLimit = await api.answer({ method: "POST", path: `/shielded/${LATEST}/query/commitments`, query: new URLSearchParams({ genesis: GENESIS }), body: new Uint8Array(limit) });
    expect([atLimit.status, (JSON.parse(atLimit.body as string) as { code: string }).code]).toEqual([400, "bad-call"]);
  });

  it("reads the body, up to the route's limit, before the route checks the height: one byte over is 413 even at a height refused", async () => {
    reset();
    const limit = callLimits(IPIR_SP_1).maxRequestBytes;
    const genesis = new URLSearchParams({ genesis: GENESIS });
    for (const height of [LATEST - 20, LATEST + 1]) {
      const path = `/shielded/${height}/query/commitments`;
      const over = await api.answer({ method: "POST", path, query: genesis, body: new Uint8Array(limit + 1) });
      expect([over.status, (JSON.parse(over.body as string) as { error: { code: string } }).error.code]).toEqual([413, "request-too-large"]);
      // At the limit the body is received whole, then refused by its height, as an empty body is.
      for (const length of [limit, 0]) {
        const at = await api.answer({ method: "POST", path, query: genesis, body: new Uint8Array(length) });
        expect([at.status, (JSON.parse(at.body as string) as { code: string }).code]).toEqual(height < LATEST ? [410, "height-gone"] : [409, "height-ahead"]);
      }
    }
    // With no height published, the same: 413 over the limit, not-ready at it.
    shielded.state = stateOf("mod-shielded", GENESIS, []);
    const path = `/shielded/${LATEST}/query/commitments`;
    expect((await api.answer({ method: "POST", path, query: genesis, body: new Uint8Array(limit + 1) })).status).toBe(413);
    expect((await api.answer({ method: "POST", path, query: genesis, body: new Uint8Array(limit) })).status).toBe(503);
    expect(seams["mod-shielded"].calls).toEqual([]);
  });

  it("answers a GET on the query route 405 with Allow: POST, and a height that is no integer 400 invalid-request", async () => {
    reset();
    const get = await send("GET", `/shielded/${LATEST}/query/commitments`);
    expect([get.status, get.headers.allow, (json(get) as { error: { code: string } }).error.code]).toEqual([405, "POST", "method-not-allowed"]);
    const post = await send("POST", `/shielded/${LATEST}/masks/commitments/0/0`, new Uint8Array(1));
    expect([post.status, post.headers.allow]).toEqual([405, "GET"]);
    for (const height of ["abc", "1.5", "-1"]) {
      const answer = await query("mod-shielded", height, "commitments", new Uint8Array(0));
      expect([answer.status, (json(answer) as { error: { code: string } }).error.code]).toEqual([400, "invalid-request"]);
      const masks = await masksOf("mod-shielded", height, "commitments", 0, 0);
      expect(masks.status).toBe(400);
    }
    for (const search of ["?genesis=XYZ", `?genesis=${OTHER_GENESIS.toUpperCase()}`, "?other=1"]) {
      expect((await query("mod-shielded", LATEST, "commitments", new Uint8Array(0), search)).status).toBe(400);
    }
    expect(seams["mod-shielded"].calls).toEqual([]);
  });
});

describe("the masks route through the listener", () => {
  it("serves every block masksToDownload and nullifierReadMasks list for the vector manifests: 14,848 bytes, the source's", async () => {
    reset();
    for (const [module, manifest] of [
      ["mod-shielded", shieldedMainnet()],
      ["mod-dust", dustMainnet()],
      ["mod-shielded", shielded50Million()],
    ] as const) {
      const holder = module === "mod-shielded" ? shielded : dust;
      holder.state = stateOf(module, GENESIS, [manifest]);
      const parts = [...masksToDownload(manifest), ...(manifest.names.nullifiers === undefined ? [] : nullifierReadMasks(manifest))];
      expect(parts.length).toBeGreaterThan(0);
      for (const part of parts) {
        const answer = await send("GET", `${at(module)}/${part.route}${OWN}`);
        expect([answer.status, answer.headers["content-type"], answer.headers["accept-ranges"], answer.headers.etag]).toEqual([200, "application/octet-stream", "bytes", undefined]);
        expect(answer.body).toEqual(standInMasks(IPIR_SP_1, { name: part.name, table: part.table, block: part.block, height: manifest.height }));
      }
    }
  });

  it("answers a Range with 206 and the bytes asked; If-Match * passes and a tag fails, the masks having no ETag", async () => {
    reset();
    const whole = standInMasks(IPIR_SP_1, { name: "paths", table: 0, block: 1, height: LATEST });
    const part = await masksOf("mod-shielded", LATEST, "paths", 0, 1, OWN, { range: "bytes=100-199" });
    expect([part.status, part.headers["content-range"], part.body]).toEqual([206, "bytes 100-199/14848", whole.subarray(100, 200)]);
    expect((await masksOf("mod-shielded", LATEST, "paths", 0, 1, OWN, { "if-match": "*" })).status).toBe(200);
    const tagged = await masksOf("mod-shielded", LATEST, "paths", 0, 1, OWN, { "if-match": `"${"0".repeat(64)}"` });
    expect([tagged.status, (json(tagged) as { error: { code: string } }).error.code]).toEqual([412, "precondition-failed"]);
  });
});

describe("the seams' contract", () => {
  it("answers 500 and sends none of an answer buffer of another length, or of masks of another length", async () => {
    reset();
    const { body } = await callBody(shieldedMainnet(), "commitments");
    seams["mod-shielded"].answerWith = async () => new Uint8Array(32 * 5_700 - 1);
    const answer = await query("mod-shielded", LATEST, "commitments", body);
    expect([answer.status, json(answer)]).toEqual([500, { error: { code: "internal-error", message: "the module API could not answer the request" } }]);
    seams["mod-shielded"].masksWith = async () => new Uint8Array(14_849);
    const masks = await masksOf("mod-shielded", LATEST, "commitments", 0, 0);
    expect([masks.status, (json(masks) as { error: { code: string } }).error.code]).toEqual([500, "internal-error"]);
    expect(errors.map((error) => (error as Error).message)).toEqual([
      "table 0 of commitments answered 182399 bytes, not 32 answers of 5700 bytes",
      "the masks of block 0 of table 0 of commitments at height 3605000 are 14849 bytes, not 14848",
    ]);
  });

  it("answers HeightLeft from the answerer with height-gone at the latest height read again", async () => {
    reset();
    const { body } = await callBody(shieldedMainnet(), "commitments");
    seams["mod-shielded"].answerWith = async () => {
      shielded.state = stateOf("mod-shielded", GENESIS, windowOf(shieldedMainnet(), LATEST - 18, LATEST + 1));
      throw new HeightLeft("the window moved on");
    };
    expectRefusal(await query("mod-shielded", LATEST - 19, "commitments", body), "height-gone", LATEST + 1, "/shielded/3605001/manifest");
  });
});

describe("the route objects fit the core's types", () => {
  it("are accepted where BinaryQueryRoute and BinaryRoute are, and a RouteRefusal's fields where RouteError's arguments are", () => {
    const module = new Module(shieldedWindow());
    const area = SHIELDED_AREA;
    const q: BinaryQueryRoute<typeof QUERY_INPUT> = { ...queryRoute(module, seams["mod-shielded"], toError, afterRead), area };
    const m: BinaryRoute<typeof MASKS_INPUT> = { ...masksRoute(module, seams["mod-shielded"], toError), area };
    const anyQ: AnyBinaryQueryRoute = q;
    const anyM: AnyBinaryRoute = m;
    expect([anyQ.name, anyM.name]).toEqual(["query", "masks"]);
    for (const rule of ROUTE_REFUSALS) {
      const refusal: RouteRefusal = { status: rule.status, code: rule.code, kind: rule.kind, message: "m", headers: rule.header ? { [rule.header]: "1" } : {}, ...(rule.body ? { body: { code: rule.code, message: "m", latest: 1, manifest: "/x" } } : {}) };
      const args: ConstructorParameters<typeof RouteError> = [refusal.kind, refusal.code, refusal.message, { http: { status: refusal.status, headers: refusal.headers, body: refusal.body } }];
      const error = new RouteError(...args);
      expect([error.kind, error.code, error.http?.status, error.http?.body]).toEqual([rule.kind, rule.code, rule.status, refusal.body]);
    }
  });
});
