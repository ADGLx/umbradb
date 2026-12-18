import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { DateMapWriter, type FileSnapshot } from "../../../../src/private-sync/tables/files/index.js";
import {
  type ReadSource,
  SubmoduleRegistry,
  SyncModuleCore,
  type SyncModuleOptions,
  type TablesWindow,
} from "../../../../src/private-sync/tables/module/index.js";
import { StandInEngine, type StandInOptions } from "../follow/stand-in-engine.js";
import { ChainModel, type ModelSubmodule, NO_READS, TEST_CHUNKS, TEST_PROFILE } from "./model.js";

/** A temporary folder, removed by `done`. */
export function tempFolder(): { readonly path: string; done(): void } {
  const path = mkdtempSync(join(tmpdir(), "umbradb-sync-module-"));
  return { path, done: () => rmSync(path, { recursive: true, force: true }) };
}

/** What a test's core is made with. */
export interface CoreSetup {
  readonly model: ChainModel;
  readonly submodules: readonly ModelSubmodule[];
  readonly folder: string;
  readonly engine?: TableEngine;
  readonly engineOptions?: Omit<StandInOptions, "profile">;
  readonly window?: TablesWindow;
  readonly startWithin?: number;
  readonly maxTables?: number;
  readonly chunks?: Readonly<Record<string, number>>;
  readonly reads?: ReadSource;
  readonly secondsPerBlock?: number;
}

/** A test core: `mod-shielded` over the model's chain and the stand-in engine, its lines kept in `logs`. */
export function makeCore(setup: CoreSetup): { readonly core: SyncModuleCore; readonly logs: string[]; readonly engine: TableEngine; readonly registry: SubmoduleRegistry } {
  const registry = new SubmoduleRegistry("mod-shielded");
  for (const s of setup.submodules) registry.register(s.registration);
  const logs: string[] = [];
  const engine = setup.engine ?? new StandInEngine({ profile: TEST_PROFILE, ...setup.engineOptions });
  const options: SyncModuleOptions = {
    module: "mod-shielded",
    prefix: "/shielded",
    genesis: setup.model.genesis,
    folder: setup.folder,
    engine,
    registry,
    reads: setup.reads ?? NO_READS,
    chain: setup.model.chain(setup.secondsPerBlock === undefined ? {} : { secondsPerBlock: setup.secondsPerBlock }),
    profile: TEST_PROFILE,
    chunks: setup.chunks ?? TEST_CHUNKS,
    log: (line) => logs.push(line),
    ...(setup.window === undefined ? {} : { window: setup.window }),
    ...(setup.startWithin === undefined ? {} : { startWithin: setup.startWithin }),
    ...(setup.maxTables === undefined ? {} : { maxTables: setup.maxTables }),
  };
  return { core: new SyncModuleCore(options), logs, engine, registry };
}

/** Tells the core each height from `from` to `to`, waiting for its work after each. */
export async function follow(core: SyncModuleCore, from: number, to: number, each?: (height: number) => void | Promise<void>): Promise<void> {
  for (let h = from; h <= to; h++) {
    core.tell(h);
    await core.idle();
    await each?.(h);
  }
}

/** A snapshot's bytes, whole. */
export async function bytesOf(file: FileSnapshot | undefined): Promise<Uint8Array> {
  if (file === undefined) throw new Error("no file");
  return file.read(0, file.size);
}

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The date map a writer gives when fed every block from 0 to `height` in order, the model's times and counters: what
 * the module's date map must hold.
 */
export async function expectedDateMap(model: ChainModel, height: number, secondsPerBlock = 3600): Promise<Uint8Array> {
  const writer = new DateMapWriter();
  const chain = model.chain({ secondsPerBlock });
  const parts: Uint8Array[] = [];
  for (let h = 0; h <= height; h++) {
    const time = (await chain.block(h, null as never)).time;
    const step = writer.block(time, [model.outputsBefore(h), model.nullifiersBefore(h)]);
    parts.push(step.bytes);
    step.commit();
  }
  return Buffer.concat(parts);
}

export { ChainModel };
