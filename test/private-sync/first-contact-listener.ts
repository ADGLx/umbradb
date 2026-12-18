import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { modDust } from "../../src/features/mod-dust/mod-dust.js";
import { MOD_SHIELDED_COMMITMENTS } from "../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { MOD_SHIELDED_NULLIFIERS } from "../../src/features/mod-shielded-nullifiers/mod-shielded-nullifiers.js";
import { MOD_SHIELDED_OUTPUTS } from "../../src/features/mod-shielded-outputs/mod-shielded-outputs.js";
import { MOD_SHIELDED_PATHS } from "../../src/features/mod-shielded-paths/mod-shielded-paths.js";
import { modShielded } from "../../src/features/mod-shielded/mod-shielded.js";
import { startUmbraDB, type UmbraDBHandle } from "../../src/library/start-umbradb.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import type { TableEngine } from "../../src/private-sync/tables/follow/index.js";
import type { SyncModule } from "../../src/private-sync/tables/index.js";
import { TapeNode } from "../../tools/tape/index.js";
import { genesisOf } from "../backbone/ingest-harness.js";
import { SHIELDED_CORE } from "../features/mod-shielded-commitments/chain-harness.js";
import { submoduleModule } from "../features/mod-dust/harness.js";
import { FIXTURE_HEAD, fixtureChain } from "../features/mod-shielded/fixture-chain.js";
import type { ProcessDatabase } from "../runner/process-backends.js";
import { core, entryOf } from "../runner/process-build.js";
import { ALL_DUST_NAMES, DustModel, DustSubmodule, TEST_DUST_CHUNKS } from "./tables/module/dust-model.js";
import { areaOf } from "./tables/windows.js";

/**
 * A test listener of both sync modules for the first contact: UmbraDB as a library host starts it (`startUmbraDB`, its
 * module API on a free port) over the shielded submodules' fixture chain, served by a tape node, with the ledger's core
 * modules and `core-ledger-parameters`; `mod-shielded` with its four submodules over the stored outputs and inputs, and
 * `mod-dust` with a test submodule of every Dust name over a Dust model (the fixture chain holds no Dust events). The
 * engine of both modules is the caller's: the stand-in, or the add-on.
 */

/**
 * A listener of both sync modules, the chain's genesis (64 hex digits) and its head. `close` resolves once the modules'
 * folder has stopped changing: a module is not told of a stop, so a file of a past height it began before the stop is
 * still written after it, and the caller removes the folder next.
 */
export interface BothModules {
  readonly origin: string;
  readonly genesis: string;
  readonly head: number;
  close(): Promise<void>;
}

/** Starts the listener on `db`, its modules' files under `folder`; resolves once both modules publish the head. */
export async function startBothModules(db: ProcessDatabase, engine: () => TableEngine, folder: string): Promise<BothModules> {
  const chain = await fixtureChain();
  const records = chain.scenario.records;
  const node = await TapeNode.start({ records });
  const genesisHash = genesisOf(records)!;
  const user: ModuleDeclaration[] = [
    modShielded(engine) as ModuleDeclaration,
    MOD_SHIELDED_COMMITMENTS as ModuleDeclaration,
    MOD_SHIELDED_OUTPUTS as ModuleDeclaration,
    MOD_SHIELDED_NULLIFIERS as ModuleDeclaration,
    MOD_SHIELDED_PATHS as ModuleDeclaration,
    modDust(engine) as ModuleDeclaration,
    submoduleModule(new DustSubmodule(new DustModel("first contact"), { id: "test-dust-all", names: ALL_DUST_NAMES })),
  ];
  const settings: Record<string, Record<string, unknown>> = {
    "mod-shielded": { folder: `${folder}/mod-shielded` },
    "mod-dust": { folder: `${folder}/mod-dust`, chunks: TEST_DUST_CHUNKS },
  };
  const entries = [
    core(db.setting, 0, { extra: { node: node.url, genesisHash } }),
    ...SHIELDED_CORE.map((module) => entryOf(module, 0)),
    ...user.map((module) => entryOf(module, 0, settings[module.id] ?? {})),
  ];
  const lines: string[] = [];
  let handle: UmbraDBHandle | undefined;
  try {
    handle = startUmbraDB({ config: { data: { entries } }, modules: user, network: { api: { port: 0 } }, log: (line) => lines.push(line) });
    await handle.started;
    const api = handle.status().listening.api!;
    const origin = `http://${api.host.includes(":") ? `[${api.host}]` : api.host}:${api.port}`;
    for (const module of ["mod-shielded", "mod-dust"] as const) await reaches(origin, module, FIXTURE_HEAD, lines);
    const started = handle;
    return {
      origin,
      genesis: genesisHash.replace(/^0x/, ""),
      head: FIXTURE_HEAD,
      async close() {
        try {
          await started.stop();
          await settled(folder);
        } finally {
          await node.close();
        }
      },
    };
  } catch (error) {
    await handle?.stop().catch(() => undefined);
    await node.close();
    throw new Error(`${(error as Error).message}; log ${lines.slice(-15).join(" | ")}`);
  }
}

/** Every file under `folder` with its size and time of change, one per line. */
function listing(folder: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat !== undefined) lines.push(`${path} ${stat.size} ${stat.mtimeMs}`);
      }
    }
  };
  try {
    walk(folder);
  } catch {
    return `changing ${Date.now()}`;
  }
  return lines.sort().join("\n");
}

/** Waits until nothing under `folder` changed for `quiet` ms, at most `ms`. */
async function settled(folder: string, quiet = 1_000, ms = 60_000): Promise<void> {
  const until = Date.now() + ms;
  let last = listing(folder);
  let since = Date.now();
  while (Date.now() - since < quiet && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const now = listing(folder);
    if (now !== last) {
      last = now;
      since = Date.now();
    }
  }
}

/** Waits until `GET /<area>/manifest` of `module` answers the manifest of `height`. */
async function reaches(origin: string, module: SyncModule, height: number, lines: readonly string[], ms = 180_000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    const response = await fetch(`${origin}/${areaOf(module).name}/manifest`);
    const text = await response.text();
    if (response.status === 200 && (JSON.parse(text) as { height?: number }).height === height) return;
    if (Date.now() > until) throw new Error(`${module} has no manifest of ${height} after ${ms} ms: ${response.status} ${text.slice(0, 200)}; log ${lines.slice(-15).join(" | ")}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
