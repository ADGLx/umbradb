import { setImmediate as turn, setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadHandle } from "../../src/db/api.js";
import { dustCoreOf } from "../../src/features/mod-dust/mod-dust.js";
import { shieldedCoreOf } from "../../src/features/mod-shielded/mod-shielded.js";
import { SHIELDED_AREA } from "../../src/modules/areas.js";
import type { UmbraDBHandle } from "../../src/library/start-umbradb.js";
import type { ApiRegistry, ModuleDeclaration, ProcessContext } from "../../src/modules/declaration.js";
import { waitForHeight } from "../../src/modules/middleware.js";
import { afterRead, RouteError } from "../../src/modules/route.js";
import { IPIR_SP_1, masksRoute, type Profile, queryRoute, requestsPerTable, type RouteRefusal } from "../../src/private-sync/tables/index.js";
import { type BuilderStart, type BuilderStarted, heightManifestRoute, type SyncModuleCore } from "../../src/private-sync/tables/module/index.js";
import { type ApiRequest, type ApiResponse, ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import type { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import * as dust from "../features/mod-dust/harness.js";
import * as shielded from "../features/mod-shielded/harness.js";
import { processBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { standInRequest } from "./tables/stand-in.js";
import { ALL_DUST_NAMES, DustModel, DustSubmodule } from "./tables/module/dust-model.js";
import { follow, makeCore, tempFolder } from "./tables/module/harness.js";
import { ALL_NAMES, ChainModel, ModelSubmodule, TEST_PROFILE } from "./tables/module/model.js";

/**
 * A request for the next height on the four routes of `mod-shielded` and `mod-dust` that name one: a height's manifest,
 * a height's file, a call and a block's masks. The modules run in the process over an in-memory chain, their tables on
 * the stand-in engine.
 *
 * - Sent 300 ms before the module serves the height, it is answered within 200 ms of it, with the bytes a request sent
 *   after gets; a height that is committed and not served yet is still waited for.
 * - Every other request is answered as the same routes answer without the wait, and is never held.
 * - Held to the limit, it gets the `409 height-ahead` it would have got at once.
 * - A table that changes its shape at the height awaited, and tables that start again meanwhile.
 */

const HEAD = 8;

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const folder of folders.splice(0)) folder.done();
});
const folder = (): string => {
  const made = tempFolder();
  folders.push(made);
  return made.path;
};

/** The names a kind's four requests ask for. */
interface Names {
  readonly prefix: string;
  readonly file: string;
  readonly query: string;
  readonly masks: string;
}

/** The four requests for `height`, a call's body built for the shapes `manifest` gives. */
function requestsAt(names: Names, height: number | string, manifest: Record<string, any>, profile: Profile = IPIR_SP_1): Record<"manifest" | "file" | "call" | "masks", ApiRequest> {
  const { rows, tables } = manifest[names.query];
  const one = standInRequest(profile, rows as number, 0);
  const query = new URLSearchParams({ genesis: manifest.genesis as string });
  return {
    manifest: { method: "GET", path: `${names.prefix}/${height}/manifest` },
    file: { method: "GET", path: `${names.prefix}/${height}/file/${names.file}` },
    call: { method: "POST", path: `${names.prefix}/${height}/query/${names.query}`, query, body: Buffer.concat(Array.from({ length: requestsPerTable(profile, tables as number) }, () => one)) },
    masks: { method: "GET", path: `${names.prefix}/${height}/masks/${names.masks}/0/0`, query },
  };
}

/** One of the two modules as these tests run it. */
interface Kind extends Names {
  readonly id: "mod-shielded" | "mod-dust";
  readonly module: ModuleDeclaration;
  readonly coreOf: (p: ProcessContext) => SyncModuleCore;
  readonly start: (db: ProcessDatabase, module: ModuleDeclaration, onBlock?: (height: number) => Promise<void>) => Promise<{ handle: UmbraDBHandle; source: InMemoryBlockSource; origin: string | undefined }>;
}

const KINDS: readonly Kind[] = [
  {
    id: "mod-shielded",
    prefix: "/shielded",
    file: "commitments",
    query: "nullifiers",
    masks: "commitments",
    module: shielded.standInShielded(),
    coreOf: shieldedCoreOf,
    start: (db, module, onBlock) =>
      shielded.startRun(db, {
        head: HEAD,
        folder: folder(),
        serve: true,
        module,
        settings: { chunks: { commitments: 2000, nullifiers: 2000, paths: 8 }, startWithin: 0, windowHeights: 3 },
        submodules: [new ModelSubmodule(new ChainModel("next height"), { id: "test-shielded-all", names: ALL_NAMES, ...(onBlock === undefined ? {} : { onBlock }) })],
      }),
  },
  {
    id: "mod-dust",
    prefix: "/dust",
    file: "first-coins",
    query: "first-coins",
    masks: "paths",
    module: dust.standInDust(),
    coreOf: dustCoreOf,
    start: (db, module) =>
      dust.startRun(db, {
        head: HEAD,
        fork: 0,
        folder: folder(),
        serve: true,
        module,
        settings: { chunks: { paths: 8, "first-coins": 2000, "generation-paths": 8 }, startWithin: 0, windowHeights: 3 },
        submodules: [new DustSubmodule(new DustModel("next height", { eras: [0] }), { id: "test-dust-all", names: ALL_DUST_NAMES })],
      }),
  },
];

/** A module in the process, with its core and a way to serve its own routes again beside the process's. */
interface Served {
  readonly core: SyncModuleCore;
  readonly handle: UmbraDBHandle;
  readonly origin: string;
  /** Finalizes block `height`. */
  finalize(height: number): void;
  /** The manifest served now. */
  latest(): Record<string, any>;
  /** The module's own `on-start-api` over another module API, which reads a stand-in database. */
  mount(options: { readonly nextHeightWaitMs?: number; readonly withoutMiddleware?: boolean }): Promise<Mounted>;
  stop(): Promise<void>;
}

interface Mounted {
  readonly api: ModuleApi;
  readonly reads: { opened: number };
}

/** A module API over the routes `register` gives, over a stand-in database at height 7. */
async function mounted(module: string, register: (registry: ApiRegistry) => unknown, nextHeightWaitMs?: number): Promise<Mounted> {
  const routes = new ApiRoutes();
  const registration = routes.open(module);
  await register(registration.registry);
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const reads = { opened: 0 };
  const db = {
    read: <T>(body: (read: ReadHandle) => Promise<T>): Promise<T> => {
      reads.opened++;
      return body(read);
    },
  };
  return { api: new ModuleApi(routes, { db, timeoutMs: 30_000, ...(nextHeightWaitMs === undefined ? {} : { nextHeightWaitMs }) }), reads };
}

async function serve(kind: Kind, db: ProcessDatabase, onBlock?: (height: number) => Promise<void>): Promise<Served> {
  const startApi = kind.module.points["on-start-api"]!;
  let context: ProcessContext | undefined;
  const module: ModuleDeclaration = {
    ...kind.module,
    points: {
      ...kind.module.points,
      async "on-start-api"(p, api) {
        context = p;
        await startApi(p, api);
      },
    },
  };
  const run = await kind.start(db, module, onBlock);
  const core = kind.coreOf(context!);
  await reached(core, HEAD);
  return {
    core,
    handle: run.handle,
    origin: run.origin!,
    finalize: (height) => run.source.finalize(BigInt(height)),
    latest: () => JSON.parse(Buffer.from(core.published().latest!.bytes).toString("utf8")) as Record<string, any>,
    mount: ({ nextHeightWaitMs, withoutMiddleware }) =>
      mounted(
        kind.id,
        (registry) => {
          /** `route` as it was before it listed any middleware. */
          const plain = <R extends object>(route: R): R => {
            const { middleware: _middleware, ...rest } = route as R & { middleware?: unknown };
            return rest as R;
          };
          const binaryRoute: ApiRegistry["binaryRoute"] = (route) => registry.binaryRoute(plain(route));
          const binaryQueryRoute: ApiRegistry["binaryQueryRoute"] = (route) => registry.binaryQueryRoute(plain(route));
          return startApi(context!, withoutMiddleware === true ? { ...registry, binaryRoute, binaryQueryRoute } : registry);
        },
        nextHeightWaitMs,
      ),
    stop: async () => void (await run.handle.stop()),
  };
}

/** Resolves in the turn of the event loop after `core` serves `height`. */
async function reached(core: SyncModuleCore, height: number): Promise<void> {
  for (const until = Date.now() + 30_000; core.published().served.latest !== height; await turn()) {
    if (Date.now() > until) throw new Error(`height ${height} is not served after 30 s: ${JSON.stringify(core.report())}`);
  }
}

/** Waits until `api` holds `held` requests. */
async function holding(api: ModuleApi, held: number): Promise<void> {
  for (const until = Date.now() + 5_000; api.held !== held; await sleep(2)) {
    if (Date.now() > until) throw new Error(`${api.held} requests are held, not ${held}`);
  }
}

/** An answer as a client sees it, and when it came. */
interface Answer {
  readonly status: number;
  readonly etag: string | null;
  readonly body: string;
  readonly at: number;
}

async function ask(origin: string, { method, path, query, body }: ApiRequest): Promise<Answer> {
  const response = await fetch(`${origin}${path}${query === undefined ? "" : `?${query}`}`, { method, ...(body === undefined ? {} : { body: body as Uint8Array<ArrayBuffer> }) });
  const bytes = Buffer.from(await response.arrayBuffer()).toString("hex");
  return { status: response.status, etag: response.headers.get("etag"), body: bytes, at: performance.now() };
}

const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

const backend = processBackend("pglite");
beforeAll(() => backend.start(), 120_000);
afterAll(() => backend.stop(), 60_000);

describe.each(KINDS)("a request for the next height, on $id", (kind) => {
  it("sent 300 ms before the height is served is answered within 200 ms of it, with the bytes of a request sent after", async () => {
    const served = await serve(kind, await backend.database());
    try {
      const after: Record<string, number[]> = { manifest: [], file: [], call: [], masks: [] };
      for (let height = HEAD + 1; height <= HEAD + 5; height++) {
        const requests = Object.entries(requestsAt(kind, height, served.latest()));
        const early = requests.map(([, request]) => ask(served.origin, request));
        await sleep(300);
        served.finalize(height);
        await reached(served.core, height);
        const at = performance.now();
        const answers = await Promise.all(early);
        for (const [index, [route, request]] of requests.entries()) {
          const { at: _at, ...answer } = answers[index]!;
          const { at: _later, ...later } = await ask(served.origin, request);
          expect(answer.status, `${route} at ${height}`).toBe(200);
          expect(answer, `${route} at ${height}`).toEqual(later);
          after[route]!.push(answers[index]!.at - at);
        }
      }
      console.log(`${kind.id}: ms from the height served to the answer: ${Object.entries(after).map(([route, ms]) => `${route} ${ms.map((one) => one.toFixed(0)).join(" ")}`).join("; ")}`);
      // The middle of five heights: a busy machine may delay one.
      for (const [route, ms] of Object.entries(after)) expect(median(ms), route).toBeLessThan(200);
    } finally {
      await served.stop();
    }
  }, 120_000);

  it("is held on the four routes, with no read open, and every other request is answered as without the wait and never held", async () => {
    const served = await serve(kind, await backend.database());
    try {
      for (let height = HEAD + 1; height <= HEAD + 4; height++) {
        served.finalize(height);
        await reached(served.core, height);
      }
      const latest = HEAD + 4;
      const manifest = served.latest();
      expect([manifest.height, manifest.oldestHeight]).toEqual([latest, latest - 2]);
      const waits = await served.mount({ nextHeightWaitMs: 10_000 });
      const plain = await served.mount({ withoutMiddleware: true });
      /** `request`'s answer, the same with and without the wait, which never held it. */
      const alike = async (what: string, request: ApiRequest): Promise<ApiResponse> => {
        const answer = waits.api.answer(request);
        let held = 0;
        for (let i = 0; i < 50; i++) {
          held = Math.max(held, waits.api.held);
          await Promise.resolve();
        }
        const got = await answer;
        expect(held, what).toBe(0);
        expect(got, what).toEqual(await plain.api.answer(request));
        return got;
      };
      const statuses = async (what: string, height: number | string): Promise<number[]> => {
        const out: number[] = [];
        for (const [route, request] of Object.entries(requestsAt(kind, height, manifest))) out.push((await alike(`${what}: ${route}`, request)).status);
        return out;
      };
      expect(await statuses("two heights ahead", latest + 2)).toEqual([409, 409, 409, 409]);
      expect(await statuses("the latest height", latest)).toEqual([200, 200, 200, 200]);
      expect(await statuses("the window's oldest height", latest - 2)).toEqual([200, 200, 200, 200]);
      expect(await statuses("a height that left the window", latest - 3)).toEqual([410, 410, 410, 410]);
      expect(await statuses("text for a height", "x")).toEqual([400, 400, 400, 400]);
      expect(await statuses("a height below 0", -1)).toEqual([400, 400, 400, 400]);
      const next = requestsAt(kind, latest + 1, manifest);
      for (const route of ["call", "masks"] as const) {
        const { query: _query, ...without } = next[route];
        expect((await alike(`the next height, without a genesis: ${route}`, without)).status).toBe(400);
      }
      expect((await alike("the latest manifest", { method: "GET", path: `${kind.prefix}/manifest` })).status).toBe(200);
      expect((await alike("the latest file", { method: "GET", path: `${kind.prefix}/file/${kind.file}` })).status).toBe(200);

      // The four that name the next height: held, no read opened for them, then answered with the tables' end.
      const opened = waits.reads.opened;
      const held = Object.values(next).map((request) => waits.api.answer(request));
      await holding(waits.api, 4);
      expect(waits.reads.opened).toBe(opened);
      // Tables that serve nothing, as before the first height: the held requests are answered, and none is held after.
      await served.core.close();
      const ended = await Promise.all(held);
      expect(ended.map((answer) => [answer.status, answer.headers["retry-after"]])).toEqual(Array.from({ length: 4 }, () => [503, "5"]));
      expect(await statuses("before the first height, the next", latest + 1)).toEqual([503, 503, 503, 503]);
      expect(await statuses("before the first height, height 0", 0)).toEqual([503, 503, 503, 503]);
    } finally {
      await served.stop();
    }
  }, 120_000);

  it("held to the limit gets the refusal it would have got at once: 409, or 410 for another chain's genesis", async () => {
    const served = await serve(kind, await backend.database());
    try {
      const waits = await served.mount({ nextHeightWaitMs: 300 });
      const plain = await served.mount({ withoutMiddleware: true });
      for (const [route, request] of Object.entries(requestsAt(kind, HEAD + 1, served.latest()))) {
        const began = performance.now();
        const answer = await waits.api.answer(request);
        expect(performance.now() - began, route).toBeGreaterThanOrEqual(299);
        expect([answer.status, answer.headers["retry-after"]], route).toEqual([409, "2"]);
        expect(answer, route).toEqual(await plain.api.answer(request));
      }
      const query = new URLSearchParams({ genesis: "f".repeat(64) });
      for (const [route, next] of Object.entries(requestsAt(kind, HEAD + 1, served.latest()))) {
        const request = { ...next, query };
        const began = performance.now();
        const answer = await waits.api.answer(request);
        expect(performance.now() - began, route).toBeGreaterThanOrEqual(299);
        expect(answer.status, route).toBe(410);
        expect(answer, route).toEqual(await plain.api.answer(request));
      }
    } finally {
      await served.stop();
    }
  }, 120_000);
});

describe("a height the module serves after its commit", () => {
  it("is waited for until it is served, not until it is committed", async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const kind = KINDS[0]!;
    const served = await serve(kind, await backend.database(), async (height) => {
      if (height === HEAD + 1) await gate;
    });
    try {
      const early = ask(served.origin, requestsAt(kind, HEAD + 1, served.latest()).manifest);
      const state = { answered: false };
      void early.then(() => (state.answered = true));
      served.finalize(HEAD + 1);
      // Committed; the core then reads the latest height three times more.
      await shielded.cursorReaches(served.handle, BigInt(HEAD + 1));
      await sleep(350);
      expect([served.core.published().served.latest, state.answered]).toEqual([HEAD, false]);
      open();
      expect((await early).status).toBe(200);
    } finally {
      open();
      await served.stop();
    }
  }, 120_000);
});

describe("tables that change while a request waits for them", () => {
  const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });
  const names: Names = { prefix: "/shielded", file: "commitments", query: "commitments", masks: "commitments" };

  /** The routes of a core on the test profile, as the modules mount them. */
  const over = (core: SyncModuleCore): Promise<Mounted> =>
    mounted(
      "mod-shielded",
      (api) => {
        const middleware = [waitForHeight<{ height: number }>(({ input }) => input.height)];
        api.servedHeight(() => core.published().served.latest);
        api.binaryRoute({ ...heightManifestRoute(core, toError), area: SHIELDED_AREA, middleware });
        api.binaryQueryRoute({ ...queryRoute(core.served, core.answerer, toError, afterRead, { profile: TEST_PROFILE }), area: SHIELDED_AREA, middleware });
        api.binaryRoute({ ...masksRoute(core.served, core.masks, toError, { profile: TEST_PROFILE }), area: SHIELDED_AREA, middleware });
      },
      10_000,
    );

  const manifestOf = (core: SyncModuleCore) => JSON.parse(Buffer.from(core.published().latest!.bytes).toString("utf8")) as Record<string, any>;

  it("a table that changes its shape at the height awaited: the answers are those of the new shape", async () => {
    const model = new ChainModel("next height, shape");
    // `commitments` takes a second block of columns with its 1,281st output on the test profile.
    let change = 1;
    while (model.outputsBefore(change + 1) <= 1280) change++;
    const { core } = makeCore({ model, submodules: [new ModelSubmodule(model, { id: "all", names: ALL_NAMES })], folder: folder() });
    try {
      core.head(change, change - 1);
      await core.idle();
      const before = manifestOf(core);
      const { api } = await over(core);
      const { manifest, call, masks } = requestsAt(names, change, before, TEST_PROFILE);
      const second: ApiRequest = { ...masks, path: masks.path.replace(/0$/, "1") };
      const requests = [manifest, call, masks, second];
      const early = requests.map((request) => api.answer(request));
      await holding(api, 4);
      await follow(core, change, change);
      const after = manifestOf(core);
      expect([before.commitments.cols, after.commitments.cols, after.height]).toEqual([256, 512, change]);
      const answers = await Promise.all(early);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
      expect(answers).toEqual(await Promise.all(requests.map((request) => api.answer(request))));
    } finally {
      await core.close();
    }
  }, 60_000);

  it("tables that start again: 503 not-ready while they serve nothing", async () => {
    /** Its start waits for `gate`, once set. */
    class Gated extends ModelSubmodule {
      gate: Promise<void> | undefined;
      override async start(start: BuilderStart): Promise<BuilderStarted> {
        await this.gate;
        return super.start(start);
      }
    }
    const model = new ChainModel("next height, restart");
    const submodule = new Gated(model, { id: "all", names: ALL_NAMES });
    const { core } = makeCore({ model, submodules: [submodule], folder: folder() });
    let open: () => void = () => undefined;
    try {
      core.head(HEAD, HEAD);
      await core.idle();
      const { api } = await over(core);
      const requests = requestsAt(names, HEAD + 1, manifestOf(core), TEST_PROFILE);
      const early = [requests.manifest, requests.call, requests.masks].map((request) => api.answer(request));
      await holding(api, 3);
      // The tables fail at the height awaited; the module starts them again at the next one, and serves nothing meanwhile.
      core.follower!.close();
      await follow(core, HEAD + 1, HEAD + 1);
      expect([core.published().served.latest, api.held]).toEqual([HEAD, 3]);
      submodule.gate = new Promise((resolve) => (open = resolve));
      core.tell(HEAD + 2);
      const answers = await Promise.all(early);
      expect(answers.map((answer) => [answer.status, answer.headers["retry-after"], (JSON.parse(answer.body as string) as { code: string }).code])).toEqual(
        Array.from({ length: 3 }, () => [503, "5", "not-ready"]),
      );
      open();
      await core.idle();
      expect((await api.answer({ method: "GET", path: `/shielded/${HEAD + 2}/manifest` })).status).toBe(200);
    } finally {
      open();
      await core.close();
    }
  }, 60_000);
});
