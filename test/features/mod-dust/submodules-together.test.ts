import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { DUST_GENERATIONS_ITEM } from "../../../src/backbone/core-dust-generations/core-dust-generations.js";
import { modDustFirstCoins } from "../../../src/features/mod-dust-first-coins/mod-dust-first-coins.js";
import { modDustGenerationPaths } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { modDustPaths } from "../../../src/features/mod-dust-paths/mod-dust-paths.js";
import { MOD_DUST_SPENDS } from "../../../src/features/mod-dust-spends/mod-dust-spends.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import { GROUP_SIZE, GroupedTree, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { DAY_SECONDS, decodeDateMap } from "../../../src/private-sync/tables/files/index.js";
import { firstCoinChangesOf } from "../../../src/private-sync/tables/index.js";
import type { StoredOutput, StoredTree, TreeRows } from "../../../src/private-sync/tables/module/index.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import type { ProcessHandle } from "../../../src/runner/process.js";
import * as ledger from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { dustFolder } from "../../private-sync/tables/module/dust-model.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../../runner/process-backends.js";
import { core, entryOf, startProcess, testBuild } from "../../runner/process-build.js";
import { FirstCoinChain } from "../mod-dust-first-coins/chain.js";
import { GenerationChain } from "../mod-dust-generation-paths/generation-chain.js";
import { ledgerHash } from "../mod-dust-paths/dust-chain.js";
import { dustSpendsOfWorld, ledgerStateStandIn } from "../mod-dust-spends/core-stand-ins.js";
import { type DustWorld, dustWorld, fieldBytes, type NightSpent, SpendFile, WORLD_FIRST, WORLD_HEAD, walkChain, worldCheck } from "../mod-dust-spends/fixture-world.js";
import { blockTime, filesAfter } from "../mod-dust-spends/stored-spends.js";
import { GENESIS_MS, hex, parametersProvider, standInDust } from "./harness.js";

/**
 * `mod-dust` in the process, on both backends, with its four real submodules side by side: `MOD_DUST_SPENDS` over the
 * spend file's fixture world (its spends stored by `core-dust-spends`, its two Dust tree counts by a stand-in for
 * `core-ledger-state`), `mod-dust-first-coins` over a first-coin chain whose era and generation tree sizes are the
 * world's, with Nights spent at two heights, `mod-dust-paths` over the world's Dust commitments, and
 * `mod-dust-generation-paths` over that chain's generation leaves (the ledger's hash of each record, rewritten when its
 * Night is spent); the two path submodules read their rows from memory, with roots computed by the ledger's hash. Blocks
 * are 8 hours apart, so the era spans four days of the date map. At every height of the era the manifest names `spends`,
 * `paths`, `first-coins`, `first-coins-changes`, `generation-paths` and `date-map` together; the spend file, its index,
 * the first-coins map and its change log are the references' bytes; `paths` carries the world's commitment count and
 * root, `generation-paths` the chain's generation root, its tree's size the first coins' entries; the three tables
 * answer their masks; and the date map's pointers carry both columns, the spends and the first coins before each day's
 * first block.
 *
 * The second test walks the wallet's chains of a world in which chain A's Night is spent between its two Dust spends,
 * as a wallet does: from the spend file served, with each chain's generation record given the spent time the served
 * first-coins change log holds for its index. The spend before the Night's is derived the same with that time or
 * without it; the spend after it only with it, so the walk ends at A's last coin, and a walk with the record as created
 * stops one coin short.
 */

/** Block spacing: three blocks a day. */
const BLOCK_MS = 8n * 3_600_000n;

/** Block `height`'s time, whole seconds since 1970. */
const seconds = (height: number): number => Number((GENESIS_MS + BigInt(height) * BLOCK_MS) / 1000n);

/** Nights spent (first-coin indexes) by height. */
const NIGHTS_SPENT = new Map<number, number[]>([
  [8, [1]],
  [12, [0, 4]],
]);

const world = dustWorld();

/**
 * The first coins of the world's era: as many per block as its generation tree grows, and the Nights spent above, with
 * their generation tree (its leaves and roots by the ledger's hash).
 */
function generationsOfWorld(): GenerationChain {
  const chain = new GenerationChain("dust submodules together", WORLD_FIRST, ledgerHash);
  for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
    const before = h === WORLD_FIRST ? 0 : world.countsAt(h - 1)!.generationFirstFree;
    chain.add({ coins: world.countsAt(h)!.generationFirstFree - before, spends: NIGHTS_SPENT.get(h) ?? [] });
  }
  return chain;
}

/** The world's Dust commitment tree as `mod-dust-paths` reads it: its commitments by position, its roots by the ledger's hash. */
function commitmentsOfWorld(): TreeRows & { readonly roots: ReadonlyMap<number, Uint8Array> } {
  const tree = new GroupedTree(ledgerHash);
  const roots = new Map<number, Uint8Array>();
  const firstOf = (h: number): number => (h === WORLD_FIRST ? 0 : world.countsAt(h - 1)!.commitmentFirstFree);
  for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
    for (let p = firstOf(h); p < world.countsAt(h)!.commitmentFirstFree; p++) tree.append(world.commitmentAt(p)!);
    tree.commit();
    roots.set(h, tree.root());
  }
  return {
    roots,
    async tree(_read, height): Promise<StoredTree> {
      const counts = world.countsAt(height);
      if (counts === undefined) throw new Error(`no ledger state is stored for height ${height}`);
      return { size: counts.commitmentFirstFree, root: roots.get(height) ?? new Uint8Array(NODE_BYTES).fill(height) };
    },
    async outputs(_read, from, to): Promise<StoredOutput[]> {
      const out: StoredOutput[] = [];
      for (let h = Math.max(from, WORLD_FIRST); h <= Math.min(to, WORLD_HEAD); h++) {
        for (let p = firstOf(h); p < world.countsAt(h)!.commitmentFirstFree; p++) out.push({ height: h, position: p, commitment: world.commitmentAt(p)! });
      }
      return out;
    },
  };
}

/** A provider of `dust-generations`, which the first-coins submodule requires; its rows come from the chain. */
function generationsProvider(): ModuleDeclaration {
  return defineModule({
    id: "test-dust-generations",
    version: "1.0.0",
    requires: ["blocks"],
    provides: [{ name: DUST_GENERATIONS_ITEM, lifetimes: ["process"] }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-db"(p) {
        p.publish(DUST_GENERATIONS_ITEM, Object.freeze({}));
      },
    },
  }) as ModuleDeclaration;
}

/** A process run: its handle, its block source (to raise the head), its log, and a request to its module API. */
interface Run {
  readonly handle: ProcessHandle;
  readonly source: InMemoryBlockSource;
  readonly lines: string[];
  get(path: string): Promise<{ readonly status: number; readonly bytes: Uint8Array; readonly json: any }>;
}

/** What a run's submodules read: the spend file's world, the first coins, and the two path submodules' rows when they run. */
interface Served {
  readonly world: DustWorld;
  readonly firstCoins: FirstCoinChain;
  readonly paths?: { readonly generations: GenerationChain; readonly commitments: TreeRows };
}

function start(db: ProcessDatabase, path: string, served: Served): Run {
  const parts = [ledgerStateStandIn(served.world), dustSpendsOfWorld(served.world)];
  const paths =
    served.paths === undefined
      ? []
      : [
          modDustPaths({ hash: () => ledgerHash, rows: served.paths.commitments }) as ModuleDeclaration,
          modDustGenerationPaths({ hash: () => ledgerHash, rows: served.paths.generations }) as ModuleDeclaration,
        ];
  const user = [
    parametersProvider(),
    generationsProvider(),
    standInDust(),
    MOD_DUST_SPENDS as ModuleDeclaration,
    modDustFirstCoins({ rows: served.firstCoins }) as ModuleDeclaration,
    ...paths,
  ];
  const settings = (id: string) =>
    id === "mod-dust" ? { folder: path, startWithin: 1000, windowHeights: 3, chunks: { "first-coins": 2000, paths: 8, "generation-paths": 8 } } : {};
  const source = new InMemoryBlockSource({
    head: BigInt(WORLD_FIRST),
    items: (block) => ({ timestampMs: GENESIS_MS + block.height * BLOCK_MS, ledger: block.height < BigInt(WORLD_FIRST) ? "v8" : "v9" }),
  });
  const lines: string[] = [];
  const handle = startProcess({
    declarations: testBuild(user, { core: parts }).declarations,
    config: { data: { entries: [core(db.setting, 0), ...[...parts, ...user].map((m) => entryOf(m, 0, settings(m.id)))] } },
    source,
    log: (line) => lines.push(line),
  });
  return {
    handle,
    source,
    lines,
    async get(route) {
      const response = await handle.api.fetch(new Request(`http://umbradb.test${route}`));
      const bytes = new Uint8Array(await response.arrayBuffer());
      let json: unknown;
      try {
        json = JSON.parse(Buffer.from(bytes).toString("utf8"));
      } catch {
        json = undefined;
      }
      return { status: response.status, bytes, json };
    },
  };
}

/** Waits until the latest manifest is of `height`; rejects after a minute with the run's last lines. */
async function manifestAt(run: Run, height: number): Promise<Record<string, any>> {
  const until = Date.now() + 60_000;
  for (;;) {
    const got = await run.get("/mod-dust/manifest");
    if (got.status === 200 && got.json?.height === height) return got.json as Record<string, any>;
    const ended = run.handle.status().ended;
    if (Date.now() > until || (ended !== null && ended !== undefined)) {
      throw new Error(`no manifest of ${height}: ${got.status} ${Buffer.from(got.bytes).toString("utf8").slice(0, 300)}; log ${run.lines.slice(-20).join(" | ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The date map's pointers at `height`: for each day, the spends and the first coins before its first block. */
function expectedPointers(chain: FirstCoinChain, height: number): [number, number][] {
  const t0 = seconds(WORLD_FIRST);
  const pointers: [number, number][] = [];
  for (let h = WORLD_FIRST; h <= height; h++) {
    while (seconds(h) >= t0 + DAY_SECONDS * pointers.length) pointers.push([filesAfter(world, h - 1).entries, chain.count(h - 1)]);
  }
  return pointers;
}

const NAMES = ["spends", "paths", "first-coins", "first-coins-changes", "generation-paths", "date-map"];

/** Chain A's Night, spent at block 9: between A's Dust spends at blocks 7 and 10, in time as in height. */
const A_NIGHT: NightSpent = { height: 9, time: blockTime(9) };

/** Each chain's first coin's generation index: the era's first coins, at block 5, are A, another owner's, B and C. */
const INDEX_OF = new Map<string, number>([
  ["A", 0],
  ["B", 2],
  ["C", 3],
]);

/** First coins in the spend file world's block times (an hour a block), so a Night's spent time falls among its spends. */
class WorldTimedFirstCoins extends FirstCoinChain {
  override readonly timeOf = (height: number): bigint => BigInt(blockTime(height));
}

/** The first coins of `spent`'s era, as many a block as its generation tree grows, chain A's Night spent at its block. */
function firstCoinsOf(spent: DustWorld): FirstCoinChain {
  const chain = new WorldTimedFirstCoins("dust walk", WORLD_FIRST);
  for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
    const before = h === WORLD_FIRST ? 0 : spent.countsAt(h - 1)!.generationFirstFree;
    chain.add({ coins: spent.countsAt(h)!.generationFirstFree - before, spends: h === A_NIGHT.height ? [INDEX_OF.get("A")!] : [] });
  }
  return chain;
}

/** A coin's commitment as the spend file's world stores it, in hex. */
const commitmentOf = (coin: ledger.QualifiedDustOutput): string => hex(fieldBytes(ledger.dustCommitment(coin)));

describe.each(PROCESS_BACKENDS)("mod-dust with its spend file and first coins on $name", (backend) => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  it("publishes spends, spends-chunks, paths, first-coins, first-coins-changes and generation-paths together, and a date map of both columns", async () => {
    const folder = dustFolder();
    const generations = generationsOfWorld();
    const chain = generations.coins;
    const commitments = commitmentsOfWorld();
    const run = start(await backend.database(), folder.path, { world, firstCoins: chain, paths: { generations, commitments } });
    try {
      for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
        if (h > WORLD_FIRST) run.source.finalize(BigInt(h));
        const manifest = await manifestAt(run, h);
        expect(Object.keys(manifest).filter((k) => NAMES.includes(k)), `names at ${h}`).toEqual(NAMES);
        expect(manifest.eraFirstHeight).toBe(WORLD_FIRST);

        const want = filesAfter(world, h);
        // Each file's etag: of its bytes, the manifest's genesis and era, mod-dust and its name.
        const etag = (name: string, bytes: Uint8Array): string => etagOf("mod-dust", manifest, name, bytes);
        const spends = await run.get("/mod-dust/file/spends");
        const index = await run.get("/mod-dust/file/spends-chunks");
        expect(hex(spends.bytes), `spends at ${h}`).toBe(hex(want.spends));
        expect(hex(index.bytes), `spends-chunks at ${h}`).toBe(hex(want.index));
        expect(manifest.spends).toEqual({ chunkEntries: 4096, entries: want.entries, etag: etag("spends", spends.bytes) });

        for (const [name, bytes] of [
          ["first-coins", chain.mapAt(h)],
          ["first-coins-changes", chain.changesAt(h)],
        ] as const) {
          const file = await run.get(`/mod-dust/file/${name}`);
          expect(file.status, name).toBe(200);
          expect(hex(file.bytes), `${name} at ${h}`).toBe(hex(bytes));
          expect(manifest[name].etag, `${name} at ${h}`).toBe(etag(name, file.bytes));
        }
        expect([manifest["first-coins"].entries, manifest["first-coins-changes"].entries]).toEqual([chain.count(h), chain.changesAt(h).length / 8]);
        expect(manifest["first-coins"].entries, `the first coins at ${h} are the world's generation tree`).toBe(world.countsAt(h)!.generationFirstFree);
        expect(manifest["first-coins"].entries, `the generation tree's size at ${h}`).toBe(generations.size(h));
        for (const name of ["first-coins", "paths", "generation-paths"]) {
          const masks = await run.get(`/mod-dust/${h}/masks/${name}/0/0?genesis=${manifest.genesis}`);
          expect(masks.status, `the masks of ${name} at ${h}`).toBe(200);
        }

        // The two trees: the world's commitments, and the generation leaves of the first coins (rewritten at 8 and 12).
        const counts = world.countsAt(h)!;
        expect([manifest.paths.leaves, manifest.paths.root], `paths at ${h}`).toEqual([counts.commitmentFirstFree, hex(commitments.roots.get(h)!)]);
        expect(manifest["generation-paths"].root, `generation-paths at ${h}`).toBe(hex(generations.roots[h]!));
        for (const [name, entries] of [
          ["paths", Math.floor(counts.commitmentFirstFree / GROUP_SIZE)],
          ["generation-paths", Math.floor(chain.count(h) / GROUP_SIZE)],
        ] as const) {
          const file = await run.get(`/mod-dust/file/${name}`);
          expect([file.status, file.bytes.length], `file/${name} at ${h}`).toEqual([200, entries * NODE_BYTES]);
          expect(manifest[name].etag).toBe(etag(name, file.bytes));
        }

        const dateMap = await run.get("/mod-dust/file/date-map");
        expect(dateMap.status).toBe(200);
        const decoded = decodeDateMap(dateMap.bytes);
        const pointers = expectedPointers(chain, h);
        expect(decoded.t0).toBe(seconds(WORLD_FIRST));
        expect(decoded.pointers, `the date map at ${h}`).toEqual(pointers);
        expect(manifest["date-map"]).toMatchObject({ entries: pointers.length, etag: etag("date-map", dateMap.bytes) });
      }
      // At the head: four days, both columns moving from one day to the next.
      expect(expectedPointers(chain, WORLD_HEAD)).toEqual([
        [0, 0],
        [4, 4],
        [8, 5],
        [11, 6],
      ]);
      expect(chain.changesAt(WORLD_HEAD).length / 8).toBe(3);
      expect(run.handle.status().ended ?? null).toBeNull();
    } finally {
      await run.handle.stop();
      folder.done();
    }
  }, 180_000);

  it("walks a chain whose Night is spent between two of its Dust spends with the spent time the served change log gives", async () => {
    const folder = dustFolder();
    const spent = dustWorld({ nightsSpent: new Map([["A", A_NIGHT]]) });
    const [A, B] = spent.chains;
    // The world as the ledger makes it: A's spend before its Night's makes the same coin as with the Night unspent,
    // the one after it another (its value decays from the Night's spent time on).
    expect(commitmentOf(A!.spends[0]!.coin)).toBe(commitmentOf(world.chains[0]!.spends[0]!.coin));
    expect(commitmentOf(A!.spends[1]!.coin)).not.toBe(commitmentOf(world.chains[0]!.spends[1]!.coin));
    expect(B!.spends.map((s) => commitmentOf(s.coin))).toEqual(world.chains[1]!.spends.map((s) => commitmentOf(s.coin)));
    const check = worldCheck(spent);
    const run = start(await backend.database(), folder.path, { world: spent, firstCoins: firstCoinsOf(spent) });
    try {
      let file: SpendFile | undefined;
      let record: ledger.DustGenerationInfo | undefined;
      for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
        if (h > WORLD_FIRST) run.source.finalize(BigInt(h));
        await manifestAt(run, h);
        const spends = await run.get("/mod-dust/file/spends");
        const changes = await run.get("/mod-dust/file/first-coins-changes");
        expect([spends.status, changes.status], `the files at ${h}`).toEqual([200, 200]);
        file = new SpendFile(spends.bytes);
        for (const chain of spent.chains) {
          // The record's dtime: the last entry of the chain's index in the change log; none while its Night is unspent.
          const time = firstCoinChangesOf(changes.bytes, [INDEX_OF.get(chain.name)!]).at(-1)?.spentTime;
          const night = chain.nightSpent;
          expect(time, `${chain.name}'s spent time at ${h}`).toBe(night !== undefined && h >= night.height ? BigInt(night.time) : undefined);
          const generation = time === undefined ? chain.generation : { ...chain.generation, dtime: new Date(Number(time) * 1000) };
          if (chain === A) record = generation;
          const walked = walkChain(spent, file, { coin: chain.coin, generation }, check);
          const made = chain.spends.filter((s) => s.height <= h);
          expect(walked.steps.map((s) => commitmentOf(s.coin)), `chain ${chain.name} walked at ${h}`).toEqual(made.map((s) => commitmentOf(s.coin)));
        }
      }
      // At the head, with the record as created (no dtime), the coin of A's spend after its Night's is derived wrong:
      // the check refuses it, and the walk ends at A1, a coin already spent.
      const right = walkChain(spent, file!, { coin: A!.coin, generation: record! }, check);
      const stale = walkChain(spent, file!, A!, check);
      expect(A!.generation.dtime).toBeUndefined();
      expect(right.steps.map((s) => commitmentOf(s.coin))).toEqual(A!.spends.map((s) => commitmentOf(s.coin)));
      expect(stale.steps.map((s) => s.entry)).toEqual([right.steps[0]!.entry]);
      expect(stale.dropped).toContain(right.steps[1]!.entry);
      expect(run.handle.status().ended ?? null).toBeNull();
    } finally {
      await run.handle.stop();
      folder.done();
    }
  }, 180_000);
});
