import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { DUST_GENERATIONS_ITEM } from "../../../src/backbone/core-dust-generations/core-dust-generations.js";
import { DUST_SPENDS_ITEM } from "../../../src/backbone/core-dust-spends/core-dust-spends.js";
import { LEDGER_STATE_ITEM } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { MOD_DUST_REGISTRY_ITEM } from "../../../src/features/mod-dust/mod-dust.js";
import { DUST_PATHS_NAME, MOD_DUST_PATHS, MOD_DUST_PATHS_ID, modDustPaths } from "../../../src/features/mod-dust-paths/mod-dust-paths.js";
import { GROUP_SIZE, groupRootOf, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { PathsBuilder, SubmoduleRegistry } from "../../../src/private-sync/tables/module/index.js";
import { fakeHash, hex, ZERO } from "../../private-sync/merkle/fake-hash.js";
import { SMALL, type TestChain } from "../../private-sync/tables/follow/chain.js";
import { expectFollowedEqualsWhole } from "../../private-sync/tables/follow/harness.js";
import { bytesOf, tempFolder } from "../../private-sync/tables/module/harness.js";
import { groupRecord } from "../../private-sync/tables/module/paths/group-table.js";
import { countedReads, StandInRows } from "../../private-sync/tables/module/paths/stand-in-rows.js";
import { dustPathsCore, follow } from "./core.js";

/**
 * The module `mod-dust-paths`: its declaration, its registration with `mod-dust`'s registry, its files' imports, and its
 * builder under `mod-dust`'s core over the stand-in engine (the test profile) and stand-in rows whose tree starts empty
 * at an era's first block: the group table followed block by block equals one built whole, each group's record read
 * from it hashes to its root, and `leaves` is the table's count, at every height.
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

const FOLDER = fileURLToPath(new URL("../../../src/features/mod-dust-paths/", import.meta.url));

/** The chain as 18's whole-table check reads it: the items of `paths` at a height. */
function testChain(rows: StandInRows): TestChain {
  const specs = new Map([["paths", { name: "paths", layout: "groups", recordBytes: 8192 }]]);
  const items = (_name: string, height: number): Uint8Array[] => Array.from({ length: rows.sizes[height]! }, (_, p) => rows.commitment(p));
  return { specs, items } as unknown as TestChain;
}

describe("mod-dust-paths: the declaration and its files", () => {
  it("is a module of no table, route or setting, requiring mod-dust's registry and the tables it reads", () => {
    expect(MOD_DUST_PATHS.id).toBe(MOD_DUST_PATHS_ID);
    expect(MOD_DUST_PATHS).toMatchObject({ provides: [], migrations: [], startsMidChain: true });
    expect(MOD_DUST_PATHS.requires).toEqual([MOD_DUST_REGISTRY_ITEM, LEDGER_STATE_ITEM, DUST_GENERATIONS_ITEM, DUST_SPENDS_ITEM]);
    expect(Object.keys(MOD_DUST_PATHS.points)).toEqual(["on-start-api"]);
    expect(MOD_DUST_PATHS.configSchema.parse({})).toEqual({});
    expect(MOD_DUST_PATHS.entry({ start: 0, config: {} }).id).toBe("mod-dust-paths");
  });

  it("import nothing of mod-shielded nor its submodules", () => {
    const files = readdirSync(FOLDER).filter((file) => file.endsWith(".ts"));
    expect(files.sort()).toEqual(["mod-dust-paths.ts", "rows.ts"]);
    for (const file of files) {
      const imported = [...readFileSync(join(FOLDER, file), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]!);
      expect(imported.filter((path) => path.includes("mod-shielded")), file).toEqual([]);
    }
  });

  it("registers both parts of paths with mod-dust's registry from on-start-api, one builder a process; refuses without it", async () => {
    const module = modDustPaths({ hash: () => fakeHash() });
    const registries = [new SubmoduleRegistry("mod-dust"), new SubmoduleRegistry("mod-dust")];
    for (const registry of registries) {
      const p = { items: new Map([[MOD_DUST_REGISTRY_ITEM, registry]]) };
      await module.points["on-start-api"]!(p as never, undefined as never);
    }
    const [a, b] = registries.map((r) => r.registrations[0]!);
    expect(a).toMatchObject({ id: "mod-dust-paths", names: { [DUST_PATHS_NAME]: ["file", "table"] } });
    expect(a!.builder).toBeInstanceOf(PathsBuilder);
    expect(b!.builder).not.toBe(a!.builder);
    expect(registries[0]!.holder("paths", "table")).toBe("mod-dust-paths");
    const shielded = { items: new Map([[MOD_DUST_REGISTRY_ITEM, new SubmoduleRegistry("mod-shielded")]]) };
    await expect(module.points["on-start-api"]!(shielded as never, undefined as never)).rejects.toThrow(/dustRegistryOf/);
  });
});

describe("mod-dust-paths under mod-dust's core, on the stand-in engine", () => {
  it("follows its group table from the era's first block equal to one built whole, each group's record hashing to its root, at every height", async () => {
    const rows = new StandInRows(fakeHash(), 21).earlierEra(4);
    // The era from height 4: 2 blocks to the start, then blocks inside a group, none, closing one, closing three at
    // once, and blocks of one leaf.
    rows.add(60, 80);
    rows.add(0, 30, 10, 0, 80, 800, 1, 1, 0, 300, 2, 5, 0, 7);
    const { core, logs } = dustPathsCore({ rows, hash: rows.hash, folder: folder(), reads: countedReads(), profile: SMALL, first: rows.first });
    core.head(rows.head, 5);
    await core.idle();
    const first = core.published().latest!.manifest;
    expect([first.height, first.eraFirstHeight]).toEqual([5, 4]);
    const chain = testChain(rows);
    await follow(core, 6, rows.head, async (h) => {
      const state = core.published();
      const entry = state.latest!.manifest.names.paths!;
      const size = rows.sizes[h]!;
      expect([entry.leaves, entry.root], `at ${h}`).toEqual([size, hex(rows.roots[h]!)]);
      expect(core.follower!.view("paths").count).toBe(size);
      await expectFollowedEqualsWhole(core.follower!, chain, SMALL);
      const file = await bytesOf(state.file("paths"));
      const full = Math.floor(size / GROUP_SIZE);
      expect(file.length).toBe(full * NODE_BYTES);
      for (let g = 0; g < Math.ceil(size / GROUP_SIZE); g++) {
        const filled = Math.min(GROUP_SIZE, size - g * GROUP_SIZE);
        const record = groupRecord(core, SMALL, g);
        expect(Buffer.from(record.subarray(filled * NODE_BYTES)).every((b) => b === 0), `group ${g}'s empty slots at ${h}`).toBe(true);
        const root = hex(groupRootOf(rows.hash, record, filled));
        expect(root, `group ${g}'s root at ${h}`).toBe(g < full ? hex(file.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES)) : entry.openRoot);
      }
      if (size % GROUP_SIZE === 0) expect(entry.openRoot).toBe(hex(ZERO));
    });
    expect(rows.lowestRead).toBe(rows.first);
    expect(logs.filter((line) => /dropped|not published/.test(line))).toEqual([]);
    expect(core.filesFolder).toMatch(/era-4$/);
    await core.close();
  }, 120_000);
});
