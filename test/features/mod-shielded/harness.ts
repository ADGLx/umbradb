import { z } from "zod";

import type { LedgerParameterReader } from "../../../src/backbone/core-ledger-parameters/core-ledger-parameters.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { modShielded, shieldedRegistryOf } from "../../../src/features/mod-shielded/mod-shielded.js";
import { startUmbraDB, type UmbraDBHandle } from "../../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { cursorReaches, libraryData } from "../../library/library-fixtures.js";
import type { ProcessDatabase } from "../../runner/process-backends.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { IPIR_SP_1 } from "../../../src/private-sync/tables/index.js";
import type { ModelSubmodule } from "../../private-sync/tables/module/model.js";

/**
 * `mod-shielded` in the real process (`startUmbraDB`) over blocks of an `InMemoryBlockSource`: its test submodules are
 * modules that require its registry and register a builder over the test chain's model
 * (`test/private-sync/tables/module/model.ts`); a test module provides `ledger-parameters` with a fixed `globalTtl`,
 * since the in-memory blocks hold no ledger; the tables run on the stand-in engine, at the module's own profile. Block
 * h's time is an hour after h − 1's, from 2026-01-01, so a day is 24 blocks.
 */

/** The `globalTtl` the test provider gives at every height. */
export const TEST_GLOBAL_TTL = 1_209_600n;

/** The time of block 0, milliseconds since 1970. */
export const GENESIS_MS = BigInt(Date.UTC(2026, 0, 1));

/** A provider of the `process` item `ledger-parameters` giving `globalTtl` at every height. */
export function parametersProvider(globalTtl = TEST_GLOBAL_TTL): ModuleDeclaration {
  const reader: LedgerParameterReader = Object.freeze({
    governanceAt: () => ({ globalTtl, shieldedRootTtl: globalTtl, dust: { nightDustRatio: 0n, generationDecayRate: 0n, dustGracePeriodSeconds: 0n } }),
    at: async () => null,
  });
  return defineModule({
    id: "test-ledger-parameters",
    version: "1.0.0",
    requires: ["blocks"],
    provides: [{ name: "ledger-parameters", lifetimes: ["process"] }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-db"(p) {
        p.publish("ledger-parameters", reader);
      },
    },
  }) as ModuleDeclaration;
}

/** A test submodule as a module of the process: it requires the registry and registers its builder. */
export function submoduleModule(sub: ModelSubmodule): ModuleDeclaration {
  return defineModule({
    id: sub.options.id,
    version: "1.0.0",
    requires: ["mod-shielded-registry"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        shieldedRegistryOf(p).register(sub.registration);
      },
    },
  }) as ModuleDeclaration;
}

/** `mod-shielded` over the stand-in engine, of the module's profile (`ipir-sp-1`). */
export function standInShielded(engine: TableEngine = new StandInEngine({ profile: IPIR_SP_1 })): ModuleDeclaration {
  return modShielded(() => engine) as ModuleDeclaration;
}

/** How a run is set up. */
export interface RunOptions {
  /** The in-memory chain's finalized head at the start. */
  readonly head: number;
  readonly folder: string;
  readonly submodules?: readonly ModelSubmodule[];
  /** `mod-shielded` itself: the stand-in's by default. */
  readonly module?: ModuleDeclaration;
  /** `mod-shielded`'s settings besides its folder. */
  readonly settings?: Record<string, unknown>;
  /** S: 0 by default. */
  readonly start?: number;
  /** Serve the module API on a free port. */
  readonly serve?: boolean;
}

/** A run: the process, its block source (to raise the head), and its module API's origin when served. */
export interface Run {
  readonly handle: UmbraDBHandle;
  readonly source: InMemoryBlockSource;
  readonly origin: string | undefined;
}

/** Starts the process on `db`; resolves once `started` settled (rejecting with a refused start's error). */
export async function startRun(db: ProcessDatabase, options: RunOptions): Promise<Run> {
  const start = options.start ?? 0;
  const shielded = options.module ?? standInShielded();
  const modules = [parametersProvider(), shielded, ...(options.submodules ?? []).map(submoduleModule)];
  const data = libraryData(db.setting, [], {}, start);
  const entries = [
    ...data.entries,
    ...modules.map((m) => ({
      id: m.id,
      start,
      version: m.id === "mod-shielded" ? UMBRADB_VERSION : m.version,
      config: m.id === "mod-shielded" ? { folder: options.folder, ...options.settings } : {},
    })),
  ];
  const source = new InMemoryBlockSource({ head: BigInt(options.head), items: (block) => ({ timestampMs: GENESIS_MS + block.height * 3_600_000n }) });
  const handle = startUmbraDB({
    config: { data: { entries } },
    modules,
    source,
    ...(options.serve === true ? { network: { api: { port: 0 } } } : {}),
  });
  await handle.started;
  const api = handle.status().listening.api;
  const origin = api === null || api === undefined ? undefined : `http://${api.host.includes(":") ? `[${api.host}]` : api.host}:${api.port}`;
  return { handle, source, origin };
}

/** Waits until `GET /mod-shielded/manifest` answers the manifest of `height`; rejects after `ms`. */
export async function manifestReaches(origin: string, height: number, ms = 60_000): Promise<Record<string, any>> {
  const until = Date.now() + ms;
  for (;;) {
    const response = await fetch(`${origin}/mod-shielded/manifest`);
    const text = await response.text();
    if (response.status === 200) {
      const json = JSON.parse(text) as Record<string, any>;
      if (json.height === height) return json;
    }
    if (Date.now() > until) throw new Error(`the manifest is not at height ${height} after ${ms} ms: ${response.status} ${text.slice(0, 200)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export { cursorReaches };
