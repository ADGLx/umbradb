import { createHash } from "node:crypto";

import type { TreeHash } from "../../../src/private-sync/merkle/index.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import type { Profile } from "../../../src/private-sync/tables/index.js";
import {
  type ChainFacts,
  PathsBuilder,
  type PathsBuilderOptions,
  type ReadSource,
  SubmoduleRegistry,
  SyncModuleCore,
  type TreeRows,
} from "../../../src/private-sync/tables/module/index.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { CommitmentsStandIn } from "./commitments-stand-in.js";

/**
 * `mod-shielded`'s core (22's library) with this submodule's builder and the stand-in of `commitments` over the same rows,
 * on the stand-in engine: what the acceptance tests run, a wallet reading through it.
 */

export const GENESIS = createHash("sha256").update("paths genesis").digest("hex");

/** Block h's time: 6 seconds a block from 2026-01-01. */
export const blockSeconds = (height: number): number => Date.UTC(2026, 0, 1) / 1000 + 6 * height;

/** The chain's facts of the tests: a hash per height, a time 6 s a block, `globalTtl` 14 days. */
export const CHAIN: ChainFacts = Object.freeze({
  block: async (height: number) => ({ hash: createHash("sha256").update(`block ${height}`).digest("hex"), time: blockSeconds(height) }),
  globalTtl: async () => 1_209_600,
});

export interface PathsCoreSetup {
  readonly rows: TreeRows;
  readonly hash: TreeHash;
  readonly folder: string;
  readonly reads: ReadSource;
  readonly profile: Profile;
  readonly engine?: TableEngine;
  /** Without the stand-in of `commitments`. */
  readonly withoutCommitments?: boolean;
  /** Without this submodule. */
  readonly withoutPaths?: boolean;
  readonly startWithin?: number;
  readonly windowHeights?: number;
  readonly chunks?: Readonly<Record<string, number>>;
  readonly builder?: Partial<PathsBuilderOptions>;
}

export interface PathsCore {
  readonly core: SyncModuleCore;
  readonly paths: PathsBuilder;
  readonly commitments: CommitmentsStandIn;
  readonly engine: TableEngine;
  readonly logs: string[];
}

export function pathsCore(setup: PathsCoreSetup): PathsCore {
  const registry = new SubmoduleRegistry("mod-shielded");
  const commitments = new CommitmentsStandIn(setup.rows);
  const paths = new PathsBuilder({ id: "mod-shielded-paths", name: "paths", hash: () => setup.hash, rows: setup.rows, ...setup.builder });
  if (setup.withoutCommitments !== true) registry.register(commitments.registration);
  if (setup.withoutPaths !== true) registry.register({ id: "mod-shielded-paths", names: { paths: ["file", "table"] }, builder: paths });
  const engine = setup.engine ?? new StandInEngine({ profile: setup.profile });
  const logs: string[] = [];
  const core = new SyncModuleCore({
    module: "mod-shielded",
    prefix: "/shielded",
    genesis: GENESIS,
    folder: setup.folder,
    engine,
    registry,
    reads: setup.reads,
    chain: CHAIN,
    profile: setup.profile,
    chunks: setup.chunks ?? { commitments: 2000, paths: 8 },
    log: (line) => logs.push(line),
    ...(setup.startWithin === undefined ? {} : { startWithin: setup.startWithin }),
    ...(setup.windowHeights === undefined ? {} : { windowHeights: setup.windowHeights }),
  });
  return { core, paths, commitments, engine, logs };
}

/** Tells the core each height from `from` to `to`, waiting for its work after each. */
export async function follow(core: SyncModuleCore, from: number, to: number, each?: (height: number) => void | Promise<void>): Promise<void> {
  for (let h = from; h <= to; h++) {
    core.tell(h);
    await core.idle();
    await each?.(h);
  }
}
