import { FirstCoinsBuilder } from "../../../src/features/mod-dust-first-coins/builder.js";
import { MOD_DUST_FIRST_COINS_ID } from "../../../src/features/mod-dust-first-coins/mod-dust-first-coins.js";
import type { FirstCoinRows } from "../../../src/features/mod-dust-first-coins/rows.js";
import { GENERATION_PATHS_NAME, MOD_DUST_GENERATION_PATHS_ID } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import type { TreeHash } from "../../../src/private-sync/merkle/index.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import type { Profile } from "../../../src/private-sync/tables/index.js";
import {
  InPlacePathsBuilder,
  type InPlacePathsBuilderOptions,
  type InPlaceTreeRows,
  type ReadSource,
  SubmoduleRegistry,
  SyncModuleCore,
} from "../../../src/private-sync/tables/module/index.js";
import type { TestChain } from "../../private-sync/tables/follow/chain.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { DustModel, DustSubmodule } from "../../private-sync/tables/module/dust-model.js";
import { NO_READS } from "../../private-sync/tables/module/model.js";
import type { GenerationChain } from "./generation-chain.js";

/**
 * `mod-dust`'s core (the sync module library) with this submodule's builder and the real first-coins submodule's
 * (`FirstCoinsBuilder`, whose `first-coins.entries` is this tree's size), both over a generation chain's rows (or the
 * rows given: the core's SQL over a database); a test submodule of `spends` when asked; the stand-in engine by default.
 * The chain's facts (genesis, block times, the era) are a Dust test model's whose era begins at the chain's.
 */

export interface GenerationCoreSetup {
  readonly chain: GenerationChain;
  readonly folder: string;
  readonly profile: Profile;
  /** The tree's hash: the chain's by default. */
  readonly hash?: TreeHash;
  readonly rows?: InPlaceTreeRows;
  readonly firstCoinRows?: FirstCoinRows;
  readonly reads?: ReadSource;
  readonly engine?: TableEngine;
  readonly withoutGenerationPaths?: boolean;
  readonly withoutFirstCoins?: boolean;
  /** With a test submodule giving the file of `spends`. */
  readonly withSpends?: boolean;
  readonly chunks?: Readonly<Record<string, number>>;
  readonly startWithin?: number;
  readonly windowHeights?: number;
  readonly builder?: Partial<InPlacePathsBuilderOptions>;
}

export interface GenerationCore {
  readonly core: SyncModuleCore;
  readonly builder: InPlacePathsBuilder;
  readonly engine: TableEngine;
  readonly model: DustModel;
  readonly logs: string[];
}

/** The tables' chunks of the tests: the group table's small, so a capacity step comes soon. */
export const GENERATION_CHUNKS: Readonly<Record<string, number>> = Object.freeze({ "first-coins": 2000, [GENERATION_PATHS_NAME]: 8 });

export function generationCore(setup: GenerationCoreSetup): GenerationCore {
  const { chain } = setup;
  const model = new DustModel(`${chain.coins.stream} spends`, { eras: [chain.first] });
  const registry = new SubmoduleRegistry("mod-dust");
  if (setup.withoutFirstCoins !== true) {
    registry.register({
      id: MOD_DUST_FIRST_COINS_ID,
      names: { "first-coins": ["file", "table"], "first-coins-changes": ["file"] },
      builder: new FirstCoinsBuilder({ rows: setup.firstCoinRows ?? chain.coins }),
    });
  }
  const hash = setup.hash ?? chain.hash;
  const builder = new InPlacePathsBuilder({ id: MOD_DUST_GENERATION_PATHS_ID, name: GENERATION_PATHS_NAME, hash: () => hash, rows: setup.rows ?? chain, ...setup.builder });
  if (setup.withoutGenerationPaths !== true) registry.register({ id: MOD_DUST_GENERATION_PATHS_ID, names: { [GENERATION_PATHS_NAME]: ["file", "table"] }, builder });
  if (setup.withSpends === true) registry.register(new DustSubmodule(model, { id: "test-dust-spends", names: { spends: ["file"] } }).registration);
  const engine = setup.engine ?? new StandInEngine({ profile: setup.profile });
  const logs: string[] = [];
  const core = new SyncModuleCore({
    module: "mod-dust",
    prefix: "/dust",
    genesis: model.genesis,
    folder: setup.folder,
    engine,
    registry,
    reads: setup.reads ?? NO_READS,
    chain: model.chain(),
    profile: setup.profile,
    chunks: setup.chunks ?? GENERATION_CHUNKS,
    log: (line) => logs.push(line),
    startWithin: setup.startWithin ?? 100_000,
    ...(setup.windowHeights === undefined ? {} : { windowHeights: setup.windowHeights }),
  });
  return { core, builder, engine, model, logs };
}

/** The chain as the follower's tests read one: both tables' names, the records and leaves as at a height. */
export function asTestChain(chain: GenerationChain): TestChain {
  return {
    specs: new Map([
      ["first-coins", { name: "first-coins", layout: "records", recordBytes: 64, initial: 0, appended: [0, 0] }],
      [GENERATION_PATHS_NAME, { name: GENERATION_PATHS_NAME, layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0] }],
    ]),
    items: (name: string, height: number) => (name === "first-coins" ? chain.coins.recordsAt(height) : chain.leavesAt(height)),
  } as unknown as TestChain;
}

/** Tells the core each height from `from` to `to`, waiting for its work after each. */
export async function follow(core: SyncModuleCore, from: number, to: number, each?: (height: number) => void | Promise<void>): Promise<void> {
  for (let h = from; h <= to; h++) {
    core.tell(h);
    await core.idle();
    await each?.(h);
  }
}
