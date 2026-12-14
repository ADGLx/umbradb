import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MOD_DUST_SPENDS } from "../../../src/features/mod-dust-spends/mod-dust-spends.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { decodeSpendChunks, spendIndexStarts } from "../../../src/private-sync/tables/index.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { DustModel, DustSubmodule, dustFolder } from "../../private-sync/tables/module/dust-model.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../../runner/process-backends.js";
import { core, entryOf, startProcess, testBuild } from "../../runner/process-build.js";
import type { ProcessHandle } from "../../../src/runner/process.js";
import { GENESIS_MS, hex, parametersProvider, standInDust, submoduleModule } from "../mod-dust/harness.js";
import { dustSpendsOfWorld, ledgerStateStandIn } from "./core-stand-ins.js";
import { dustWorld, SpendFile, WORLD_FIRST, WORLD_HEAD, walkChain, worldCheck } from "./fixture-world.js";
import { readToEnd, type WalletGet } from "./ranged-read.js";
import { filesAfter } from "./stored-spends.js";

/**
 * `MOD_DUST_SPENDS` in the process, on both backends, beside `mod-dust` (the stand-in engine) and a test submodule
 * for the first coins: the Dust fixture world's spends stored by `core-dust-spends` (its rows given to it, as its
 * negative controls give them) and its two Dust tree counts by a stand-in for `core-ledger-state` (with an earlier
 * era's counts below the era). The module registers from its own `on-start-api`; at every height its files read
 * through the routes are the rows' from the era's first block, `spends-chunks` gives each chunk's start, and a wallet
 * follows its chains through the served file.
 */

const world = dustWorld();
const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});

/** A process run: its handle, its block source (to raise the head), its log, and a request to its module API. */
interface Run {
  readonly handle: ProcessHandle;
  readonly source: InMemoryBlockSource;
  readonly lines: string[];
  get(path: string, init?: RequestInit): Promise<{ readonly status: number; readonly bytes: Uint8Array; readonly json: any; readonly headers: Headers }>;
}

function start(db: ProcessDatabase, path: string, sub: DustSubmodule, head: number): Run {
  const parts = [ledgerStateStandIn(world), dustSpendsOfWorld(world)];
  const user = [parametersProvider(), standInDust(), submoduleModule(sub), MOD_DUST_SPENDS as ModuleDeclaration];
  const settings = (id: string) => (id === "mod-dust" ? { folder: path, startWithin: 1000, windowHeights: 3, chunks: { "first-coins": 2000 } } : {});
  const source = new InMemoryBlockSource({
    head: BigInt(head),
    items: (block) => ({ timestampMs: GENESIS_MS + block.height * 3_600_000n, ledger: block.height < BigInt(WORLD_FIRST) ? "v8" : "v9" }),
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
    async get(route, init = {}) {
      const response = await handle.api.fetch(new Request(`http://umbradb.test${route}`, init));
      const bytes = new Uint8Array(await response.arrayBuffer());
      let json: unknown;
      try {
        json = JSON.parse(Buffer.from(bytes).toString("utf8"));
      } catch {
        json = undefined;
      }
      return { status: response.status, bytes, json, headers: response.headers };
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

describe.each(PROCESS_BACKENDS)("mod-dust-spends in the process on $name", (backend) => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  it("registers its file, serves both files from the era's first block at every height, and a wallet walks the served file", async () => {
    const f = dustFolder();
    folders.push(f);
    const model = new DustModel("spends in the process", { eras: [WORLD_FIRST] });
    const sub = new DustSubmodule(model, { id: "test-dust-first-coins", names: { "first-coins": ["file", "table"], "first-coins-changes": ["file"] } });
    const run = start(await backend.database(), f.path, sub, WORLD_FIRST);
    try {
      for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
        if (h > WORLD_FIRST) run.source.finalize(BigInt(h));
        const manifest = await manifestAt(run, h);
        expect(Object.keys(manifest).filter((k) => !["format", "genesis", "height", "blockHash", "blockTime", "oldestHeight", "globalTtl", "eraFirstHeight", "parameters", "profile"].includes(k))).toEqual([
          "spends",
          "first-coins",
          "first-coins-changes",
          "date-map",
        ]);
        const want = filesAfter(world, h);
        const spends = await run.get("/mod-dust/file/spends");
        const index = await run.get("/mod-dust/file/spends-chunks");
        expect(hex(spends.bytes), `spends at ${h}`).toBe(hex(want.spends));
        expect(hex(index.bytes), `spends-chunks at ${h}`).toBe(hex(want.index));
        // No manifest field holds the index's tag; its answer carries its etag, of its bytes and its own name.
        const etag = (name: string, bytes: Uint8Array): string => etagOf("mod-dust", manifest, name, bytes);
        expect(index.headers.get("etag"), `spends-chunks' ETag at ${h}`).toBe(`"${etag("spends-chunks", index.bytes)}"`);
        expect(manifest.spends).toEqual({ chunkEntries: 4096, entries: want.entries, etag: etag("spends", spends.bytes) });
        expect(spends.headers.get("etag")).toBe(`"${manifest.spends.etag}"`);
        // From each chunk's start in the index, the file read as a wallet reads it: ranges within the route's limit.
        const walletGet: WalletGet = (path, headers) => run.get(path, { headers });
        for (const [k, s] of spendIndexStarts(index.bytes).entries()) {
          const ranged = await readToEnd(walletGet, "/mod-dust/file/spends", s, manifest.spends.etag);
          expect(Buffer.from(ranged.bytes).equals(Buffer.from(want.spends.subarray(s))), `spends from chunk ${k} at ${h}`).toBe(true);
          expect(decodeSpendChunks(ranged.bytes, k)[0]!.first).toBe(k * 4096);
        }
      }
      // A wallet's walk over the file as served: each chain's coins, every false match dropped.
      const file = new SpendFile((await run.get("/mod-dust/file/spends")).bytes);
      const walked = world.chains.map((chain) => walkChain(world, file, chain, worldCheck(world)));
      expect(walked.map((w) => [w.steps.map((s) => s.entry), w.dropped])).toEqual([
        [[2, 6], [0, 9]],
        [[5, 8], []],
        [[], [4]],
      ]);
      expect(run.handle.status().ended ?? null).toBeNull();
    } finally {
      await run.handle.stop();
    }
  }, 180_000);
});

describe("the declaration of mod-dust-spends", () => {
  it("is a module with no table, migration, route, topic or setting, requiring the registry and the rows it reads", () => {
    const d = MOD_DUST_SPENDS as ModuleDeclaration;
    expect([d.id, d.startsMidChain, d.migrations, d.provides, Object.keys(d.points)]).toEqual(["mod-dust-spends", true, [], [], ["on-start-api"]]);
    expect(d.requires).toEqual(["mod-dust-registry", "dust-spends", "ledger-state"]);
    expect(d.configSchema.safeParse({}).success).toBe(true);
    expect(d.configSchema.safeParse({ folder: "x" }).success).toBe(true);
  });
});
