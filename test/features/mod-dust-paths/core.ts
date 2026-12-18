import { createHash } from "node:crypto";
import { join } from "node:path";

import type { TreeHash } from "../../../src/private-sync/merkle/index.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import type { Profile } from "../../../src/private-sync/tables/index.js";
import {
  type ChainFacts,
  PathsBuilder,
  type PathsBuilderOptions,
  type ReadSource,
  type SubmoduleRegistration,
  SubmoduleRegistry,
  SyncModuleCore,
  type TreeRows,
} from "../../../src/private-sync/tables/module/index.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { DustModel, DustSubmodule, TEST_DUST_PARAMETERS } from "../../private-sync/tables/module/dust-model.js";
import { blockSeconds } from "./dust-chain.js";

/**
 * `mod-dust`'s core (the module library's) with this submodule's builder, on the stand-in engine or the add-on: what the
 * tests run, a wallet reading through it. The chain's facts: a hash per height, a time 6 s a block, `globalTtl` 14
 * days, the Dust parameters, and the era's first block `first` (nothing is served below it), or the first blocks of
 * several eras. Its files are in a folder per era, `era-<first>`, as `mod-dust`'s. Beside it, a test submodule may give
 * `spends` (another name, from the module library's Dust model), to see that name served while `paths` is absent.
 */

export const GENESIS = createHash("sha256").update("dust paths genesis").digest("hex");

/** The chain's facts of the tests, with the era's first block `first`, or the first blocks of `eras` in order. */
export function chainFacts(first: number, eras: readonly number[] = [first]): ChainFacts {
  return Object.freeze({
    block: async (height: number) => ({ hash: createHash("sha256").update(`dust block ${height}`).digest("hex"), time: blockSeconds(height) }),
    globalTtl: async () => 1_209_600,
    filesFrom: async (height: number) => {
      const era = eras.filter((e) => e <= height).at(-1);
      return era === undefined ? { none: "the chain is before the Dust era" } : { first: era };
    },
    dust: async () => TEST_DUST_PARAMETERS,
  });
}

export interface DustPathsCoreSetup {
  readonly rows: TreeRows;
  readonly hash: TreeHash;
  readonly folder: string;
  readonly reads: ReadSource;
  readonly profile: Profile;
  /** The era's first block. */
  readonly first: number;
  /** The first blocks of the eras, in order, when there are several: `[first]` by default. */
  readonly eras?: readonly number[];
  readonly engine?: TableEngine;
  /** Without this submodule. */
  readonly withoutPaths?: boolean;
  /** With a test submodule giving the file of `spends`. */
  readonly withSpends?: boolean;
  readonly startWithin?: number;
  readonly windowHeights?: number;
  readonly chunks?: Readonly<Record<string, number>>;
  readonly builder?: Partial<PathsBuilderOptions>;
}

export interface DustPathsCore {
  readonly core: SyncModuleCore;
  readonly paths: PathsBuilder;
  readonly engine: TableEngine;
  readonly logs: string[];
}

export function dustPathsCore(setup: DustPathsCoreSetup): DustPathsCore {
  const registry = new SubmoduleRegistry("mod-dust");
  const paths = new PathsBuilder({ id: "mod-dust-paths", name: "paths", hash: () => setup.hash, rows: setup.rows, leaves: true, ...setup.builder });
  if (setup.withoutPaths !== true) registry.register({ id: "mod-dust-paths", names: { paths: ["file", "table"] }, builder: paths });
  if (setup.withSpends === true) {
    const spends = new DustSubmodule(new DustModel("dust paths' neighbour", { eras: [setup.first] }), { id: "test-dust-spends", names: { spends: ["file"] } });
    registry.register(spends.registration as SubmoduleRegistration);
  }
  const engine = setup.engine ?? new StandInEngine({ profile: setup.profile });
  const logs: string[] = [];
  const core = new SyncModuleCore({
    module: "mod-dust",
    prefix: "/dust",
    genesis: GENESIS,
    folder: setup.folder,
    folderOf: async (first: number) => join(setup.folder, `era-${first}`),
    engine,
    registry,
    reads: setup.reads,
    chain: chainFacts(setup.first, setup.eras),
    profile: setup.profile,
    chunks: setup.chunks ?? { paths: 8 },
    log: (line) => logs.push(line),
    ...(setup.startWithin === undefined ? {} : { startWithin: setup.startWithin }),
    ...(setup.windowHeights === undefined ? {} : { windowHeights: setup.windowHeights }),
  });
  return { core, paths, engine, logs };
}

/** Tells the core each height from `from` to `to`, waiting for its work after each. */
export async function follow(core: SyncModuleCore, from: number, to: number, each?: (height: number) => void | Promise<void>): Promise<void> {
  for (let h = from; h <= to; h++) {
    core.tell(h);
    await core.idle();
    await each?.(h);
  }
}
