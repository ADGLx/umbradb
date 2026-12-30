import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MOD_DUST_SETTINGS, modDust } from "../../../src/features/mod-dust/mod-dust.js";
import { MOD_SHIELDED_SETTINGS, modShielded } from "../../../src/features/mod-shielded/mod-shielded.js";
import { startUmbraDB } from "../../../src/library/start-umbradb.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { IPIR_SP_1 } from "../../../src/private-sync/tables/index.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { libraryData } from "../../library/library-fixtures.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { GENESIS_MS, parametersProvider } from "../mod-dust/harness.js";

/**
 * The two sync modules' `folder` left out of the configuration: `$HOME/.umbradb-data/<module>`, made with its parents
 * when the module starts. `HOME` is a temporary folder here.
 */

const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;

describe("the default folder of both sync modules", () => {
  let home: ReturnType<typeof tempFolder>;
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);
  beforeEach(() => {
    home = tempFolder();
    vi.stubEnv("HOME", home.path);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    home.done();
  });

  it("is under the home folder, and gives way to a folder the configuration names", () => {
    for (const [id, schema] of [["mod-shielded", MOD_SHIELDED_SETTINGS], ["mod-dust", MOD_DUST_SETTINGS]] as const) {
      expect(schema.parse({}).folder).toBe(join(home.path, ".umbradb-data", id));
      expect(schema.parse({ folder: "f" }).folder).toBe("f");
      expect(schema.safeParse({ folder: "" }).success).toBe(false);
      expect(schema.shape.folder.meta()?.kind).toBe("operational");
    }
  });

  it("is made when absent, and holds each module's files", async () => {
    const engine = (): TableEngine => new StandInEngine({ profile: IPIR_SP_1 });
    const modules = [parametersProvider(), modShielded(engine) as ModuleDeclaration, modDust(engine) as ModuleDeclaration];
    const entries = [
      ...libraryData((await backend.database()).setting, [], {}, 0).entries,
      ...modules.map((m) => ({ id: m.id, start: 0, version: m.version, config: {} })),
    ];
    const source = new InMemoryBlockSource({ head: 4n, items: (block) => ({ timestampMs: GENESIS_MS + block.height * 3_600_000n, ledger: "v9" }) });
    expect(readdirSync(home.path)).toEqual([]);
    const handle = startUmbraDB({ config: { data: { entries } }, modules, source });
    try {
      await handle.started;
      const data = join(home.path, ".umbradb-data");
      await vi.waitFor(
        () => {
          expect(existsSync(join(data, "mod-shielded", "module.json"))).toBe(true);
          expect(existsSync(join(data, "mod-dust", "era-0", "module.json"))).toBe(true);
        },
        { timeout: 30_000, interval: 50 },
      );
      expect(readdirSync(data).sort()).toEqual(["mod-dust", "mod-shielded"]);
    } finally {
      await handle.stop();
    }
  }, 120_000);
});
