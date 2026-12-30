import { afterEach, describe, expect, it } from "vitest";

import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { loadLedgerTreeHash } from "../../../src/ledger/tree-hash.js";
import { MOD_SHIELDED_PATHS, MOD_SHIELDED_PATHS_ID, modShieldedPaths } from "../../../src/features/mod-shielded-paths/mod-shielded-paths.js";
import { MOD_SHIELDED_REGISTRY_ITEM } from "../../../src/features/mod-shielded/mod-shielded.js";
import { GROUP_SIZE, groupRootOf, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { PathsBuilder, SubmoduleRegistry } from "../../../src/private-sync/tables/module/index.js";
import { fakeHash, hex, ZERO } from "../../private-sync/merkle/fake-hash.js";
import type { TestChain } from "../../private-sync/tables/follow/chain.js";
import { SMALL } from "../../private-sync/tables/follow/chain.js";
import { expectFollowedEqualsWhole } from "../../private-sync/tables/follow/harness.js";
import { bytesOf, tempFolder } from "../../private-sync/tables/module/harness.js";
import { recordOf } from "./commitments-stand-in.js";
import { groupRecord } from "../../private-sync/tables/module/paths/group-table.js";
import { countedReads, StandInRows } from "../../private-sync/tables/module/paths/stand-in-rows.js";
import { follow, pathsCore } from "./core.js";

/**
 * The module `mod-shielded-paths`: its declaration and registration, and its builder under `mod-shielded`'s core over the
 * stand-in engine (the test profile), with the stand-in of `commitments` over the same rows: the group table followed
 * block by block equals one built whole at every height, and each group's record read from it hashes to its root.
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

/** The chain as 18's whole-table check reads it: the items of `commitments` and `paths` at a height. */
function testChain(rows: StandInRows): TestChain {
  const specs = new Map([
    ["commitments", { name: "commitments", layout: "records", recordBytes: 98 }],
    ["paths", { name: "paths", layout: "groups", recordBytes: 8192 }],
  ]);
  const items = (name: string, height: number): Uint8Array[] =>
    Array.from({ length: rows.sizes[height]! }, (_, p) => (name === "paths" ? rows.commitment(p) : recordOf(rows.commitment(p))));
  return { specs, items } as unknown as TestChain;
}

describe("mod-shielded-paths: the declaration", () => {
  it("is a module of no table, route or setting, requiring mod-shielded's registry and the ledger's states and events", () => {
    expect(MOD_SHIELDED_PATHS.id).toBe(MOD_SHIELDED_PATHS_ID);
    expect(MOD_SHIELDED_PATHS).toMatchObject({ provides: [], migrations: [], startsMidChain: true });
    expect(MOD_SHIELDED_PATHS.requires).toEqual([MOD_SHIELDED_REGISTRY_ITEM, LEDGER_STATE_ITEM, LEDGER_EVENTS_ITEM]);
    expect(Object.keys(MOD_SHIELDED_PATHS.points)).toEqual(["on-start-api"]);
    expect(MOD_SHIELDED_PATHS.configSchema.parse({})).toEqual({});
  });

  it("hashes with the ledger's own tree hash, from the v9 package loaded once", async () => {
    const first = loadLedgerTreeHash();
    expect(loadLedgerTreeHash()).toBe(first);
    const hash = await first;
    const element = (n: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : 0));
    // The ledger's known answer for Poseidon(1, 2) (the Merkle library's ledger-hash test).
    expect(hex(hash.node(element(1), element(2)))).toBe("7751bf901778efbea2394e785bc41d20acb5c41eea5b5c107d56919df318d84a");
    const value = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
    expect(hex(hash.leaf(value))).toBe(hex(Uint8Array.from(value, (b, i) => (i === 31 ? 0 : b))));
  });

  it("registers both parts of paths with mod-shielded's registry from on-start-api, one builder a process", async () => {
    const module = modShieldedPaths({ hash: () => fakeHash() });
    const registries = [new SubmoduleRegistry("mod-shielded"), new SubmoduleRegistry("mod-shielded")];
    for (const registry of registries) {
      const p = { items: new Map([[MOD_SHIELDED_REGISTRY_ITEM, registry]]) };
      await module.points["on-start-api"]!(p as never, undefined as never);
    }
    const [a, b] = registries.map((r) => r.registrations[0]!);
    expect(a).toMatchObject({ id: "mod-shielded-paths", names: { paths: ["file", "table"] } });
    expect(a!.builder).toBeInstanceOf(PathsBuilder);
    expect(b!.builder).not.toBe(a!.builder);
    expect(registries[0]!.holder("paths", "file")).toBe("mod-shielded-paths");
    expect(registries[0]!.holder("paths", "table")).toBe("mod-shielded-paths");
  });
});

describe("mod-shielded-paths under mod-shielded's core, on the stand-in engine", () => {
  it("follows its group table block by block equal to one built whole, each group's record hashing to its root, at every height", async () => {
    const rows = new StandInRows(fakeHash(), 11);
    // Up to the start: 3 blocks, 140 positions. Then blocks inside a group, none, closing one, closing three at once, a
    // capacity step of the small chunk, and blocks of one output.
    rows.add(0, 70, 70);
    rows.add(0, 30, 10, 0, 80, 800, 1, 1, 0, 300, 2, 600, 5, 0, 7);
    const { core, logs } = pathsCore({ rows, hash: rows.hash, folder: folder(), reads: countedReads(), profile: SMALL });
    core.head(rows.head, 2);
    await core.idle();
    expect(core.published().latest?.manifest.height).toBe(2);
    const chain = testChain(rows);
    await follow(core, 3, rows.head, async (h) => {
      const state = core.published();
      const entry = state.latest!.manifest.names.paths!;
      const size = rows.sizes[h]!;
      expect(state.latest!.manifest.names.commitments!.entries).toBe(size);
      expect(entry.root).toBe(hex(rows.roots[h]!));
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
    expect(logs.filter((line) => /dropped|not published/.test(line))).toEqual([]);
    expect(logs.at(-1)).toMatch(/^mod-shielded: serving at 2; nullifiers absent \(no submodule gives its file\); date-map absent/);
    await core.close();
  });

  it("passes a split of its group table beside the chain on the test profile, each group then at group mod N", async () => {
    const rows = new StandInRows(fakeHash(), 12);
    // 240 groups at the start, then blocks of 250 to 350 outputs: near the end of the step of 10 groups the next layout
    // is built in the background, and no single table of the test profile holds the 260 groups of that step: a split.
    rows.add(0);
    const start = rows.growTo(240 * GROUP_SIZE, 20_000);
    for (let i = 0; i < 12; i++) rows.add(250 + ((i * 37) % 100));
    const { core, logs } = pathsCore({ rows, hash: rows.hash, folder: folder(), reads: countedReads(), profile: SMALL, chunks: { commitments: 100_000, paths: 10 } });
    core.head(rows.head, start);
    await core.idle();
    expect(core.follower!.view("paths").tables).toBe(1);
    await follow(core, start + 1, rows.head, () => core.follower!.settled());
    expect(core.follower!.view("paths").tables).toBe(2);
    const h = rows.head;
    await expectFollowedEqualsWhole(core.follower!, testChain(rows), SMALL);
    const state = core.published();
    const entry = state.latest!.manifest.names.paths!;
    expect(entry.tables).toBe(2);
    const file = await bytesOf(state.file("paths"));
    const size = rows.sizes[h]!;
    const full = Math.floor(size / GROUP_SIZE);
    for (const g of [0, 1, 2, full - 2, full - 1, full].filter((g) => g * GROUP_SIZE < size)) {
      const filled = Math.min(GROUP_SIZE, size - g * GROUP_SIZE);
      const root = hex(groupRootOf(rows.hash, groupRecord(core, SMALL, g), filled));
      expect(root, `group ${g}`).toBe(g < full ? hex(file.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES)) : entry.openRoot);
    }
    expect(logs.filter((line) => /dropped|not published/.test(line))).toEqual([]);
    await core.close();
  }, 120_000);
});
