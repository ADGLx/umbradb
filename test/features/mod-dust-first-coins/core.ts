import { readFileSync } from "node:fs";
import { join } from "node:path";

import { FirstCoinsBuilder, type FirstCoinsBuilderOptions } from "../../../src/features/mod-dust-first-coins/builder.js";
import { MOD_DUST_FIRST_COINS_ID } from "../../../src/features/mod-dust-first-coins/mod-dust-first-coins.js";
import { DateMapWriter } from "../../../src/private-sync/tables/files/index.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import type { Profile } from "../../../src/private-sync/tables/index.js";
import { type ReadSource, SubmoduleRegistry, SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import type { TestChain } from "../../private-sync/tables/follow/chain.js";
import { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { DustModel, DustSubmodule } from "../../private-sync/tables/module/dust-model.js";
import { NO_READS, TEST_PROFILE } from "../../private-sync/tables/module/model.js";
import type { FirstCoinChain } from "./chain.js";

/**
 * `mod-dust`'s core (the sync module library) with this submodule's builder over a first-coin chain's rows, and, when
 * asked, a test submodule of `spends` (the date map's first column) over a Dust test model whose era begins at the same
 * block; the stand-in engine at the small profile by default. Block h's time is the model's: an hour a block from
 * 2026-01-01.
 */

export interface FirstCoinsCoreSetup {
  readonly chain: FirstCoinChain;
  readonly folder: string;
  /** With a test submodule of `spends`. */
  readonly spends?: boolean;
  /** Without this submodule. */
  readonly withoutFirstCoins?: boolean;
  readonly engine?: TableEngine;
  readonly profile?: Profile;
  readonly chunk?: number;
  readonly startWithin?: number;
  readonly windowHeights?: number;
  readonly reads?: ReadSource;
  readonly builder?: FirstCoinsBuilderOptions;
}

export interface FirstCoinsCore {
  readonly core: SyncModuleCore;
  readonly model: DustModel;
  readonly engine: TableEngine;
  readonly spends: DustSubmodule | undefined;
  readonly logs: string[];
}

/** The model of the chain's spends and blocks, whose genesis the core serves. */
const modelOf = (chain: FirstCoinChain): DustModel => new DustModel(`${chain.stream} spends`, { eras: [chain.era] });

/** The genesis the core of `chain` serves: its manifests' `genesis`, which each file's `etag` hashes. */
export const firstCoinsGenesis = (chain: FirstCoinChain): string => modelOf(chain).genesis;

export function firstCoinsCore(setup: FirstCoinsCoreSetup): FirstCoinsCore {
  const { chain } = setup;
  const model = modelOf(chain);
  const registry = new SubmoduleRegistry("mod-dust");
  if (setup.withoutFirstCoins !== true) {
    registry.register({
      id: MOD_DUST_FIRST_COINS_ID,
      names: { "first-coins": ["file", "table"], "first-coins-changes": ["file"] },
      builder: new FirstCoinsBuilder({ rows: chain, ...setup.builder }),
    });
  }
  const spends = setup.spends === true ? new DustSubmodule(model, { id: "test-dust-spends", names: { spends: ["file"] } }) : undefined;
  if (spends !== undefined) registry.register(spends.registration);
  const profile = setup.profile ?? TEST_PROFILE;
  const engine = setup.engine ?? new StandInEngine({ profile });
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
    profile,
    chunks: { "first-coins": setup.chunk ?? 2000 },
    log: (line) => logs.push(line),
    startWithin: setup.startWithin ?? 100_000,
    ...(setup.windowHeights === undefined ? {} : { windowHeights: setup.windowHeights }),
  });
  return { core, model, engine, spends, logs };
}

/** The bytes of `name`'s file on disk now, in the submodule's folder (the date map's in the module's). */
export function fileOnDisk(core: SyncModuleCore, name: string): Uint8Array {
  const path = name === "date-map" ? join(core.filesFolder, name, name) : join(core.filesFolder, MOD_DUST_FIRST_COINS_ID, name);
  return Uint8Array.from(readFileSync(path));
}

/** The first-coin chain as the follower's tests read a chain: the name's spec and its records at a height. */
export function asTestChain(chain: FirstCoinChain): TestChain {
  return {
    specs: new Map([["first-coins", { name: "first-coins", layout: "records", recordBytes: 64, initial: 0, appended: [0, 0] }]]),
    items: (_name: string, height: number) => chain.recordsAt(height),
  } as unknown as TestChain;
}

/**
 * The date map a writer gives when fed every block from the era's first block to `height`, the model's times and as
 * counters the spends and the first coins before each block: what the module's date map must hold.
 */
export async function expectedDateMap(model: DustModel, chain: FirstCoinChain, height: number): Promise<Uint8Array> {
  const writer = new DateMapWriter();
  const facts = model.chain();
  const parts: Uint8Array[] = [];
  for (let h = chain.era; h <= height; h++) {
    const time = (await facts.block(h, null as never)).time;
    const spends = model.state(chain.era, h - 1).spends.length;
    const step = writer.block(time, [spends, h === chain.era ? 0 : chain.count(h - 1)]);
    parts.push(step.bytes);
    step.commit();
  }
  return Buffer.concat(parts);
}
