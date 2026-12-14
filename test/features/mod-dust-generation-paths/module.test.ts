import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { DUST_GENERATIONS_ITEM } from "../../../src/backbone/core-dust-generations/core-dust-generations.js";
import { LEDGER_STATE_ITEM } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { MOD_DUST_REGISTRY_ITEM } from "../../../src/features/mod-dust/mod-dust.js";
import {
  GENERATION_PATHS_NAME,
  MOD_DUST_GENERATION_PATHS,
  MOD_DUST_GENERATION_PATHS_ID,
  modDustGenerationPaths,
} from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { GROUP_SIZE, groupRootOf, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { pathOf } from "../../../src/private-sync/tables/index.js";
import { InPlacePathsBuilder, SubmoduleRegistry, type SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { fakeHash, hex, valueAt, ZERO } from "../../private-sync/merkle/fake-hash.js";
import { SMALL } from "../../private-sync/tables/follow/chain.js";
import { expectFollowedEqualsWhole } from "../../private-sync/tables/follow/harness.js";
import { bytesOf, tempFolder } from "../../private-sync/tables/module/harness.js";
import { groupRecord } from "../../private-sync/tables/module/paths/group-table.js";
import { asTestChain, follow, generationCore } from "./core.js";
import { type GenerationChain, generationChain } from "./generation-chain.js";

/**
 * The module `mod-dust-generation-paths`: its declaration, its registration with `mod-dust`'s registry, its files'
 * imports, and its builder under `mod-dust`'s core beside the real first-coins submodule, over the stand-in engine (the
 * test profile) and a generation chain whose tree starts empty at an era's first block, with the Merkle library's
 * stand-in hash: at every height the group table followed block by block equals one built whole, each group's record
 * read from it hashes to its file entry or to `openRoot`, the file changes in place (its `etag` with no new entry) when a
 * full group's leaf is rewritten and not at all when only the open group's is, `changed` moves for the rewritten half,
 * and the table's count is `first-coins.entries`; then absence, a failure at a block, and restarts.
 */

const folders: { done(): void }[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

const NAME = GENERATION_PATHS_NAME;
const FOLDER = fileURLToPath(new URL("../../../src/features/mod-dust-generation-paths/", import.meta.url));

/** What the file, `root` and `openRoot` are at `height`, by the plain rules over the chain's leaves then. */
function expected(chain: GenerationChain, height: number): { file: string; root: string; openRoot: string } {
  const size = chain.size(height);
  const full = Math.floor(size / GROUP_SIZE);
  const file = Buffer.concat(Array.from({ length: full }, (_, g) => groupRootOf(chain.hash, chain.record(g, height), GROUP_SIZE)));
  const filled = size - full * GROUP_SIZE;
  const openRoot = filled === 0 ? ZERO : groupRootOf(chain.hash, chain.record(full, height), filled);
  return { file: hex(file), root: hex(chain.roots[height]!), openRoot: hex(openRoot) };
}

/** What a core serves now of the name: the file, the manifest's entry, and the other Dust names. */
async function served(core: SyncModuleCore) {
  const state = core.published();
  const manifest = state.latest!.manifest;
  const snapshot = state.file(NAME);
  const file = snapshot === undefined ? new Uint8Array(0) : await bytesOf(snapshot);
  return { manifest, entry: manifest.names[NAME], file: hex(file), names: Object.keys(manifest.names) };
}

describe("mod-dust-generation-paths: the declaration and its files", () => {
  it("is a module of no table, route or setting, requiring mod-dust's registry and the tables it reads", () => {
    expect(MOD_DUST_GENERATION_PATHS.id).toBe(MOD_DUST_GENERATION_PATHS_ID);
    expect(MOD_DUST_GENERATION_PATHS).toMatchObject({ provides: [], migrations: [], startsMidChain: true });
    expect(MOD_DUST_GENERATION_PATHS.requires).toEqual([MOD_DUST_REGISTRY_ITEM, LEDGER_STATE_ITEM, DUST_GENERATIONS_ITEM]);
    expect(Object.keys(MOD_DUST_GENERATION_PATHS.points)).toEqual(["on-start-api"]);
    expect(MOD_DUST_GENERATION_PATHS.configSchema.parse({})).toEqual({});
    expect(MOD_DUST_GENERATION_PATHS.entry({ start: 0, config: {} }).id).toBe("mod-dust-generation-paths");
  });

  it("import no feature module but mod-dust", () => {
    const files = readdirSync(FOLDER).filter((file) => file.endsWith(".ts"));
    expect(files.sort()).toEqual(["mod-dust-generation-paths.ts", "rows.ts"]);
    for (const file of files) {
      const imported = [...readFileSync(join(FOLDER, file), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]!);
      expect(imported.filter((path) => path.startsWith("../") && !path.startsWith("../../")), file).toEqual(file === "rows.ts" ? [] : ["../mod-dust/mod-dust.js"]);
    }
  });

  it("registers both parts of generation-paths with mod-dust's registry from on-start-api, one builder a process; refuses without it", async () => {
    const module = modDustGenerationPaths({ hash: () => fakeHash() });
    const registries = [new SubmoduleRegistry("mod-dust"), new SubmoduleRegistry("mod-dust")];
    for (const registry of registries) {
      const p = { items: new Map([[MOD_DUST_REGISTRY_ITEM, registry]]) };
      await module.points["on-start-api"]!(p as never, undefined as never);
    }
    const [a, b] = registries.map((r) => r.registrations[0]!);
    expect(a).toMatchObject({ id: "mod-dust-generation-paths", names: { [NAME]: ["file", "table"] } });
    expect(a!.builder).toBeInstanceOf(InPlacePathsBuilder);
    expect(b!.builder).not.toBe(a!.builder);
    expect(registries[0]!.holder(NAME, "table")).toBe("mod-dust-generation-paths");
    const shielded = { items: new Map([[MOD_DUST_REGISTRY_ITEM, new SubmoduleRegistry("mod-shielded")]]) };
    await expect(module.points["on-start-api"]!(shielded as never, undefined as never)).rejects.toThrow(/dustRegistryOf/);
  });
});

describe("mod-dust-generation-paths under mod-dust's core with the first coins, on the stand-in engine", () => {
  it("follows its group table equal to one built whole; each group hashes to its file entry or openRoot; the file changes in place; changed moves for the half rewritten", async () => {
    const chain = generationChain("generation paths module", fakeHash());
    const { core, logs } = generationCore({ chain, folder: folder(), profile: SMALL });
    core.head(chain.head, 4);
    await core.idle();
    const first = await served(core);
    expect([first.manifest.height, first.manifest.eraFirstHeight]).toEqual([4, 3]);
    let before = first;
    await follow(core, 5, chain.head, async (h) => {
      const now = await served(core);
      const want = expected(chain, h);
      const entry = now.entry!;
      expect(now.names, `names at ${h}`).toEqual(expect.arrayContaining(["first-coins", "first-coins-changes", NAME]));
      expect([now.file, entry.root, entry.openRoot], `file and roots at ${h}`).toEqual([want.file, want.root, want.openRoot]);
      expect(entry.etag).toBe(core.published().file(NAME)!.etag);
      const size = chain.size(h);
      expect(core.follower!.view(NAME).count).toBe(size);
      expect(now.manifest.names["first-coins"]!.entries).toBe(size);
      await expectFollowedEqualsWhole(core.follower!, asTestChain(chain), SMALL);
      const full = Math.floor(size / GROUP_SIZE);
      for (let g = 0; g < Math.ceil(size / GROUP_SIZE); g++) {
        const filled = Math.min(GROUP_SIZE, size - g * GROUP_SIZE);
        const record = groupRecord(core, SMALL, g, NAME);
        expect(Buffer.from(record.subarray(filled * NODE_BYTES)).every((b) => b === 0), `group ${g}'s empty slots at ${h}`).toBe(true);
        const root = hex(groupRootOf(chain.hash, record, filled));
        expect(root, `group ${g}'s root at ${h}`).toBe(g < full ? want.file.slice(g * 64, (g + 1) * 64) : entry.openRoot);
      }
      // Each Night spent at h: its half's block of the table carries `changed` = h.
      for (const u of chain.coins.nightSpends.filter((s) => s.height === h)) {
        const place = pathOf(now.manifest, NAME, u.index);
        expect(entry.changed![place.place.table]![place.leafBlock], `changed of ${u.index}'s half at ${h}`).toBe(h);
      }
      const rewroteFull = chain.coins.nightSpends.some((s) => s.height === h && s.index < Math.floor(chain.size(h - 1) / GROUP_SIZE) * GROUP_SIZE);
      const closed = Math.floor(size / GROUP_SIZE) > Math.floor(chain.size(h - 1) / GROUP_SIZE);
      if (rewroteFull && !closed) {
        expect(now.file.length, `a full group's leaf at ${h}: no new entry`).toBe(before.file.length);
        expect(entry.etag, `a full group's leaf at ${h}: a new etag`).not.toBe(before.entry!.etag);
      }
      if (!rewroteFull && !closed) expect(entry.etag, `nothing of a full group at ${h}: the same etag`).toBe(before.entry!.etag);
      before = now;
    });
    expect(chain.lowestRead).toBe(chain.first);
    expect(logs.filter((line) => /dropped|not published/.test(line))).toEqual([]);
    await core.close();
  }, 120_000);

  it("is absent without the first coins, which are served without it; a stored root it does not reach drops it, and the first coins stay", async () => {
    const chain = generationChain("generation paths absence", fakeHash());
    const without = generationCore({ chain, folder: folder(), profile: SMALL, withoutFirstCoins: true, withSpends: true });
    without.core.head(chain.head, 5);
    await without.core.idle();
    expect((await served(without.core)).names).toEqual(["spends"]);
    await without.core.close();
    const alone = generationCore({ chain, folder: folder(), profile: SMALL, withoutGenerationPaths: true });
    alone.core.head(chain.head, 5);
    await alone.core.idle();
    expect((await served(alone.core)).names).toEqual(["first-coins", "first-coins-changes"]);
    await alone.core.close();
    chain.forcedRoots.set(9, valueAt(9));
    const forced = generationCore({ chain, folder: folder(), profile: SMALL });
    forced.core.head(chain.head, 5);
    await forced.core.idle();
    await follow(forced.core, 6, 9);
    const at9 = await served(forced.core);
    expect(at9.manifest.height).toBe(9);
    expect(at9.names).toEqual(["first-coins", "first-coins-changes"]);
    expect(forced.logs.some((line) => /mod-dust-generation-paths.*after block 9 the tree has the root/.test(line))).toBe(true);
    chain.forcedRoots.clear();
    await forced.core.close();
  }, 120_000);

  it("after a restart, a stored leaf changed under a full group fails that group's load at its first rewrite: generation-paths is absent, the first coins stay", async () => {
    const chain = generationChain("generation paths group load", fakeHash());
    const at = folder();
    const first = generationCore({ chain, folder: at, profile: SMALL });
    first.core.head(chain.head, 3);
    await first.core.idle();
    await follow(first.core, 4, 8);
    await first.core.close();
    // Group 1 (full since 7) is restored from its root alone; its leaf 260 now differs in the stored rows.
    chain.forcedLeaves.set("260", valueAt(260));
    const run = generationCore({ chain, folder: at, profile: SMALL });
    run.core.head(chain.head, 8);
    await run.core.idle();
    expect((await served(run.core)).names).toEqual(expect.arrayContaining([NAME]));
    expect(run.builder.tree!.hasRecord(1)).toBe(false);
    await follow(run.core, 9, 9);
    const at9 = await served(run.core);
    expect(at9.manifest.height).toBe(9);
    expect(at9.names).toEqual(["first-coins", "first-coins-changes"]);
    expect(run.logs.some((line) => /group 1's stored leaves as at height 8 do not hash to its root/.test(line))).toBe(true);
    chain.forcedLeaves.clear();
    await run.core.close();
  }, 120_000);

  it("a late start and restarts at three heights give the file and roots of one run at every height after them", async () => {
    const chain = generationChain("generation paths restarts", fakeHash());
    const one = generationCore({ chain, folder: folder(), profile: SMALL });
    one.core.head(chain.head, 3);
    await one.core.idle();
    const reference = new Map<number, Awaited<ReturnType<typeof served>>>();
    reference.set(3, await served(one.core));
    await follow(one.core, 4, chain.head, async (h) => {
      reference.set(h, await served(one.core));
    });
    await one.core.close();
    const at = folder();
    let from = 3;
    for (const stop of [6, 9, 11, chain.head]) {
      const run = generationCore({ chain, folder: at, profile: SMALL });
      run.core.head(stop, from);
      await run.core.idle();
      await follow(run.core, from + 1, stop, async (h) => {
        const now = await served(run.core);
        const want = reference.get(h)!;
        expect([now.file, now.entry!.root, now.entry!.openRoot, now.entry!.etag], `at ${h} after a start at ${from}`).toEqual([want.file, want.entry!.root, want.entry!.openRoot, want.entry!.etag]);
      });
      await run.core.close();
      from = stop;
    }
    const late = generationCore({ chain, folder: folder(), profile: SMALL });
    late.core.head(chain.head, 10);
    await late.core.idle();
    const now = await served(late.core);
    const want = reference.get(10)!;
    expect([now.file, now.entry!.root, now.entry!.openRoot, now.entry!.etag]).toEqual([want.file, want.entry!.root, want.entry!.openRoot, want.entry!.etag]);
    await late.core.close();
  }, 120_000);
});
