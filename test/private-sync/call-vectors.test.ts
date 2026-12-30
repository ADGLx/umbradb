import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadHandle } from "../../src/db/api.js";
import { waitForHeight } from "../../src/modules/middleware.js";
import { afterRead, RouteError } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import {
  answerRange,
  assembleCall,
  BadRequest,
  blockMasksBytes,
  type CallChoice,
  type CallLayout,
  callLayout,
  countsParameter,
  HeightBusy,
  type Manifest,
  masksRoute,
  masksToDownload,
  nullifierReadMasks,
  planCalls,
  type PlannedCall,
  queryNames,
  queryRoute,
  type RouteRefusal,
  requestRange,
  type RowRead,
  type Served,
  type ServedState,
  ServerBusy,
  type SyncModule,
  type TableAnswerer,
} from "../../src/private-sync/tables/index.js";
import { readVector, type Side, send, writeVector } from "./http-vectors.js";
import { dustMainnet, shielded50Million, shieldedMainnet, vectorManifest } from "./tables/manifests.js";
import { seeded, TINY } from "./tables/random.js";
import { standInAnswerer, standInMasksSource, standInScheme } from "./tables/stand-in.js";
import { tinyDust, tinyShielded } from "./tables/tiny.js";
import { areaOf, stateOf, windowOf } from "./tables/windows.js";

/**
 * The vectors of the calls (full and short), the masks route and the refusals, `./vectors/calls/`: the JSON files a client runs
 * its own code against, and HTTP/1.1 exchanges (`*.txt`, the format of `./http-vectors.ts`) sent byte for byte to
 * UmbraDB's listener. Each JSON vector is computed here from the table layer's code and compared with the committed
 * file; each exchange is sent and its answer compared. `UMBRADB_WRITE_VECTORS=1` writes them instead (for a change
 * of the layer, reviewed in the diff).
 *
 * The exchanges use the small test profile `tiny` (ring 16, 8 requests a call), named so in each: a real call is
 * 1.3 MB at the smallest shape. The scheme is the stand-in of `./tables/stand-in.ts`, which hides nothing.
 */

const VECTORS = path.join(path.dirname(fileURLToPath(import.meta.url)), "vectors", "calls");
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";

/** JSON as the vectors write it: two spaces, an array of numbers on one line. */
export function vectorText(value: unknown): string {
  return `${JSON.stringify(value, null, 2).replace(/\[\s*([-\d.,\s]*?)\s*\]/g, (_, inner: string) => `[${inner.replace(/\s+/g, " ").replace(/ ,/g, ",")}]`)}\n`;
}

/** The committed vector `file`, or the computed one written in its place. */
function vector(file: string, computed: unknown): unknown {
  if (WRITE) writeFileSync(path.join(VECTORS, file), vectorText(computed));
  return JSON.parse(readFileSync(path.join(VECTORS, file), "utf8"));
}

const MANIFESTS: readonly (readonly [string, SyncModule, () => Manifest])[] = [
  ["shielded-mainnet.json", "mod-shielded", shieldedMainnet],
  ["dust-mainnet.json", "mod-dust", dustMainnet],
  ["shielded-50-million.json", "mod-shielded", shielded50Million],
];

/** A seeded source in the planner's form: mulberry32, a row ⌊next() × rows⌋. */
const seededSource = (seed: number) => {
  const random = seeded(seed);
  return (bound: number) => random.int(0, bound - 1);
};

/**
 * The figures of `ipir-sp-1` as its formulas give them, written here and not taken from the table layer, so a vector
 * recorded from the layer is checked against something it did not compute: a request is 36 + 27,648 + ⌈49 × rows / 8⌉
 * bytes, an answer 36 + 32 + ⌈22 × cols / 8⌉, a full call ⌈32 / N⌉ requests to each table.
 */
const BY_HAND = {
  request: (rows: number) => 36 + 27_648 + Math.ceil((49 * rows) / 8),
  answer: (cols: number) => 36 + 32 + Math.ceil((22 * cols) / 8),
  perTable: (tables: number) => Math.ceil(32 / tables),
  /** [start, end) of each of `counts` requests (or answers) of `size` bytes, end to end in table order. */
  ranges: (counts: readonly number[], size: number) => Array.from({ length: counts.reduce((a, b) => a + b, 0) }, (_, i) => [i * size, (i + 1) * size]),
};

/** mulberry32 as plans.json's description states it, written from that text, for a client's check of the dummies. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * A planned call as the vector writes it: a short call's `counts` parameter (none for the full call), per table its
 * rows, and how many of them (the first) are the wallet's.
 */
const planned = (plan: PlannedCall) => {
  const share = (k: number) => plan.requests.filter((q) => q.table === k);
  const counts = countsParameter(plan.layout);
  return {
    ...(counts === undefined ? {} : { counts }),
    rows: Array.from({ length: plan.layout.tables }, (_, k) => share(k).map((q) => q.row)),
    real: Array.from({ length: plan.layout.tables }, (_, k) => share(k).filter((q) => q.real).length),
  };
};

describe("the JSON vectors of calls and masks", () => {
  it("layouts.json: per vector manifest and name with a table, N, R, both lengths, both totals and each request's and answer's bytes", () => {
    const computed = {
      description:
        "A call's layout per manifest of test/private-sync/vectors/manifest/ and per name with a table: N tables, R requests to each in the full call, the length of one request and one answer, the full call's body and its answer's body, and the bytes [start, end) of request and answer i of table k, in the call's order (table 0's R requests, then table 1's). `shortCalls`: two short calls of the name, one request to the last table, and half of R to table 0 with one to the last; each with its `counts` parameter, its requests, both lengths and the bytes of each request and answer in its order (table 0's, then table 1's, as many as the counts name). The figures were recorded from the table layer's code; test/private-sync/call-vectors.test.ts checks each against the profile's formulas written out in the test (a request 36 + 27,648 + ⌈49 × rows / 8⌉ bytes, an answer 36 + 32 + ⌈22 × cols / 8⌉, R = ⌈32 / N⌉, the ranges end to end).",
      layouts: MANIFESTS.map(([file, module, manifest]) => {
        const m = manifest();
        return {
          module,
          manifest: file,
          height: m.height,
          names: queryNames(m).map((name) => {
            const l = callLayout(m, name);
            const rangesOf = (layout: CallLayout, range: typeof requestRange) =>
              layout.counts.flatMap((count, k) => Array.from({ length: count }, (_, i) => range(layout, k, i)));
            const each = (range: typeof requestRange) => rangesOf(l, range);
            const last = Array.from({ length: l.tables }, (_, k) => (k === l.tables - 1 ? 1 : 0));
            const firstAndLast = l.tables === 1 ? [Math.ceil(l.requestsPerTable / 2)] : last.map((c, k) => (k === 0 ? Math.ceil(l.requestsPerTable / 2) : c));
            const shortCalls = [last, firstAndLast].map((counts) => {
              const s = callLayout(m, name, counts);
              return {
                counts: countsParameter(s),
                requests: s.requests,
                bodyBytes: s.bodyBytes,
                answerBodyBytes: s.answerBodyBytes,
                requestRanges: rangesOf(s, requestRange),
                answerRanges: rangesOf(s, answerRange),
              };
            });
            return {
              name,
              tables: l.tables,
              requestsPerTable: l.requestsPerTable,
              requests: l.requests,
              rows: l.rows,
              cols: l.cols,
              requestBytes: l.requestBytes,
              answerBytes: l.answerBytes,
              bodyBytes: l.bodyBytes,
              answerBodyBytes: l.answerBodyBytes,
              requestRanges: each(requestRange),
              answerRanges: each(answerRange),
              shortCalls,
            };
          }),
        };
      }),
    };
    const committed = vector("layouts.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    // Read as a client: every name of every manifest has its layout, and every figure is the formulas' (BY_HAND).
    for (const entry of committed.layouts) {
      const m = vectorManifest(entry.module as SyncModule, entry.manifest);
      expect(entry.names.map((n) => n.name)).toEqual(queryNames(m));
      for (const v of entry.names) {
        const { tables, rows, cols } = m.names[v.name]!;
        const r = BY_HAND.perTable(tables!);
        const [request, answer] = [BY_HAND.request(rows!), BY_HAND.answer(cols!)];
        const full = Array<number>(tables!).fill(r);
        expect([v.tables, v.requestsPerTable, v.requests, v.rows, v.cols]).toEqual([tables, r, tables! * r, rows, cols]);
        expect([v.requestBytes, v.answerBytes, v.bodyBytes, v.answerBodyBytes]).toEqual([request, answer, tables! * r * request, tables! * r * answer]);
        expect([v.requestRanges, v.answerRanges]).toEqual([BY_HAND.ranges(full, request), BY_HAND.ranges(full, answer)]);
        for (const short of v.shortCalls) {
          const counts = short.counts!.split(",").map(Number);
          const sum = counts.reduce((a, b) => a + b, 0);
          expect(counts.length === tables && counts.every((c) => c >= 0 && c <= r) && sum > 0).toBe(true);
          expect([short.requests, short.bodyBytes, short.answerBodyBytes]).toEqual([sum, sum * request, sum * answer]);
          expect([short.requestRanges, short.answerRanges]).toEqual([BY_HAND.ranges(counts, request), BY_HAND.ranges(counts, answer)]);
        }
      }
    }
  });

  it("plans.json: read sets and the calls they give under a seeded random source", () => {
    type PlanCase = { module: SyncModule; manifest: string; name: string; call: CallChoice; seed?: number; reads: [number, number][]; calls: ReturnType<typeof planned>[] };
    const cases: PlanCase[] = [];
    let seed = 1;
    for (const call of ["full", "short"] as const) {
      for (const [file, module, manifest] of MANIFESTS) {
        const m = manifest();
        for (const name of queryNames(m)) {
          const l = callLayout(m, name);
          const readSets: RowRead[][] = [
            [],
            [{ table: l.tables - 1, row: l.rows - 1 }],
            Array.from({ length: l.requestsPerTable + 1 }, (_, i) => ({ table: 0, row: 2 * i })),
            Array.from({ length: 2 * l.tables }, (_, i) => ({ table: i % l.tables, row: 100 + i })),
          ];
          for (const reads of readSets) {
            const base = { module, manifest: file, name, call };
            const plans = call === "full" ? planCalls(m, name, reads, call, seededSource(seed)) : planCalls(m, name, reads, call);
            cases.push({ ...base, ...(call === "full" ? { seed: seed++ } : {}), reads: reads.map((q) => [q.table, q.row]), calls: plans.map(planned) });
          }
        }
      }
    }
    const computed = {
      description:
        "Read sets (each [table, row]) and the calls they give, full or short (`call`). Per call and per table: its rows, in the call's order, and how many of them, the first, are the wallet's; the others are dummies. Each table and row is read once, at most R rows of a table a call, so a table with more than R rows read gives another call. A full call has R rows in every table, the wallet's first, and is sent even for no read. A short call has the wallet's rows alone, names them in its `counts` parameter (none when it is R to every table), and is not sent for no read. The dummies here come from a seeded source so the vector can be checked: mulberry32 seeded with `seed` (a = seed; next: a += 0x6d2b79f5, t = imul(a ^ a >>> 15, a | 1), t ^= t + imul(t ^ t >>> 7, t | 61), ((t ^ t >>> 14) >>> 0) / 2^32), a dummy's row being floor(next() × rows), drawn in the call's order. A wallet draws them from a cryptographic source instead. The calls were recorded from the table layer's planner; test/private-sync/call-vectors.test.ts plans each case again from these rules alone, its dummies drawn with mulberry32 as stated here, and compares every row.",
      cases,
    };
    const committed = vector("plans.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    for (const c of committed.cases) {
      const m = vectorManifest(c.module, c.manifest);
      const l = callLayout(m, c.name);
      if (c.call === "short" && c.reads.length === 0) expect(c.calls).toEqual([]);
      for (const call of c.calls) {
        const lengths = call.rows.map((rows) => rows.length);
        if (c.call === "full") expect(lengths).toEqual(Array(l.tables).fill(l.requestsPerTable));
        else {
          expect(call.real).toEqual(lengths);
          expect(lengths.every((n) => n <= l.requestsPerTable) && lengths.some((n) => n > 0)).toBe(true);
          expect(call.counts).toBe(lengths.every((n) => n === l.requestsPerTable) ? undefined : lengths.join(","));
        }
        expect(call.rows.flat().every((row) => row >= 0 && row < l.rows)).toBe(true);
      }
      const real = c.calls.flatMap((call) => call.rows.flatMap((rows, k) => rows.slice(0, call.real[k]).map((row) => `${k}/${row}`)));
      expect(real.sort()).toEqual(c.reads.map(([k, row]) => `${k}/${row}`).sort());
      // The calls planned again from the description's rules alone, without the table layer's planner.
      const tables = m.names[c.name]!.tables!;
      const rows = m.names[c.name]!.rows!;
      const r = BY_HAND.perTable(tables);
      const wanted = Array.from({ length: tables }, (_, k) => [...new Set(c.reads.filter(([t]) => t === k).map(([, row]) => row))]);
      const needed = Math.max(0, ...wanted.map((own) => Math.ceil(own.length / r)));
      const next = mulberry32(c.seed ?? 0);
      const again = Array.from({ length: c.call === "full" ? Math.max(1, needed) : needed }, (_, call) => {
        const own = wanted.map((list) => list.slice(call * r, (call + 1) * r));
        const byTable = own.map((list) => (c.call === "full" ? [...list, ...Array.from({ length: r - list.length }, () => Math.floor(next() * rows))] : list));
        const counts = own.map((list) => list.length);
        return {
          ...(c.call === "short" && !counts.every((n) => n === r) ? { counts: counts.join(",") } : {}),
          rows: byTable,
          real: counts,
        };
      });
      expect(c.calls).toEqual(again);
    }
  });

  it("masks.json: per manifest, the route of every block of masks a wallet downloads at a sync and to read where a coin was spent", () => {
    const computed = {
      description:
        "Per manifest: the length of one column block's masks, and the route parts (after the module's prefix) of every block a wallet downloads at a sync (`sync`) and of every block it downloads to read where a coin was spent (`history`, the nullifier table's; none for Dust). The list depends on the manifest alone. Recorded from the table layer's code (`masksToDownload`, `nullifierReadMasks`); the test checks each part's height, name, table and block against the manifest's tables and columns, and the manifest's own vectors test which blocks hold records.",
      masks: MANIFESTS.map(([file, module, manifest]) => {
        const m = manifest();
        return {
          module,
          manifest: file,
          height: m.height,
          blockBytes: blockMasksBytes(m.profile),
          sync: masksToDownload(m).map((p) => p.route),
          history: m.names.nullifiers === undefined ? [] : nullifierReadMasks(m).map((p) => p.route),
        };
      }),
    };
    const committed = vector("masks.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    expect(committed.masks.map((v) => [v.sync.length, v.history.length])).toEqual([
      [3, 1],
      [5, 0],
      // At 50 million outputs the nullifier table is one table of 23 blocks holding records.
      [76, 23],
    ]);
    for (const v of committed.masks) {
      const m = vectorManifest(v.module as SyncModule, v.manifest);
      for (const route of [...v.sync, ...v.history]) {
        const [height, masks, name, table, block] = route.split("/");
        const entry = m.names[name!]!;
        expect([Number(height), masks]).toEqual([m.height, "masks"]);
        expect(Number(table)).toBeLessThan(entry.tables!);
        expect(Number(block)).toBeLessThan(entry.cols! / m.profile.ring);
      }
      expect(new Set(v.sync).size).toBe(v.sync.length);
      expect(v.history.every((route) => route.split("/")[2] === "nullifiers")).toBe(true);
    }
  });
});

/** A module whose state a vector sets. */
class Module implements Served {
  constructor(public state: ServedState) {}
  current(): ServedState {
    return this.state;
  }
}

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/**
 * A module API serving `mod-shielded` and `mod-dust` at committed height `height`, their seams the stand-in. With
 * `waitMs`, its routes hold a request for the next height for that long, as the modules' own do.
 */
function serving(height: bigint, profile = shieldedMainnet().profile, waitMs?: number) {
  const modules = { "mod-shielded": new Module(stateOf("mod-shielded", "0".repeat(64), [])), "mod-dust": new Module(stateOf("mod-dust", "0".repeat(64), [])) };
  const busy: { now: "server-busy" | "height-busy" | undefined } = { now: undefined };
  const routes = new ApiRoutes();
  for (const id of ["mod-shielded", "mod-dust"] as const) {
    const registration = routes.open(id);
    const standIn = standInAnswerer(modules[id], () => new BadRequest("a request of another setup"));
    // A seam as busy as a case says: as many answers are being made as the server takes at a time; or every table asked
    // needs a copy, and as many copies are being made as are at a time.
    const answerer: TableAnswerer = {
      answer: (at, requests) => {
        if (busy.now === "server-busy") return Promise.reject(new ServerBusy("as many answers as are made at a time"));
        if (busy.now === "height-busy") return Promise.reject(new HeightBusy("as many copies as are made at a time"));
        return standIn.answer(at, requests);
      },
    };
    const area = areaOf(id);
    const wait = waitMs === undefined ? {} : { middleware: [waitForHeight<{ height: number }>(({ input }) => input.height)] };
    if (waitMs !== undefined) registration.registry.servedHeight(() => modules[id].state.latest);
    registration.registry.binaryQueryRoute({ ...queryRoute(modules[id], answerer, toError, afterRead, { profile }), area, ...wait });
    registration.registry.binaryRoute({ ...masksRoute(modules[id], standInMasksSource(profile), toError, { profile }), area, ...wait });
    registration.close();
  }
  routes.check();
  const read: ReadHandle = Object.freeze({ height, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  return { api: new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, ...(waitMs === undefined ? {} : { nextHeightWaitMs: waitMs }) }), modules, busy };
}

describe("refusals.json", () => {
  it("each case's state and request give the status, the headers and the exact body", async () => {
    const { api, modules, busy } = serving(7n);
    const genesis = shieldedMainnet().genesis;
    const window = (module: SyncModule, era?: number) =>
      stateOf(module, genesis, windowOf(module === "mod-shielded" ? shieldedMainnet() : dustMainnet(), 3_604_981, 3_605_000), era);
    type Case = { why: string; module: SyncModule; window: { oldest: number; latest: number } | null; eraFirstHeight?: number; busy?: "server-busy" | "height-busy"; request: { method: "GET" | "POST"; path: string; bodyBytes: number } };
    const own = `?genesis=${genesis}`;
    const q = (height: number, name: string, bodyBytes: number, search = own): Case["request"] => ({ method: "POST", path: `/shielded/${height}/query/${name}${search}`, bodyBytes });
    const k = (module: SyncModule, height: number, name: string, table: number, block: number, search = own): Case["request"] => ({
      method: "GET",
      path: `/${areaOf(module).name}/${height}/masks/${name}/${table}/${block}${search}`,
      bodyBytes: 0,
    });
    const open = { oldest: 3_604_981, latest: 3_605_000 };
    const cases: Case[] = [
      { why: "No height published since the server started: a call", module: "mod-shielded", window: null, request: q(3_605_000, "commitments", 1_287_296) },
      { why: "No height published since the server started: masks", module: "mod-shielded", window: null, request: k("mod-shielded", 3_605_000, "commitments", 0, 0) },
      { why: "The request names another genesis", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_296, `?genesis=${"f".repeat(64)}`) },
      { why: "A call that names no genesis: refused by the core before the route runs", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_296, "") },
      { why: "A Dust height below the era's first (here 3,604,995)", module: "mod-dust", window: open, eraFirstHeight: 3_604_995, request: k("mod-dust", 3_604_990, "first-coins", 0, 0) },
      { why: "The height a window of 20 has just left: a call", module: "mod-shielded", window: open, request: q(3_604_980, "commitments", 1_287_296) },
      { why: "The height a window of 20 has just left: masks", module: "mod-shielded", window: open, request: k("mod-shielded", 3_604_980, "paths", 0, 1) },
      { why: "One height above the latest", module: "mod-shielded", window: open, request: q(3_605_001, "commitments", 1_287_296) },
      { why: "A body one byte short of the call", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_295) },
      { why: "A body one byte longer than the call", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_297) },
      { why: "An empty body", module: "mod-shielded", window: open, request: q(3_605_000, "paths", 0) },
      { why: "A short call whose counts name 2 tables of a name of 1", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 40_228, `${own}&counts=1,0`) },
      { why: "A short call one request longer than its counts", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 80_456, `${own}&counts=1`) },
      { why: "A body of the call's length whose requests the scheme refuses (all zeros)", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_296) },
      { why: "A call while the server makes as many answers as it takes at a time", module: "mod-shielded", window: open, busy: "server-busy", request: q(3_605_000, "commitments", 1_287_296) },
      { why: "An older height of the window whose tables must be prepared again, while the server prepares as many as it does at a time", module: "mod-shielded", window: open, busy: "height-busy", request: q(3_604_990, "commitments", 1_287_296) },
      { why: "A name with no table", module: "mod-shielded", window: open, request: q(3_605_000, "date-map", 0) },
      { why: "A table past the name's tables", module: "mod-shielded", window: open, request: k("mod-shielded", 3_605_000, "commitments", 1, 0) },
      { why: "A column block past the served ones", module: "mod-shielded", window: open, request: k("mod-shielded", 3_605_000, "paths", 0, 2) },
    ];
    const answered = [];
    for (const c of cases) {
      modules[c.module].state = c.window === null ? stateOf(c.module, genesis, []) : window(c.module, c.eraFirstHeight);
      busy.now = c.busy;
      const [pathname, search] = c.request.path.split("?");
      const answer = await api.answer({
        method: c.request.method,
        path: pathname!,
        query: new URLSearchParams(search ?? ""),
        ...(c.request.method === "POST" ? { body: new Uint8Array(c.request.bodyBytes) } : {}),
      });
      const headers: Record<string, string> = { "content-type": answer.headers["content-type"]! };
      if (answer.headers["retry-after"] !== undefined) headers["retry-after"] = answer.headers["retry-after"];
      answered.push({ ...c, status: answer.status, headers, body: JSON.parse(answer.body as string) });
    }
    const computed = {
      description:
        "Each refusal of the query and masks routes, served from the vector manifests: the module's state (its window of heights, null before the first height is published; for Dust the era's first height when not the manifest's; `busy`, the refusal for which it has no room), the request (its method, its path after the host, and its body's length, all zero bytes), and the answer's status, two of its headers (`Content-Type`, and `Retry-After` when it has one) and its exact JSON body. A body is the refusals' { code, message, latest, manifest }, or for 404 and 400 invalid-request the core's envelope. Recorded from the server's answers; the test checks each status and code against the refusals' table, and each latest, manifest and Retry-After against the case's window, written in the test; the messages are recorded as sent.",
      cases: answered,
    };
    const committed = vector("refusals.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    expect(committed.cases.map((c) => [c.status, (c.body as { code?: string }).code ?? (c.body as { error: { code: string } }).error.code])).toEqual([
      [503, "not-ready"],
      [503, "not-ready"],
      [410, "chain-changed"],
      [400, "invalid-request"],
      [410, "era-changed"],
      [410, "height-gone"],
      [410, "height-gone"],
      [409, "height-ahead"],
      [400, "bad-call"],
      [400, "bad-call"],
      [400, "bad-call"],
      [400, "bad-call"],
      [400, "bad-call"],
      [400, "bad-call"],
      [503, "server-busy"],
      [503, "height-busy"],
      [404, "not-found"],
      [404, "not-found"],
      [404, "not-found"],
    ]);
    // Each refusal's body and header from the case's window, written here: latest the window's newest (null before the
    // first), manifest that height's route (the latest-manifest route before it), Retry-After 5 for not-ready and 2 for the others by default.
    for (const c of committed.cases) {
      const body = c.body as { code?: string; latest?: number | null; manifest?: string; error?: unknown };
      if (body.code === undefined) {
        expect([c.headers["content-type"], Object.keys(body)]).toEqual(["application/json; charset=utf-8", ["error"]]);
        continue;
      }
      const latest = c.window === null ? null : c.window.latest;
      expect(Object.keys(body)).toEqual(["code", "message", "latest", "manifest"]);
      expect([body.latest, body.manifest]).toEqual([latest, latest === null ? `/${areaOf(c.module).name}/manifest` : `/${areaOf(c.module).name}/${latest}/manifest`]);
      const retry = { "not-ready": "5", "height-ahead": "2", "server-busy": "2", "height-busy": "2" }[body.code as string];
      expect(c.headers).toEqual({ "content-type": "application/json; charset=utf-8", ...(retry === undefined ? {} : { "retry-after": retry }) });
    }
  });
});

describe("the HTTP exchanges of the calls and refusals", () => {
  const HEIGHT = 101n;
  const { api, modules, busy } = serving(HEIGHT, TINY);
  const shieldedWindow = (): ServedState => stateOf("mod-shielded", tinyShielded().genesis, Array.from({ length: 20 }, (_, i) => tinyShielded(81 + i, 81)));
  const dustWindow = (): ServedState => stateOf("mod-dust", tinyDust().genesis, Array.from({ length: 20 }, (_, i) => tinyDust(81 + i, 81)), 95);
  let server: ModuleApiServer;
  beforeAll(async () => {
    server = await listenModuleApi(api, "127.0.0.1:0");
  });
  afterAll(async () => {
    await server?.close();
  });

  const head = (line: string, ...more: string[]) => [line, "Host: umbradb.example", ...more];
  /** The genesis parameter of the tiny manifests, which every query and masks request carries. */
  const own = `?genesis=${tinyShielded().genesis}`;
  const post = (target: string, body: Uint8Array): Side => ({
    head: head(`POST ${target} HTTP/1.1`, "Content-Type: application/octet-stream", `Content-Length: ${body.byteLength}`),
    body,
  });
  const get = (target: string, ...more: string[]): Side => ({ head: head(`GET ${target} HTTP/1.1`, ...more), body: new Uint8Array(0) });

  /** A window of 20 heights whose `commitments` are split into 2 tables (4 requests to each in a full call). */
  const splitWindow = (): ServedState =>
    stateOf("mod-shielded", tinyShielded().genesis, Array.from({ length: 20 }, (_, i) => tinyShielded(81 + i, 81, 10, 2)));
  /** A short call to commitments at height 100 of `manifest`, for `reads`, with its route's target. */
  const shortCall = async (manifest: Manifest, reads: RowRead[]): Promise<Side> => {
    const [plan] = planCalls(manifest, "commitments", reads, "short");
    const { body } = await assembleCall(plan!, standInScheme);
    return post(`/shielded/100/query/commitments${own}&counts=${countsParameter(plan!.layout)}`, body);
  };

  /** The full call of the `call` exchange: row 3 of the one table, then 7 dummies drawn with mulberry32 seed 1. */
  const fullCall = async (): Promise<Uint8Array> => (await assembleCall(planCalls(tinyShielded(), "commitments", [{ table: 0, row: 3 }], "full", seededSource(1))[0]!, standInScheme)).body;

  const EXCHANGES: Readonly<Record<string, { about: string; request: () => Promise<Side>; state: () => void }>> = {
    "call.txt": {
      about:
        "TEST PROFILE tiny (ring 16, 8 requests in a full call), the stand-in scheme: a full call to commitments at height 100 (8 requests of 86 bytes, row 3 then 7 dummies) answered with its 8 answers of 48 bytes (200).",
      request: async () => post(`/shielded/100/query/commitments${own}`, await fullCall()),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "short-call.txt": {
      about:
        "TEST PROFILE tiny, the stand-in scheme: a short call of one request, row 3, to commitments at height 100 (counts=1, 86 bytes) answered with its one answer of 48 bytes (200).",
      request: async () => shortCall(tinyShielded(), [{ table: 0, row: 3 }]),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "short-call-tables.txt": {
      about:
        "TEST PROFILE tiny, commitments split into 2 tables (4 requests to each in a full call): a short call of rows 5 and 2 of table 1 at height 100 (counts=0,2, 172 bytes) answered with their 2 answers, 96 bytes (200).",
      request: async () =>
        shortCall(tinyShielded(100, 81, 10, 2), [
          { table: 1, row: 5 },
          { table: 1, row: 2 },
        ]),
      state: () => void (modules["mod-shielded"].state = splitWindow()),
    },
    "masks.txt": {
      about: "TEST PROFILE tiny: one column block's masks (20 bytes under tiny; 14,848 under ipir-sp-1), whole (200), with no ETag.",
      request: async () => get(`/shielded/100/masks/commitments/0/2${own}`),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "masks-range.txt": {
      about: "TEST PROFILE tiny: bytes 4 to 11 of the same block's masks, by Range (206).",
      request: async () => get(`/shielded/100/masks/commitments/0/2${own}`, "Range: bytes=4-11"),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "not-ready.txt": {
      about:
        "TEST PROFILE tiny: a full call when no height is published since the server started (503, Retry-After); UmbraDB received the whole body before the route refused the height.",
      request: async () => post(`/shielded/100/query/commitments${own}`, await fullCall()),
      state: () => void (modules["mod-shielded"].state = stateOf("mod-shielded", tinyShielded().genesis, [])),
    },
    "height-gone.txt": {
      about: "TEST PROFILE tiny: masks at height 80, which the window (81 to 100) has left (410).",
      request: async () => get(`/shielded/80/masks/commitments/0/0${own}`),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "height-ahead.txt": {
      about:
        "TEST PROFILE tiny: a full call at height 101, above the latest, 100 (409, Retry-After); UmbraDB received the whole body before the route refused the height.",
      request: async () => post(`/shielded/101/query/commitments${own}`, await fullCall()),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "era-changed.txt": {
      about: "TEST PROFILE tiny: Dust masks at height 90, before the era served, which starts at 95 (410).",
      request: async () => get(`/dust/90/masks/first-coins/0/0${own}`),
      state: () => void (modules["mod-dust"].state = dustWindow()),
    },
    "chain-changed.txt": {
      about: "TEST PROFILE tiny: masks asked with the genesis of another chain (410).",
      request: async () => get(`/shielded/100/masks/commitments/0/0?genesis=${"f".repeat(64)}`),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "bad-call.txt": {
      about: "TEST PROFILE tiny: a body one byte short of a call to commitments at height 100 (400).",
      request: async () => post(`/shielded/100/query/commitments${own}`, (await fullCall()).subarray(1)),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "server-busy.txt": {
      about: "TEST PROFILE tiny: a full call at height 100, the latest, while the server makes as many answers as it takes at a time (503, Retry-After).",
      request: async () => post(`/shielded/100/query/commitments${own}`, await fullCall()),
      state: () => {
        modules["mod-shielded"].state = shieldedWindow();
        busy.now = "server-busy";
      },
    },
    "height-busy.txt": {
      about:
        "TEST PROFILE tiny: a full call at height 90 of the window (81 to 100), whose tables the server must prepare again while it prepares as many heights as it does at a time (503, Retry-After).",
      request: async () => post(`/shielded/90/query/commitments${own}`, await fullCall()),
      state: () => {
        modules["mod-shielded"].state = shieldedWindow();
        busy.now = "height-busy";
      },
    },
    "not-found.txt": {
      about: "TEST PROFILE tiny: a call to nullifiers, a name the manifest of height 100 does not have (404, the core's envelope).",
      request: async () => post(`/shielded/100/query/nullifiers${own}`, new Uint8Array(0)),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
  };
  const JSON_FILES = ["layouts.json", "masks.json", "plans.json", "refusals.json"];

  it("has the JSON vectors and an exchange for each case, and no other file", () => {
    if (WRITE) return;
    expect(readdirSync(VECTORS).sort()).toEqual([...JSON_FILES, ...Object.keys(EXCHANGES)].sort());
  });

  it.each(Object.keys(EXCHANGES))("%s: the listener answers the vector's request with the vector's answer", async (name) => {
    const { about, request, state } = EXCHANGES[name]!;
    busy.now = undefined;
    state();
    const sent = await request();
    if (WRITE) writeFileSync(path.join(VECTORS, name), writeVector({ about, request: sent, response: await send(server.port, sent) }));
    const vector = readVector(readFileSync(path.join(VECTORS, name), "utf8"));
    expect([vector.about, vector.request.head, Buffer.from(vector.request.body).toString("hex")]).toEqual([about, sent.head, Buffer.from(sent.body).toString("hex")]);
    const answer = await send(server.port, vector.request);
    expect(answer.head).toEqual(vector.response.head);
    expect(Buffer.from(answer.body).toString("hex")).toBe(Buffer.from(vector.response.body).toString("hex"));
  });

  it("a server that waits for the next height answers each vector the same: height-ahead.txt once its limit passed, every other at once", async () => {
    const waiting = serving(HEIGHT, TINY, 300);
    const slow = await listenModuleApi(waiting.api, "127.0.0.1:0");
    try {
      const held: string[] = [];
      for (const [name, { state }] of Object.entries(EXCHANGES)) {
        busy.now = undefined;
        state();
        waiting.busy.now = busy.now;
        for (const id of ["mod-shielded", "mod-dust"] as const) waiting.modules[id].state = modules[id].state;
        const vector = readVector(readFileSync(path.join(VECTORS, name), "utf8"));
        const began = performance.now();
        const answered = send(slow.port, vector.request);
        // Looked at for 100 ms: a request held is held from its arrival to the limit.
        for (let waited = 0; waited < 100 && !held.includes(name); waited += 10) {
          if (waiting.api.held > 0) held.push(name);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const answer = await answered;
        expect(answer.head, name).toEqual(vector.response.head);
        expect(Buffer.from(answer.body).toString("hex"), name).toBe(Buffer.from(vector.response.body).toString("hex"));
        if (held.includes(name)) expect(performance.now() - began, name).toBeGreaterThanOrEqual(299);
      }
      expect(held).toEqual(["height-ahead.txt"]);
    } finally {
      await slow.close();
    }
  });

  it("states what the call's exchange shows: 8 requests of 86 bytes, 8 answers of 48, answer i to request i", async () => {
    const vector = readVector(readFileSync(path.join(VECTORS, "call.txt"), "utf8"));
    const l = callLayout(tinyShielded(), "commitments");
    expect([l.requests, l.requestBytes, l.answerBytes, vector.request.body.byteLength, vector.response.body.byteLength]).toEqual([8, 86, 48, 688, 384]);
    for (let i = 0; i < 8; i++) {
      const request = vector.request.body.subarray(...requestRange(l, 0, i));
      const answer = vector.response.body.subarray(...answerRange(l, 0, i));
      // The stand-in's answer: its magic, the first 4 bytes of the request's SHA-256, then filler.
      expect(Buffer.from(answer.subarray(0, 4)).toString("latin1")).toBe("STNA");
      expect(Buffer.from(answer.subarray(4, 8)).toString("hex")).toBe((await import("node:crypto")).createHash("sha256").update(request).digest("hex").slice(0, 8));
    }
  });

  it("states what the short calls' exchanges show: only their requests, in table order, each answered in turn", async () => {
    const { createHash } = await import("node:crypto");
    for (const [file, manifest, counts, rows] of [
      ["short-call.txt", tinyShielded(), [1], [[0, 3]]],
      ["short-call-tables.txt", tinyShielded(100, 81, 10, 2), [0, 2], [[1, 5], [1, 2]]],
    ] as const) {
      const vector = readVector(readFileSync(path.join(VECTORS, file), "utf8"));
      const l = callLayout(manifest, "commitments", counts);
      expect(vector.request.head[0]).toContain(`&counts=${counts.join(",")} HTTP/1.1`);
      expect([vector.request.body.byteLength, vector.response.body.byteLength]).toEqual([l.requests * 86, l.requests * 48]);
      rows.forEach(([table, row], i) => {
        const request = vector.request.body.subarray(i * 86, (i + 1) * 86);
        // The stand-in's request: its magic, then the row in the clear (a real request hides it).
        expect([Buffer.from(request.subarray(0, 4)).toString("latin1"), request[4]]).toEqual(["STNQ", row]);
        expect(requestRange(l, table, i - (table === 0 ? 0 : l.counts[0]!))).toEqual([i * 86, (i + 1) * 86]);
        const answer = vector.response.body.subarray(i * 48, (i + 1) * 48);
        expect(Buffer.from(answer.subarray(4, 8)).toString("hex")).toBe(createHash("sha256").update(request).digest("hex").slice(0, 8));
      });
    }
  });
});
