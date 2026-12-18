import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { modDust } from "../../../src/features/mod-dust/mod-dust.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { load } from "../../../src/private-sync/ipir-sp/index.js";
import { ADDON_FILE, addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { ALL_DUST_NAMES, DustModel, DustSubmodule, dustFolder } from "../../private-sync/tables/module/dust-model.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { get, startRun } from "./harness.js";

/**
 * `mod-dust` over the IPIR+SP add-on with `answerBackends` naming one backend the add-on does not have: the list is
 * strict (no `cpu` after it), so the process has no answer backend. The module logs that at its start, and its tables
 * are refused with the add-on's message, naming the setting and the probe's report; its routes answer `not-ready`.
 * The test names the native backend this host's add-on does not build: CUDA on macOS (built only with its feature,
 * which `build.sh native` adds where it finds NVRTC), Metal elsewhere. In a process of its own, as every test file: the
 * add-on has one setting a process.
 * Skipped without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;
const ABSENT = process.platform === "darwin" ? "cuda" : "metal";
const REASON =
  process.platform === "darwin"
    ? "this add-on was built without the Cargo feature `cuda-13` or `cuda-12`"
    : "this add-on has no Metal backend";

describe.skipIf(addon === undefined)(`mod-dust over the add-on with answerBackends ["${ABSENT}"]${skip}`, () => {
  const folder = dustFolder();
  beforeAll(() => backend.start(), 120_000);
  afterAll(async () => {
    await backend.stop();
    folder.done();
  });

  it("logs at its start that no listed backend passed, and its tables are refused with the add-on's message", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const model = new DustModel("answer backends: none passes", { eras: [0] });
    const refusal = `no IPIR+SP answer backend of the setting ${ABSENT} passed its probe: `;
    const run = await startRun(await backend.database(), {
      head: 4,
      fork: 0,
      folder: folder.path,
      serve: true,
      module: modDust((options) => load({ ...options, path: ADDON_FILE })) as ModuleDeclaration,
      settings: { answerBackends: [ABSENT], chunks: { paths: 8, "first-coins": 2000, "generation-paths": 8 }, startWithin: 0 },
      submodules: [new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES })],
    });
    try {
      const until = Date.now() + 60_000;
      while (!lines.some((l) => l.includes(refusal))) {
        if (Date.now() > until) throw new Error(`mod-dust's tables were not refused: ${lines.join(" | ")}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // At the start, the add-on's report, as a warning: nothing of the setting passed.
      expect(lines).toContain(`mod-dust: no IPIR+SP answer backend of the setting ${ABSENT} passed its probe`);
      // The tables' build, refused with the add-on's message and the probe's report in it.
      const refused = lines.find((l) => l.includes(refusal))!;
      expect(refused.startsWith("mod-dust: ")).toBe(true);
      expect(refused).toContain(`${ABSENT}: not-built (${REASON})`);
      expect(refused).toContain("cpu: not-listed (not in the answer backends' setting)");
      expect((await get(`${run.origin!}/dust/manifest`)).json).toMatchObject({ code: "not-ready" });
      const report = await addon!.backends();
      expect(report).toMatchObject({ order: [ABSENT], picked: null });
    } finally {
      await run.handle.stop();
      spy.mockRestore();
    }
  }, 120_000);
});
