import { z } from "zod";

import type { LedgerParameterReader } from "../../../src/backbone/core-ledger-parameters/core-ledger-parameters.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { dustRegistryOf, type ModDustOptions, modDust } from "../../../src/features/mod-dust/mod-dust.js";
import type { DustParameterValues } from "../../../src/ledger/types.js";
import { startUmbraDB, type UmbraDBHandle } from "../../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import { IPIR_SP_1 } from "../../../src/private-sync/tables/index.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { cursorReaches, libraryData } from "../../library/library-fixtures.js";
import type { ProcessDatabase } from "../../runner/process-backends.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import type { DustSubmodule } from "../../private-sync/tables/module/dust-model.js";

/**
 * `mod-dust` in the real process (`startUmbraDB`) over blocks of an `InMemoryBlockSource` whose ledger version the test
 * chooses per height (`v8` before the fork, `v9` from it), which `core-block-commit` stores and the module's era
 * helper reads. Its test submodules are modules that require its registry and register a builder over the Dust test
 * chain (`test/private-sync/tables/module/dust-model.ts`); a test module provides `ledger-parameters` (`globalTtl` and
 * the Dust parameters, which may change at a height), since the in-memory blocks hold no ledger; the tables run on the
 * stand-in engine, at the module's own profile. Block h's time is an hour after h − 1's, from 2026-01-01.
 */

/** The `globalTtl` the test provider gives at every height. */
export const TEST_GLOBAL_TTL = 1_209_600n;

/** The time of block 0, milliseconds since 1970. */
export const GENESIS_MS = BigInt(Date.UTC(2026, 0, 1));

/** The Dust parameters the test provider gives (before a change). */
export const TEST_DUST: DustParameterValues = Object.freeze({ nightDustRatio: 5_000_000_000n, generationDecayRate: 8_267n, dustGracePeriodSeconds: 10_800n });

/** Block `height`'s time, whole seconds since 1970. */
export const blockSeconds = (height: number): number => Number((GENESIS_MS + BigInt(height) * 3_600_000n) / 1000n);

/** A change of the Dust parameters at a height. */
export interface ParameterChange {
  readonly at: number;
  readonly dust: DustParameterValues;
}

/** A provider of the `process` item `ledger-parameters`: `globalTtl` and the Dust parameters, changed at `change.at`. */
export function parametersProvider(change?: ParameterChange): ModuleDeclaration {
  const reader: LedgerParameterReader = Object.freeze({
    governanceAt: (height: bigint) => ({
      globalTtl: TEST_GLOBAL_TTL,
      shieldedRootTtl: TEST_GLOBAL_TTL,
      dust: change !== undefined && height >= BigInt(change.at) ? change.dust : TEST_DUST,
    }),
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
export function submoduleModule(sub: DustSubmodule): ModuleDeclaration {
  return defineModule({
    id: sub.options.id,
    version: "1.0.0",
    requires: ["mod-dust-registry"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        dustRegistryOf(p).register(sub.registration);
      },
    },
  }) as ModuleDeclaration;
}

/** `mod-dust` over the stand-in engine, of the module's profile (`ipir-sp-1`). */
export function standInDust(options: ModDustOptions = {}, engine: TableEngine = new StandInEngine({ profile: IPIR_SP_1 })): ModuleDeclaration {
  return modDust(() => engine, options) as ModuleDeclaration;
}

/** How a run is set up. */
export interface RunOptions {
  /** The in-memory chain's finalized head at the start. */
  readonly head: number;
  readonly folder: string;
  /** The first height of ledger 9: below it the blocks are of `v8`. */
  readonly fork: number;
  readonly submodules?: readonly DustSubmodule[];
  /** `mod-dust` itself: the stand-in's by default. */
  readonly module?: ModuleDeclaration;
  /** `mod-dust`'s settings besides its folder. */
  readonly settings?: Record<string, unknown>;
  /** The database's first height: 0 by default. */
  readonly start?: number;
  readonly change?: ParameterChange;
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
  const dust = options.module ?? standInDust();
  const modules = [parametersProvider(options.change), dust, ...(options.submodules ?? []).map(submoduleModule)];
  const data = libraryData(db.setting, [], {}, start);
  const entries = [
    ...data.entries,
    ...modules.map((m) => ({
      id: m.id,
      start,
      version: m.id === "mod-dust" ? UMBRADB_VERSION : m.version,
      config: m.id === "mod-dust" ? { folder: options.folder, ...options.settings } : {},
    })),
  ];
  const source = new InMemoryBlockSource({
    head: BigInt(options.head),
    items: (block) => ({ timestampMs: GENESIS_MS + block.height * 3_600_000n, ledger: block.height < BigInt(options.fork) ? "v8" : "v9" }),
  });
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

/** Waits until `GET /mod-dust/manifest` answers the manifest of `height`; rejects after `ms`. */
export async function manifestReaches(origin: string, height: number, ms = 60_000): Promise<Record<string, any>> {
  const until = Date.now() + ms;
  for (;;) {
    const response = await fetch(`${origin}/mod-dust/manifest`);
    const text = await response.text();
    if (response.status === 200) {
      const json = JSON.parse(text) as Record<string, any>;
      if (json.height === height) return json;
    }
    if (Date.now() > until) throw new Error(`the manifest is not at height ${height} after ${ms} ms: ${response.status} ${text.slice(0, 200)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** An answer read whole: its status, bytes, JSON when it is JSON, and headers. */
export async function get(url: string, init: RequestInit = {}): Promise<{ status: number; bytes: Uint8Array; json: any; headers: Headers }> {
  const response = await fetch(url, init);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    json = undefined;
  }
  return { status: response.status, bytes, json, headers: response.headers };
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export { cursorReaches };
