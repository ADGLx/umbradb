import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { MOD_DUST_SETTINGS, modDust } from "../../../src/features/mod-dust/mod-dust.js";
import { MOD_SHIELDED_SETTINGS, modShielded } from "../../../src/features/mod-shielded/mod-shielded.js";
import { startUmbraDB } from "../../../src/library/start-umbradb.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { load } from "../../../src/private-sync/ipir-sp/index.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  assembleCall,
  IPIR_SP_1,
  masksToDownload,
  parseManifest,
  placeRecord,
  planCalls,
  recordOfRow,
  splitAnswers,
} from "../../../src/private-sync/tables/index.js";
import type { EngineOptions } from "../../../src/private-sync/tables/module/index.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { libraryData } from "../../library/library-fixtures.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { ADDON_FILE, addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { ALL_NAMES, ChainModel, ModelSubmodule } from "../../private-sync/tables/module/model.js";
import { GENESIS_MS, parametersProvider } from "../mod-dust/harness.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../../runner/process-backends.js";
import { manifestReaches, startRun } from "./harness.js";

/**
 * The answer-backend settings of the two sync modules, `answerBackends` and `deviceMemoryBudget`: in both modules'
 * settings, operational; each module's reach its engine; two modules of one process that give different values are
 * refused at the start, naming both; and a module given `["cpu"]` over the IPIR+SP add-on answers on the CPU and says
 * so. The add-on has one setting a process, and each test file runs in a process of its own: this file's add-on test
 * is the only one here that probes it (the others run on the stand-in engine).
 */

const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

/** Whether `error` or one of its causes has a message matching `pattern`. */
function caused(error: unknown, pattern: RegExp): boolean {
  for (let at = error, n = 0; at !== undefined && at !== null && n < 10; at = (at as { cause?: unknown }).cause, n++) {
    if (pattern.test(String((at as { message?: unknown }).message))) return true;
  }
  return false;
}

/** Every message of `error` and its causes, for a failure's text. */
function messages(error: unknown): string {
  const found: string[] = [];
  for (let at = error, n = 0; at !== undefined && at !== null && n < 10; at = (at as { cause?: unknown }).cause, n++) {
    found.push(String((at as { message?: unknown }).message));
  }
  return found.join(" <- ");
}

/**
 * Starts both sync modules in one process on `db`, each with its settings, over one engine function; resolves once the
 * start settled (rejecting with a refused start's error). The in-memory blocks are of ledger 9 from genesis.
 */
async function startBoth(
  db: ProcessDatabase,
  engine: (options: EngineOptions) => TableEngine,
  settings: { readonly shielded: Record<string, unknown>; readonly dust: Record<string, unknown> },
): Promise<{ stop(): Promise<void> }> {
  const modules = [parametersProvider(), modShielded(engine) as ModuleDeclaration, modDust(engine) as ModuleDeclaration];
  const config: Record<string, Record<string, unknown>> = {
    "mod-shielded": { folder: folder(), ...settings.shielded },
    "mod-dust": { folder: folder(), ...settings.dust },
  };
  const entries = [
    ...libraryData(db.setting, [], {}, 0).entries,
    ...modules.map((m) => ({ id: m.id, start: 0, version: m.version, config: config[m.id] ?? {} })),
  ];
  const source = new InMemoryBlockSource({ head: 4n, items: (block) => ({ timestampMs: GENESIS_MS + block.height * 3_600_000n, ledger: "v9" }) });
  const handle = startUmbraDB({ config: { data: { entries } }, modules, source });
  await handle.started;
  return { stop: () => handle.stop() };
}

describe("the answer-backend settings of both sync modules", () => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  it("are operational settings of each module, checked when the configuration is", () => {
    for (const schema of [MOD_SHIELDED_SETTINGS, MOD_DUST_SETTINGS]) {
      for (const field of ["answerBackends", "deviceMemoryBudget"] as const) {
        expect(schema.shape[field].meta()?.kind, field).toBe("operational");
      }
      expect(schema.parse({ folder: "f" })).not.toHaveProperty("answerBackends");
      expect(schema.parse({ folder: "f", answerBackends: ["cpu"], deviceMemoryBudget: 1 << 30 })).toMatchObject({
        answerBackends: ["cpu"],
        deviceMemoryBudget: 1 << 30,
      });
    }
  });

  it("refuse a configuration that names an unknown backend or a budget of 0, as the configuration's error", async () => {
    const engine = (): TableEngine => new StandInEngine({ profile: IPIR_SP_1 });
    const refused = await startBoth(await backend.database(), engine, {
      shielded: { answerBackends: ["cpu", "gpu"] },
      dust: { deviceMemoryBudget: 0 },
    }).then(
      async (run) => {
        await run.stop();
        return undefined;
      },
      (error: unknown) => error,
    );
    const text = messages(refused);
    expect(text).toMatch(
      /config\.answerBackends\[1\] \(mod-shielded from 0\): the answer backends' setting names no answer backend "gpu": it may list cuda, metal, wgpu and cpu/,
    );
    expect(text).toMatch(/config\.deviceMemoryBudget \(mod-dust from 0\): a device memory budget is a whole number of bytes above 0/);
  }, 120_000);

  it("reach each module's engine as the add-on's load options, and both modules start when they give the same", async () => {
    const given: { backends?: readonly string[]; memoryBudget?: number }[] = [];
    const engine = (options: EngineOptions): TableEngine => {
      given.push({ ...options });
      return new StandInEngine({ profile: IPIR_SP_1 });
    };
    const same = { answerBackends: ["metal", "cpu"], deviceMemoryBudget: 1 << 30 };
    const run = await startBoth(await backend.database(), engine, { shielded: same, dust: same });
    await run.stop();
    expect(given).toHaveLength(2);
    for (const options of given) expect(options).toMatchObject({ backends: ["metal", "cpu"], memoryBudget: 1 << 30, onWarning: expect.any(Function) });
    // Without the settings, no option: the add-on's own default.
    given.length = 0;
    const plain = await startBoth(await backend.database(), (options) => engine(options), { shielded: {}, dust: {} });
    await plain.stop();
    expect(given.map((options) => Object.keys(options))).toEqual([["onWarning"], ["onWarning"]]);
  }, 120_000);

  it("refuse a start whose two sync modules give different values, naming both modules and both values", async () => {
    const engine = (): TableEngine => new StandInEngine({ profile: IPIR_SP_1 });
    const refused = await startBoth(await backend.database(), engine, {
      shielded: { answerBackends: ["wgpu", "cpu"] },
      dust: { answerBackends: ["cpu"], deviceMemoryBudget: 1 << 30 },
    }).then(
      async (run) => {
        await run.stop();
        return undefined;
      },
      (error: unknown) => error,
    );
    // The modules start in the process's order: whichever started second is refused, naming the first.
    const shielded = "answerBackends wgpu,cpu and deviceMemoryBudget none";
    const dust = `answerBackends cpu and deviceMemoryBudget ${1 << 30}`;
    const either = [
      `mod-dust is refused: its ${dust} differ from mod-shielded's, which started first in this process: ${shielded}.`,
      `mod-shielded is refused: its ${shielded} differ from mod-dust's, which started first in this process: ${dust}.`,
    ];
    expect(
      either.some((text) => caused(refused, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))),
      messages(refused),
    ).toBe(true);
    expect(caused(refused, /The IPIR\+SP add-on has one setting a process/)).toBe(true);
  }, 120_000);
});

const { addon, skip } = addonOrSkip();

describe.skipIf(addon === undefined)(`mod-shielded over the add-on with answerBackends ["cpu"]${skip}`, () => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  it("answers on the CPU, the add-on opening no device, and logs the backend picked", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const head = 12;
    const model = new ChainModel("answer backends: the cpu");
    const run = await startRun(await backend.database(), {
      head,
      folder: folder(),
      serve: true,
      module: modShielded((options) => load({ ...options, path: ADDON_FILE })) as ModuleDeclaration,
      settings: { answerBackends: ["cpu"], chunks: { commitments: 2000, nullifiers: 2000, paths: 8 }, startWithin: 0 },
      submodules: [new ModelSubmodule(model, { id: "test-shielded-all", names: ALL_NAMES })],
    });
    try {
      const origin = run.origin!;
      await manifestReaches(origin, head);
      expect(lines).toContain("mod-shielded: IPIR+SP answers are made by the cpu backend (setting cpu)");
      // The process's report: only the CPU listed, no device opened.
      const report = await addon!.backends();
      expect(report).toMatchObject({ order: ["cpu"], picked: "cpu", memoryBudget: null, warnings: [], deviceBytes: 0 });
      expect(report.backends.map((b) => [b.name, b.state])).toEqual([
        ["cuda", "not-listed"],
        ["metal", "not-listed"],
        ["wgpu", "not-listed"],
        ["cpu", "picked"],
      ]);
      expect(report.backends.find((b) => b.name === "wgpu")!.adapter).toBeNull();
      // A wallet's call for the last commitment record, answered by the only backend the process has, decodes to it.
      const manifest = parseManifest("mod-shielded", await (await fetch(`${origin}/shielded/${head}/manifest`)).text());
      const entry = manifest.names.commitments!;
      const blocks: Uint8Array[] = [];
      for (const part of masksToDownload(manifest, ["commitments"])) {
        blocks.push(new Uint8Array(await (await fetch(`${origin}/shielded/${part.route}?genesis=${manifest.genesis}`)).arrayBuffer()));
      }
      // The masks file's header: the profile's magic and the setup identifier, which any table of the same rows gives.
      const probe = await addon!.build({ rows: entry.rows!, capacity: 1, cells: new Uint16Array(entry.rows! * IPIR_SP_1.ring) });
      expect(probe.table.info().backend).toBe("cpu");
      const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
      probe.table.release();
      const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom("answer backends: the cpu").source });
      const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks: Buffer.concat([header, ...blocks]) });
      const key = entry.entries! - 1;
      const layout = { rows: entry.rows!, tables: entry.tables! };
      const place = placeRecord(IPIR_SP_1, 98, layout, key);
      const [plan] = planCalls(manifest, "commitments", [{ table: place.table, row: place.row }], "full");
      const call = await assembleCall<IpirRequest>(plan!, { request: (_setup, r) => client.request(r) });
      const response = await fetch(`${origin}/shielded/${head}/query/commitments?genesis=${manifest.genesis}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: call.body as Uint8Array<ArrayBuffer>,
      });
      expect(response.status).toBe(200);
      const answers = splitAnswers(plan!, new Uint8Array(await response.arrayBuffer()));
      const real = answers.findIndex((a) => a.real);
      const cells = client.decode(call.requests[real]!.state, answers[real]!.answer);
      expect(Buffer.from(recordOfRow(IPIR_SP_1, 98, layout, key, cells)).equals(Buffer.from(model.commitmentRecord(key)))).toBe(true);
      client.free();
      expect(lines.filter((l) => l.includes("wgpu"))).toEqual([]);
    } finally {
      await run.handle.stop();
      spy.mockRestore();
    }
  }, 300_000);
});
