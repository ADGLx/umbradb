import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  ADDON_ABI,
  ADDON_PATH,
  BUILD_COMMAND,
  IpirSpError,
  IpirSpPastBlock,
  load,
  MAX_CELLS_AT_ONCE,
} from "../../../src/private-sync/ipir-sp/index.js";
import { addonError } from "../../../src/private-sync/ipir-sp/errors.js";

/**
 * The layer over the add-on, without the add-on: `load()` and its error when the add-on is absent, does not load or is
 * another version's, and the objects over a stand-in module written in JavaScript (a file `load()` takes as it takes
 * the add-on), so the layer is checked wherever the add-on is not built.
 */

const DIR = mkdtempSync(path.join(tmpdir(), "ipir-sp-layer-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** The stand-in's functions, which each test sets. */
type Fake = Record<string, (...args: never[]) => unknown>;
const fake: { current: Fake } = { current: {} };
(globalThis as { ipirSpFake?: typeof fake }).ipirSpFake = fake;

const NAMES = [
  "about",
  "setup",
  "sizes",
  "build",
  "beginBuild",
  "addBuildCells",
  "endBuild",
  "discardBuild",
  "configureAnswers",
  "write",
  "compileBlock",
  "respond",
  "masks",
  "publishedMasks",
  "prepareBlock",
  "serveBlocks",
  "discardPrepared",
  "release",
  "info",
  "tableCount",
  "pools",
  "configurePools",
  "probe",
  "probeAgain",
  "backends",
  "injectFault",
  "testUploads",
  "respondPast",
  "letGoPast",
  "releasePast",
  "pastInfo",
  "pastCount",
];

let files = 0;
/** Writes a module that forwards each of `names` to the stand-in's current functions, and returns its path. */
function standIn(names: readonly string[] = NAMES, body?: string): string {
  const file = path.join(DIR, `stand-in-${files++}.cjs`);
  writeFileSync(
    file,
    body ??
      names
        .map(
          (name) =>
            `exports.${name} = (...args) => { const f = globalThis.ipirSpFake.current.${name}; ` +
            `return typeof f === "function" ? f(...args) : ${name === "release" ? "false" : `undefined`}; };`,
        )
        .join("\n"),
  );
  return file;
}

const PROFILE = {
  name: "ipir-sp-1",
  ring: 2048,
  qBits: 54,
  pBits: 16,
  gadgetBits: 19,
  gadgetDigits: 2,
  maskBits: 29,
  queryBits: 49,
  responseBits: 22,
  maxRows: 32_768,
  maxCells: 2 ** 30,
  headerBytes: 36,
  keyBytes: 27_648,
};

const POOL = { threads: 16, priority: "qos default", lowered: false, running: 0, waiting: 0 };

const ABOUT = {
  abi: ADDON_ABI,
  version: "0.0.0",
  features: ["fast-block-compile"],
  backends: ["cpu"],
  known: ["cuda", "metal", "wgpu", "cpu"],
};

/** A probe's report as the add-on gives it: absent values left out. */
const REPORT = {
  order: ["cuda", "metal", "wgpu", "cpu"],
  picked: "cpu",
  backends: [
    { name: "cuda", state: "not-built", reason: "this add-on has no CUDA backend" },
    { name: "metal", state: "not-built", reason: "this add-on has no Metal backend" },
    { name: "wgpu", state: "failed", reason: "no GPU adapter", probeMs: 3 },
    { name: "cpu", state: "picked", reason: "answers on this machine's cores" },
  ],
  log: ["IPIR+SP answers are made by the cpu backend (setting cuda,metal,wgpu,cpu)"],
  warnings: [],
  deviceBytes: 0,
};

/** The same, where the probe of `wgpu` failed with a warning. */
const WARNED = {
  ...REPORT,
  log: [...REPORT.log, "the wgpu answer backend failed"],
  warnings: ["the wgpu answer backend failed"],
};

/** The probes the stand-in was asked for, with their settings. */
const probes: unknown[] = [];

/** What the stand-in's `prepareBlock` was given, in order. */
const seenEdits: unknown[] = [];

/** What the stand-in's builds given block by block did, in order. */
const seenBuilds: string[] = [];

/** What the stand-in's `configureAnswers` was given, in order. */
const seenAnswerOptions: unknown[] = [];

/** A stand-in that answers like the add-on for one table under handle 7. */
function working(extra: Fake = {}): Fake {
  let released = false;
  return {
    about: () => ABOUT,
    probe: async (settings: unknown) => {
      probes.push(settings);
      return REPORT;
    },
    probeAgain: async (settings: unknown) => {
      probes.push(settings);
      return { ...REPORT, picked: "wgpu" };
    },
    backends: () => REPORT,
    injectFault: (kind: string) => kind === "call",
    testUploads: () => null,
    setup: (rows: number) => ({ profile: PROFILE, rows, setupId: new Uint8Array(32) }),
    sizes: () => ({ requestBytes: 1, responseBytes: 2, masksBytes: 3, blockMasksBytes: 4 }),
    build: async (_r: number, _c: number, _cells: Uint16Array, options?: { pool?: string }) => ({
      handle: 7,
      blockMasks: [new Uint8Array([1])],
      generation: 1,
      buildMs: 5,
      pool: options?.pool ?? "build",
      warnings: [],
    }),
    beginBuild: (rows: number, capacity: number) => {
      seenBuilds.push(`begin ${rows} ${capacity}`);
      return 3;
    },
    addBuildCells: (builder: number, cells: Uint16Array) => {
      seenBuilds.push(`add ${builder} [${Array.from(cells).join(",")}]`);
      return 1;
    },
    endBuild: async (builder: number) => {
      seenBuilds.push(`end ${builder}`);
      return { handle: 7, blockMasks: [new Uint8Array([6])], generation: 1, buildMs: 8, pool: "build", warnings: [] };
    },
    discardBuild: (builder: number) => {
      seenBuilds.push(`discard ${builder}`);
      return true;
    },
    configureAnswers: (options: unknown) => {
      seenAnswerOptions.push(options);
    },
    write: () => [0],
    compileBlock: async (_h: number, block: number) => ({
      block,
      masks: new Uint8Array([2]),
      blocks: block + 1,
      generation: 2,
      dropped: false,
      hintsMs: 1,
      packingMs: 2,
      compileMs: 3,
      warnings: [],
    }),
    respond: async (_h: number, call: Uint8Array) => ({
      answers: call.map((b) => b + 1),
      count: call.length,
      generation: 3,
      backend: "cpu",
      warnings: [],
    }),
    // The add-on gives Node Buffers; the layer gives plain Uint8Arrays over the same bytes.
    masks: () => ({ bytes: Buffer.from([3]), generation: 3 }),
    publishedMasks: () => ({ bytes: new Uint8Array([4]), generation: 3 }),
    release: () => {
      const was = !released;
      released = true;
      return was;
    },
    info: () =>
      released
        ? null
        : {
            number: 1,
            rows: 2048,
            capacity: 2,
            blocks: 1,
            generation: 3,
            setupId: new Uint8Array(32),
            backend: "cpu",
            growable: true,
            cellsBytes: 1,
            packingBytes: 2,
            pending: [],
            prepared: [],
            pool: "build",
          },
    prepareBlock: async (_h: number, block: number, edits: unknown) => {
      seenEdits.push(edits);
      return { prepared: 9, table: 1, block, masks: Buffer.from([5]), hintsMs: 1, packingMs: 2, compileMs: 3, replaced: [Uint16Array.of(0)] };
    },
    serveBlocks: (_h: number, prepared: number[]) => ({
      blocks: 2,
      generation: 4,
      served: prepared,
      dropped: [],
      warnings: [],
      previous: [],
    }),
    discardPrepared: (_h: number, prepared: number) => prepared === 9,
    tableCount: () => (released ? 0 : 1),
    pools: () => ({ main: POOL, build: { ...POOL, threads: 8, priority: "qos utility", lowered: true }, past: { most: 4, taken: 1 } }),
    configurePools: () => undefined,
    ...extra,
  };
}

async function rejection(promise: Promise<unknown>): Promise<IpirSpError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(IpirSpError);
  return error as IpirSpError;
}

afterEach(() => {
  fake.current = {};
  vi.restoreAllMocks();
});

describe("load()", () => {
  it("throws one clear error naming the command that builds the add-on when it is absent", () => {
    const absent = path.join(DIR, "nowhere", "ipir-sp-server.node");
    const error = (() => {
      try {
        load({ path: absent });
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(IpirSpError);
    expect((error as IpirSpError).kind).toBe("not-built");
    expect((error as IpirSpError).message).toBe(
      `the IPIR+SP add-on is not built: ${absent} does not exist. Build it with \`npm run build:native\` from the ` +
        `repository's folder (it needs Rust's rustup; native/ipir-sp/README.md). Looked for ${absent}`,
    );
    expect(BUILD_COMMAND).toBe("npm run build:native");
    expect(ADDON_PATH.endsWith(path.join("native", "ipir-sp", "node", "ipir-sp-server.node"))).toBe(true);
  });

  it("refuses a file that does not load, or that is not this layer's add-on", () => {
    const broken = path.join(DIR, "broken.node");
    writeFileSync(broken, "not a library");
    expect(() => load({ path: broken })).toThrow(/is not built: .*broken\.node does not load \(/);
    expect(() => load({ path: standIn([], "exports.other = 1;") })).toThrow(/is not this layer's add-on/);
  });

  it("refuses an add-on of this interface that lacks an export the layer calls", () => {
    fake.current = working();
    const lacking = standIn(NAMES.filter((name) => name !== "prepareBlock" && name !== "configureAnswers"));
    expect(() => load({ path: lacking })).toThrow(
      expect.objectContaining({
        kind: "not-built",
        message: expect.stringContaining("lacks configureAnswers, prepareBlock: it is from another version"),
      }),
    );
  });

  it("refuses an add-on of another interface or another profile", () => {
    fake.current = working({ about: () => ({ ...ABOUT, abi: ADDON_ABI + 1 }) });
    expect(() => load({ path: standIn() })).toThrow(
      `speaks interface ${ADDON_ABI + 1}, this layer ${ADDON_ABI}: it is from another version`,
    );
    fake.current = working({ setup: (rows: number) => ({ profile: { ...PROFILE, maskBits: 30 }, rows, setupId: new Uint8Array(32) }) });
    const error = (() => {
      try {
        load({ path: standIn() });
      } catch (e) {
        return e as IpirSpError;
      }
      return undefined;
    })();
    expect(error?.kind).toBe("not-built");
    expect(error?.message).toContain("the add-on found has the profile's maskBits 30, this layer 29");
  });

  it("loads a file once, and gives each load its own warnings", async () => {
    fake.current = working();
    const file = standIn();
    const first = load({ path: file });
    fake.current = working({ about: () => ({ ...ABOUT, abi: 99 }) });
    // Loaded already: not checked again.
    expect(() => load({ path: file })).not.toThrow();
    const placement = "the gpu backend failed: the CPU answers this table until the table's next step";
    let calls = 0;
    fake.current = working({
      // The first answer meets the change of placement; every answer carries the standing warning.
      respond: async (_h: number, call: Uint8Array) => ({
        answers: call,
        count: 1,
        backend: "cpu",
        warnings: ["the gpu backend failed"],
        placement: calls++ === 0 ? placement : null,
      }),
    });
    const seen: string[] = [];
    const second = load({ path: file, onWarning: (w) => seen.push(w) });
    expect(first.path).toBe(file);
    const { table } = await second.build({ rows: 2048, capacity: 1, cells: new Uint16Array(2048 * 2048) });
    expect(await table.answer(new Uint8Array([1]))).toMatchObject({ warnings: ["the gpu backend failed"], placement });
    expect(await table.answer(new Uint8Array([1]))).toMatchObject({ warnings: ["the gpu backend failed"], placement: null });
    // onWarning hears the change of placement once, not each answer's warning.
    expect(seen).toEqual([placement]);
    // Without onWarning, the warnings stay in answer()'s result: the host's process is left alone.
    const emitted = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const { table: other } = await first.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    await other.respond(new Uint8Array([1]));
    expect((await other.answer(new Uint8Array([1]))).warnings).toEqual(["the gpu backend failed"]);
    expect(emitted).not.toHaveBeenCalled();
  });
});

describe("the answer backends", () => {
  it("probes once with load's settings before the first build, and reports the probe's warnings once", async () => {
    fake.current = working({
      probe: async (settings: unknown) => {
        probes.push(settings);
        return WARNED;
      },
      backends: () => WARNED,
    });
    probes.length = 0;
    const seen: string[] = [];
    const addon = load({ path: standIn(), backends: ["wgpu", "cpu"], memoryBudget: 2 ** 30, onWarning: (w) => seen.push(w) });
    const report = await addon.backends();
    expect(report).toEqual({
      order: ["cuda", "metal", "wgpu", "cpu"],
      picked: "cpu",
      memoryBudget: null,
      backends: [
        { name: "cuda", state: "not-built", reason: "this add-on has no CUDA backend", adapter: null, limits: null, probeMs: null },
        { name: "metal", state: "not-built", reason: "this add-on has no Metal backend", adapter: null, limits: null, probeMs: null },
        { name: "wgpu", state: "failed", reason: "no GPU adapter", adapter: null, limits: null, probeMs: 3 },
        { name: "cpu", state: "picked", reason: "answers on this machine's cores", adapter: null, limits: null, probeMs: null },
      ],
      log: WARNED.log,
      warnings: WARNED.warnings,
      deviceBytes: 0,
    });
    await addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    await addon.backends();
    expect(probes).toEqual([{ backends: ["wgpu", "cpu"], memoryBudget: 2 ** 30 }]);
    expect(seen).toEqual(["the wgpu answer backend failed"]);
    // A load without settings asks for none: the process's, whatever they are.
    probes.length = 0;
    await load({ path: standIn() }).backends();
    expect(probes).toEqual([undefined]);
  });

  it("refuses badly formed settings, gives a failed probe its kind, and passes the tests' hooks on", async () => {
    fake.current = working();
    const file = standIn();
    expect(() => load({ path: file, memoryBudget: 0 })).toThrow(expect.objectContaining({ kind: "invalid" }));
    expect(() => load({ path: file, memoryBudget: 1.5 })).toThrow(/whole number of bytes/);
    expect(() => load({ path: file, backends: [1] as unknown as string[] })).toThrow("the answer backends are a list of names (cuda, metal, wgpu, cpu)");
    probes.length = 0;
    const addon = load({ path: file, timing: true, testing: { noAdapter: true } });
    expect((await addon.testing.probeAgain({ backends: ["cpu"] })).picked).toBe("wgpu");
    expect(probes).toEqual([{ backends: ["cpu"] }]);
    await addon.testing.probeAgain();
    expect(probes).toEqual([{ backends: ["cpu"] }, undefined]);
    expect(addon.testing.injectFault("call")).toBe(true);
    expect(addon.testing.injectFault("open")).toBe(false);
    expect(addon.testing.uploads(true)).toBeNull();
    // probeAgain's report is the one backends() gives next.
    expect((await addon.backends()).picked).toBe("cpu");
    fake.current.probeAgain = async () => {
      throw new Error("[invalid] the answer backends' setting names no answer backend \"abacus\"");
    };
    expect((await rejection(addon.testing.probeAgain({ backends: ["abacus"] }))).kind).toBe("invalid");
    fake.current.probe = async () => {
      throw new Error("[invalid] the answer backends of this process were probed already");
    };
    const other = load({ path: file, timing: false });
    expect((await rejection(other.backends())).message).toContain("probed already");
    expect((await rejection(other.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) }))).kind).toBe("invalid");
    fake.current = working({ backends: () => null });
    expect((await rejection(load({ path: standIn() }).backends())).kind).toBe("failed");
  });

  it("gives a table's backend reason and a call's device time as null when the add-on leaves them out", async () => {
    fake.current = working({
      info: () => ({
        number: 1,
        rows: 2048,
        capacity: 1,
        blocks: 1,
        setupId: new Uint8Array(32),
        backend: "cpu",
        deviceBytes: 0,
        growable: true,
        cellsBytes: 1,
        packingBytes: 2,
        pending: [],
        prepared: [],
      }),
    });
    const { table } = await load({ path: standIn() }).build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    expect(table.info()).toMatchObject({ backend: "cpu", backendReason: null, deviceBytes: 0 });
    expect((await table.answer(new Uint8Array([1]))).deviceMs).toBeNull();
    const bare = fake.current.info as () => object;
    fake.current.info = () => ({ ...bare(), backendReason: "the wgpu backend failed" });
    expect(table.info().backendReason).toBe("the wgpu backend failed");
    fake.current.respond = async () => ({ answers: new Uint8Array(1), count: 1, backend: "wgpu", warnings: [], deviceMs: 2.5 });
    expect((await table.answer(new Uint8Array([1]))).deviceMs).toBe(2.5);
    table.release();
  });
});

describe("the layer's objects over the add-on", () => {
  it("turns the add-on's calls into typed results and a table into an object", async () => {
    fake.current = working();
    const addon = load({ path: standIn() });
    expect(addon.about).toEqual(ABOUT);
    expect(addon.setup(2048).profile).toEqual(PROFILE);
    expect(addon.sizes(2048, 2048).blockMasksBytes).toBe(4);
    expect(addon.tableCount()).toBe(1);
    const built = await addon.build({ rows: 2048, capacity: 2, cells: new Uint16Array(1), backend: "cpu" });
    expect(built.blockMasks).toEqual([new Uint8Array([1])]);
    expect(built.generation).toBe(1);
    expect(built.buildMs).toBe(5);
    const { table } = built;
    expect([table.rows, table.capacity, table.blocks, table.released]).toEqual([2048, 2, 1, false]);
    expect(table.write(0, 1, new Uint16Array([5]))).toEqual([0]);
    expect(await table.compileBlock(1)).toMatchObject({ block: 1, blocks: 2, generation: 2, dropped: false });
    expect(await table.respond(new Uint8Array([1, 2]))).toEqual(new Uint8Array([2, 3]));
    expect(await table.answer(new Uint8Array([1]))).toMatchObject({ count: 1, generation: 3, backend: "cpu", warnings: [] });
    expect(table.masks(0)).toEqual({ bytes: new Uint8Array([3]), generation: 3 });
    expect(table.masks(0).bytes.constructor).toBe(Uint8Array);
    expect(table.publishedMasks()).toEqual({ bytes: new Uint8Array([4]), generation: 3 });
    expect(table.info()).toMatchObject({ pending: [], generation: 3 });
    table.release();
    table.release();
    expect(table.released).toBe(true);
    expect(addon.tableCount()).toBe(0);
    for (const use of [
      () => table.write(0, 0, new Uint16Array(1)),
      () => table.masks(0),
      () => table.publishedMasks(),
      () => table.info(),
      () => table.blocks,
    ]) {
      expect(use).toThrow(expect.objectContaining({ kind: "released", message: "this IPIR+SP table was released" }));
    }
    expect((await rejection(table.compileBlock(0))).kind).toBe("released");
    expect((await rejection(table.respond(new Uint8Array(1)))).kind).toBe("released");
  });

  it("prepares blocks aside and serves them together", async () => {
    fake.current = working();
    seenEdits.length = 0;
    const addon = load({ path: standIn() });
    const { table } = await addon.build({ rows: 2048, capacity: 2, cells: new Uint16Array(1) });
    const cells = new Uint16Array(4);
    const run = { row: 3, col: 2048, cells: Uint16Array.of(7) };
    const prepared = await table.prepareBlock(1, { cells, runs: [run] });
    expect(prepared).toEqual({
      id: 9,
      table: 1,
      block: 1,
      masks: new Uint8Array([5]),
      hintsMs: 1,
      packingMs: 2,
      compileMs: 3,
      replaced: [Uint16Array.of(0)],
    });
    expect(prepared.masks.constructor).toBe(Uint8Array);
    await table.prepareBlock(0);
    await table.prepareBlock(0, { runs: [] });
    expect(seenEdits).toEqual([{ cells, runs: [run] }, {}, {}]);
    expect(table.serve([prepared, 4])).toEqual({ blocks: 2, generation: 4, served: [9, 4], dropped: [], warnings: [], previous: [] });
    expect(table.discard(prepared)).toBe(true);
    // A prepared block of another table is refused before the add-on is called.
    const foreign = { ...prepared, table: 2 };
    expect(() => table.serve([foreign])).toThrow(
      expect.objectContaining({ kind: "invalid", message: "prepared block 9 is table 2's, not this table's (1): serve it on its own table" }),
    );
    expect(() => table.discard(foreign)).toThrow(expect.objectContaining({ kind: "invalid" }));
    expect(table.discard(8)).toBe(false);
    expect(table.info().prepared).toEqual([]);
    // A bad argument rejects the promise: `prepareBlock(…).catch(…)` catches it.
    await expect(table.prepareBlock(0, { cells: [1] as unknown as Uint16Array })).rejects.toThrow(
      "a block's cells are a Uint16Array",
    );
    await expect(
      table.prepareBlock(0, { runs: [{ row: 0, col: 0, cells: [1] as unknown as Uint16Array }] }),
    ).rejects.toThrow("a run's cells are a Uint16Array");
    await expect(table.prepareBlock(0, { runs: [{ row: -1, col: 0, cells: Uint16Array.of(1) }] })).rejects.toThrow(
      /a run's row must be/,
    );
    const caught = await table.prepareBlock(1.5).catch((e: unknown) => e);
    expect(caught).toMatchObject({ kind: "invalid", message: expect.stringMatching(/block must be/) });
    expect(() => table.serve([-2])).toThrow(/a prepared block's number must be/);
    expect(() => table.discard(Number.NaN)).toThrow(/a prepared block's number must be/);
    fake.current.serveBlocks = () => {
      throw new Error("[invalid] block 3 cannot be served before block 2: a table serves its first blocks");
    };
    expect(() => table.serve([1])).toThrow(expect.objectContaining({ kind: "invalid" }));
    table.release();
    expect(() => table.serve([1])).toThrow(expect.objectContaining({ kind: "released" }));
    expect((await rejection(table.prepareBlock(0))).kind).toBe("released");
  });

  it("hands back a serve's replaced blocks as objects and answers at an earlier height through them", async () => {
    const pastCalls: unknown[][] = [];
    const held = new Set([21]);
    fake.current = working({
      serveBlocks: (_h: number, prepared: number[]) => ({
        blocks: 1,
        generation: 2,
        served: prepared,
        dropped: [],
        warnings: [],
        previous: [{ handle: 21, block: 0, masks: Buffer.from([7]) }],
      }),
      letGoPast: (handle: number) => {
        pastCalls.push(["letGo", handle]);
        return true;
      },
      releasePast: (handle: number) => held.delete(handle),
      pastInfo: (handle: number) => (held.has(handle) ? { block: 0, rows: 2048, loaded: true, making: false, bytes: 9, made: 2, madeMs: 5.5, failed: 1 } : null),
      pastCount: () => held.size,
      respondPast: async (handle: number, call: Uint8Array, past: unknown) => {
        pastCalls.push(["respondPast", handle, call, past]);
        return { answers: Buffer.from([8]), count: 1, generation: 2, backend: "cpu", warnings: ["late"] };
      },
    });
    const seen: string[] = [];
    const addon = load({ path: standIn(), onWarning: (w) => seen.push(w) });
    const { table } = await addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    const [old] = table.serve([1]).previous;
    expect(old).toBeInstanceOf(IpirSpPastBlock);
    expect([old!.block, old!.masks, old!.masks.constructor]).toEqual([0, new Uint8Array([7]), Uint8Array]);
    expect(addon.pastCount()).toBe(1);
    expect(old!.letGo()).toBe(true);
    expect(pastCalls).toEqual([["letGo", 21]]);
    expect(old!.info()).toEqual({ block: 0, rows: 2048, loaded: true, making: false, bytes: 9, made: 2, madeMs: 5.5, failed: 1 });
    const changes = { rows: Uint32Array.of(3), cols: Uint32Array.of(1000), before: Uint16Array.of(0) };
    const answered = await table.answerPast(new Uint8Array([1]), { blocks: 1, states: [old!], ...changes });
    expect(answered).toEqual({
      answers: new Uint8Array([8]),
      count: 1,
      generation: 2,
      backend: "cpu",
      warnings: ["late"],
      deviceMs: null,
      placement: null,
    });
    expect(answered.answers.constructor).toBe(Uint8Array);
    // As for answer(): the warnings stay in the result, and onWarning hears only a change of placement.
    expect(seen).toEqual([]);
    expect(pastCalls.at(-1)).toEqual(["respondPast", 7, new Uint8Array([1]), { blocks: 1, states: [21], ...changes }]);
    // The bound of states made again at a time has a kind of its own.
    fake.current!.respondPast = async () => {
      throw new Error("[past-busy] 4 calls make states of earlier heights again, the most at a time in this process");
    };
    expect(await rejection(table.answerPast(new Uint8Array([1]), { blocks: 1, states: [old!], ...changes }))).toMatchObject({
      kind: "past-busy",
      message: expect.stringContaining("the most at a time"),
    });
    // What the add-on cannot take is refused before it is called.
    const notPast = { block: 0 } as unknown as IpirSpPastBlock;
    await expect(table.answerPast(new Uint8Array([1]), { blocks: 1, states: [notPast], ...changes })).rejects.toMatchObject({ kind: "invalid" });
    await expect(
      table.answerPast(new Uint8Array([1]), { blocks: 1, states: [], ...changes, rows: [3] as unknown as Uint32Array }),
    ).rejects.toMatchObject({ kind: "invalid" });
    old!.release();
    old!.release();
    expect(old!.released).toBe(true);
    expect(addon.pastCount()).toBe(0);
    expect(() => old!.letGo()).toThrow(expect.objectContaining({ kind: "released" }));
    await expect(table.answerPast(new Uint8Array([1]), { blocks: 1, states: [old!], ...changes })).rejects.toMatchObject({ kind: "released" });
  });

  it("builds from cells given block by block, each part copied as it is given", async () => {
    fake.current = working();
    seenBuilds.length = 0;
    const addon = load({ path: standIn() });
    // An async iterable that hands the same array again with the next part's cells.
    const part = new Uint16Array(2);
    async function* parts(): AsyncGenerator<Uint16Array> {
      for (const value of [1, 2, 3]) {
        part.fill(value);
        yield part;
      }
    }
    const built = await addon.build({ rows: 2048, capacity: 3, blocks: parts() });
    expect(built.blockMasks).toEqual([new Uint8Array([6])]);
    expect(built.buildMs).toBe(8);
    expect(seenBuilds).toEqual(["begin 2048 3", "add 3 [1,1]", "add 3 [2,2]", "add 3 [3,3]", "end 3"]);
    // A plain iterable too.
    seenBuilds.length = 0;
    await addon.build({ rows: 2048, capacity: 1, blocks: [Uint16Array.of(4)] });
    expect(seenBuilds).toEqual(["begin 2048 1", "add 3 [4]", "end 3"]);

    // The iterable's own error reaches the caller as it is, and the build is discarded.
    seenBuilds.length = 0;
    const mine = new Error("the database went away");
    function* failing(): Generator<Uint16Array> {
      yield Uint16Array.of(5);
      throw mine;
    }
    await expect(addon.build({ rows: 2048, capacity: 2, blocks: failing() })).rejects.toBe(mine);
    expect(seenBuilds).toEqual(["begin 2048 2", "add 3 [5]", "discard 3"]);
    // A part the layer refuses, or one the add-on refuses, discards it too, with the layer's error.
    seenBuilds.length = 0;
    const notCells = [1] as unknown as Uint16Array;
    expect((await rejection(addon.build({ rows: 2048, capacity: 2, blocks: [notCells] }))).message).toBe(
      "a part of a table's cells is a Uint16Array",
    );
    const tooMany = { length: MAX_CELLS_AT_ONCE + 1 } as Uint16Array;
    Object.setPrototypeOf(tooMany, Uint16Array.prototype);
    expect((await rejection(addon.build({ rows: 2048, capacity: 2, blocks: [tooMany] }))).message).toContain(
      `at most ${MAX_CELLS_AT_ONCE}`,
    );
    fake.current.addBuildCells = () => {
      throw new Error("[invalid] a table allocated for 2 column blocks is built with 1 to 2 blocks of cells, got 3");
    };
    expect((await rejection(addon.build({ rows: 2048, capacity: 2, blocks: [Uint16Array.of(1)] }))).kind).toBe(
      "invalid",
    );
    expect(seenBuilds).toEqual(["begin 2048 2", "discard 3", "begin 2048 2", "discard 3", "begin 2048 2", "discard 3"]);
    fake.current.endBuild = async () => {
      throw new Error("[failed] the IPIR+SP build panicked");
    };
    fake.current.addBuildCells = () => 1;
    expect((await rejection(addon.build({ rows: 2048, capacity: 2, blocks: [Uint16Array.of(1)] }))).kind).toBe(
      "failed",
    );
    // Cells and blocks both, or cells in one array above what one call copies, are refused before the add-on.
    expect((await rejection(addon.build({ rows: 2048, capacity: 1, cells: Uint16Array.of(1), blocks: [] }))).message).toBe(
      "a table is built from cells or blocks, not both",
    );
    expect((await rejection(addon.build({ rows: 2048, capacity: 1, cells: tooMany }))).message).toContain(
      "give them as blocks",
    );
  });

  it("reports a backend that failed when told of a compiled block or a served set", async () => {
    const said = "the gpu backend panicked when told of a change of the table; the CPU answers its calls from now on";
    fake.current = working({
      compileBlock: async (_h: number, block: number) => ({
        block,
        masks: new Uint8Array([2]),
        blocks: 1,
        generation: 2,
        dropped: false,
        hintsMs: 1,
        packingMs: 2,
        compileMs: 3,
        warnings: [said],
      }),
      serveBlocks: () => ({ blocks: 1, generation: 3, served: [0], dropped: [], warnings: [said], previous: [] }),
    });
    const seen: string[] = [];
    const addon = load({ path: standIn(), onWarning: (w) => seen.push(w) });
    const { table } = await addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    expect((await table.compileBlock(0)).warnings).toEqual([said]);
    expect(table.serve([9]).warnings).toEqual([said]);
    expect(seen).toEqual([said, said]);
    // A host's handler that throws loses its warning, not the call's result.
    fake.current.respond = async (_h: number, call: Uint8Array) => ({
      answers: call,
      count: 1,
      generation: 3,
      backend: "cpu",
      warnings: [said],
    });
    const throwing = load({
      path: standIn(),
      onWarning: () => {
        throw new Error("the host's logger is down");
      },
    });
    const { table: other } = await throwing.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    expect(await other.answer(new Uint8Array([1]))).toMatchObject({ warnings: [said] });
    expect((await other.compileBlock(0)).warnings).toEqual([said]);
    expect(other.serve([9]).warnings).toEqual([said]);
  });

  it("passes the bound of answers in flight to the add-on, and gives a call above it the kind busy", async () => {
    fake.current = working({
      respond: async () => {
        throw new Error("[busy] 64 answers are in flight, the most this process takes: call again shortly");
      },
    });
    seenAnswerOptions.length = 0;
    const file = standIn();
    load({ path: file });
    const addon = load({ path: file, maxAnswersInFlight: 5 });
    expect(seenAnswerOptions).toEqual([{ maxInFlight: 5 }]);
    for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 32]) {
      expect(() => load({ path: file, maxAnswersInFlight: bad })).toThrow(
        expect.objectContaining({ kind: "invalid", message: expect.stringContaining("maxAnswersInFlight") }),
      );
    }
    expect(seenAnswerOptions).toHaveLength(1);
    const { table } = await addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    const busy = await rejection(table.respond(new Uint8Array(1)));
    expect([busy.kind, busy.message]).toEqual([
      "busy",
      "64 answers are in flight, the most this process takes: call again shortly",
    ]);
  });

  it("refuses arguments the add-on cannot take, before calling it", async () => {
    fake.current = working();
    const addon = load({ path: standIn() });
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 32]) {
      expect(() => addon.setup(bad)).toThrow(expect.objectContaining({ kind: "invalid" }));
      expect(() => addon.sizes(2048, bad)).toThrow(/cols must be a whole number from 0 to 2\^32 - 1/);
      expect((await rejection(addon.build({ rows: bad, capacity: 1, cells: new Uint16Array(1) }))).kind).toBe(
        "invalid",
      );
    }
    const notCells = [1, 2] as unknown as Uint16Array;
    expect((await rejection(addon.build({ rows: 2048, capacity: 1, cells: notCells }))).message).toBe(
      "a table's cells are a Uint16Array",
    );
    const { table } = await addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    expect(() => table.write(-1, 0, new Uint16Array(1))).toThrow(/row must be/);
    expect(() => table.write(0, 0.5, new Uint16Array(1))).toThrow(/col must be/);
    expect(() => table.write(0, 0, [1] as unknown as Uint16Array)).toThrow(/a Uint16Array/);
    expect(() => table.masks(-1)).toThrow(/block must be/);
    const caught = await table.compileBlock(Number.NaN).catch((e: unknown) => e);
    expect(caught).toMatchObject({ kind: "invalid", message: expect.stringMatching(/block must be/) });
    const numbered = addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1), backend: 5 as unknown as string });
    expect((await rejection(numbered)).message).toBe("a table's backend is named by a string, got 5");
    expect((await rejection(table.respond([1] as unknown as Uint8Array))).message).toBe("a call is a Uint8Array");
    table.release();
  });

  it("gives the add-on's errors their kind", async () => {
    const thrower = (message: unknown) => () => {
      throw message;
    };
    fake.current = working({
      sizes: thrower(new Error("[invalid] a table's rows must be a multiple of 2048")),
      respond: async () => {
        throw new Error("[refused] request 3 of the call is refused, so the call is: bad magic");
      },
      compileBlock: async () => {
        throw new Error("[failed] the IPIR+SP compile panicked");
      },
      masks: thrower(new Error("something else")),
      publishedMasks: thrower("a string"),
      write: thrower(new IpirSpError("invalid", "kept as it is")),
    });
    const addon = load({ path: standIn() });
    expect(() => addon.sizes(1, 1)).toThrow(
      expect.objectContaining({ kind: "invalid", message: "a table's rows must be a multiple of 2048" }),
    );
    const { table } = await addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    const refused = await rejection(table.respond(new Uint8Array(1)));
    expect([refused.kind, refused.message]).toEqual([
      "refused",
      "request 3 of the call is refused, so the call is: bad magic",
    ]);
    expect(refused.cause).toBeInstanceOf(Error);
    expect((await rejection(table.compileBlock(0))).kind).toBe("failed");
    expect(() => table.masks(0)).toThrow(
      expect.objectContaining({ kind: "failed", message: "the IPIR+SP add-on failed: something else" }),
    );
    expect(() => table.publishedMasks()).toThrow("the IPIR+SP add-on failed: a string");
    expect(() => table.write(0, 0, new Uint16Array(1))).toThrow("kept as it is");
    fake.current.info = () => null;
    expect(() => table.info()).toThrow(/holds this IPIR\+SP table no more/);
    fake.current.build = async () => {
      throw new Error("[invalid] no answer backend");
    };
    expect((await rejection(addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) }))).kind).toBe(
      "invalid",
    );
    expect(addonError(new IpirSpError("refused", "x")).kind).toBe("refused");
    // An argument N-API cannot convert is the caller's mistake; any other error without a kind is the add-on's.
    const converting = "Failed to convert JavaScript value `Number 5 ` into rust type `String`";
    const conversion = Object.assign(new Error(converting), { code: "StringExpected" });
    expect([addonError(conversion).kind, addonError(conversion).message]).toEqual([
      "invalid",
      `an argument the add-on cannot take: ${converting}`,
    ]);
    const wrongArray = Object.assign(new Error("Expected Uint16Array, got Uint8Array"), { code: "InvalidArg" });
    expect(addonError(wrongArray).kind).toBe("invalid");
    expect(addonError(Object.assign(new Error("odd"), { code: "GenericFailure" })).kind).toBe("failed");
    expect(addonError(null).kind).toBe("failed");
  });
});

describe("the pools, over the add-on", () => {
  it("builds on the build pool by default, on the main pool when asked, and gives the pools", async () => {
    const given: unknown[] = [];
    const base = working();
    fake.current = working({
      build: (rows: number, capacity: number, cells: Uint16Array, options?: { pool?: string }) => {
        given.push(options);
        return (base.build as (...a: unknown[]) => Promise<unknown>)(rows, capacity, cells, options);
      },
    });
    const addon = load({ path: standIn() });
    const cells = new Uint16Array(1);
    const byDefault = await addon.build({ rows: 2048, capacity: 1, cells });
    expect([byDefault.pool, byDefault.warnings]).toEqual(["build", []]);
    expect(byDefault.table.info().pool).toBe("build");
    expect((await addon.build({ rows: 2048, capacity: 1, cells, pool: "main" })).pool).toBe("main");
    await addon.build({ rows: 2048, capacity: 1, cells, backend: "cpu", pool: "build" });
    expect(given).toEqual([undefined, { pool: "main" }, { backend: "cpu", pool: "build" }]);
    const refused = await rejection(addon.build({ rows: 2048, capacity: 1, cells, pool: "gpu" as "main" }));
    expect([refused.kind, refused.message]).toEqual(["invalid", 'a build runs on the pool "build" or "main", not "gpu"']);
    expect(given).toHaveLength(3);
    expect(addon.pools()).toEqual({
      main: { threads: 16, priority: "qos default", lowered: false, running: 0, waiting: 0 },
      build: { threads: 8, priority: "qos utility", lowered: true, running: 0, waiting: 0 },
      past: { most: 4, taken: 1 },
    });
    fake.current.pools = () => {
      throw new Error("[failed] the IPIR+SP pools panicked");
    };
    expect(() => addon.pools()).toThrow(expect.objectContaining({ kind: "failed" }));
  });

  it("reports a build's warnings to onWarning and in its result", async () => {
    const warning = "the build pool's threads run at the priority they had: lowering it failed (EPERM)";
    fake.current = working({
      build: async () => ({ handle: 7, blockMasks: [], buildMs: 1, pool: "build", warnings: [warning] }),
    });
    const seen: string[] = [];
    const addon = load({ path: standIn(), onWarning: (w) => seen.push(w) });
    const built = await addon.build({ rows: 2048, capacity: 1, cells: new Uint16Array(1) });
    expect(built.warnings).toEqual([warning]);
    expect(seen).toEqual([warning]);
  });

  it("passes the build pool's size to the add-on, and refuses one that is not a whole number of 1 or more", () => {
    const sizes: unknown[] = [];
    fake.current = working({ configurePools: (options: unknown) => void sizes.push(options) });
    const file = standIn();
    load({ path: file });
    expect(sizes).toEqual([]);
    load({ path: file, buildThreads: 3 });
    expect(sizes).toEqual([{ buildThreads: 3 }]);
    for (const [bad, shown] of [
      [0, "0"],
      [-2, "-2"],
      [1.5, "1.5"],
      [Number.NaN, "NaN"],
      [2 ** 53, "9007199254740992"],
      ["4", '"4"'],
    ] as const) {
      expect(() => load({ path: file, buildThreads: bad as number })).toThrow(
        expect.objectContaining({ kind: "invalid", message: `buildThreads must be a whole number of 1 or more, got ${shown}` }),
      );
    }
    // Checked before the file is looked for.
    expect(() => load({ path: path.join(DIR, "absent.node"), buildThreads: 0 })).toThrow(
      expect.objectContaining({ kind: "invalid" }),
    );
    expect(sizes).toHaveLength(1);
    fake.current.configurePools = () => {
      throw new Error("[invalid] the build pool has 8 threads already: its size is set once, before the pool's first use");
    };
    expect(() => load({ path: file, buildThreads: 4 })).toThrow(
      expect.objectContaining({
        kind: "invalid",
        message: "the build pool has 8 threads already: its size is set once, before the pool's first use",
      }),
    );
  });
});
