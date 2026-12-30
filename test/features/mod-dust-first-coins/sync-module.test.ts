import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { changesSince, type Manifest } from "../../../src/private-sync/tables/index.js";
import type { SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { expectFollowedEqualsWhole, requestsFor } from "../../private-sync/tables/follow/harness.js";
import type { StandInEngine } from "../../private-sync/tables/follow/stand-in-engine.js";
import { follow, tempFolder } from "../../private-sync/tables/module/harness.js";
import { TEST_PROFILE } from "../../private-sync/tables/module/model.js";
import { FirstCoinChain } from "./chain.js";
import { asTestChain, expectedDateMap, fileOnDisk, firstCoinsCore } from "./core.js";

/**
 * The submodule in `mod-dust`'s core (the sync module library) over a first-coin chain's rows, on the stand-in engine
 * at the small profile (2,048 first-coin records a column block, 32,768 a table): the table followed block by block,
 * rewrites included, equals one built whole from the rows at every height, through capacity steps and a split; the
 * files equal the stored rows; `changed` moves for the blocks a height wrote; the date map's second column; an empty
 * table; a start late, restarts, a damaged file; the failures that drop it; its absence.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const manifestOf = (core: SyncModuleCore): Manifest => core.published().latest!.manifest;

const DUST_NAMES = ["first-coins", "first-coins-changes", "generation-paths", "date-map"];

/** Checks the manifest, both files and the table at the core's latest height against the chain. */
async function expectServed(core: SyncModuleCore, chain: FirstCoinChain, height: number): Promise<void> {
  const manifest = manifestOf(core);
  expect(manifest.height).toBe(height);
  expect(manifest.eraFirstHeight).toBe(chain.era);
  expect(manifest.names["first-coins"]!.entries, `entries at ${height}`).toBe(chain.count(height));
  expect(manifest.names["first-coins-changes"]!.entries).toBe(chain.changesAt(height).length / 8);
  expect(hex(fileOnDisk(core, "first-coins")), `the map at ${height}`).toBe(hex(chain.mapAt(height)));
  expect(hex(fileOnDisk(core, "first-coins-changes")), `the change log at ${height}`).toBe(hex(chain.changesAt(height)));
  await expectFollowedEqualsWhole(core.follower!, asTestChain(chain), TEST_PROFILE);
}

describe("the first-coins submodule in mod-dust's core", () => {
  it("follows block by block, rewrites included, equal at every height to a table built whole, through capacity steps", async () => {
    const folder = tempFolder();
    const chain = new FirstCoinChain("first coins followed", 4);
    // Just under one column block of records at the first block, then growth past it: a capacity step.
    chain.add({ coins: 2000 });
    chain.grow(60);
    chain.add({ coins: 3, spends: [chain.coins.length + 1] });
    const { core, engine } = firstCoinsCore({ chain, folder: folder.path, chunk: 25, spends: true });
    try {
      core.head(chain.head);
      const builds: number[] = [];
      await follow(core, 0, chain.head, async (h) => {
        if (h < chain.era) {
          expect(core.published().latest).toBeUndefined();
          return;
        }
        await expectServed(core, chain, h);
        builds.push((engine as StandInEngine).builds.length);
      });
      // Capacity steps happened while first coins arrived and Nights were spent.
      expect(new Set(builds).size).toBeGreaterThan(1);
      // Each height's message carries the map's new entries and the change log's (those the frame of the block after the
      // head carries: every message queued, none carried before).
      const messages = core.messagesFor(chain.head + 1);
      for (const m of messages) {
        const h = m.height;
        expect(m.entries["first-coins"], `the map's entries of ${h}`).toBe(hex(chain.mapAt(h).subarray(chain.count(h - 1) * 4)));
        expect(m.entries["first-coins-changes"], `the changes of ${h}`).toBe(hex(chain.changesAt(h).subarray(chain.changesAt(h - 1).length)));
      }
      // Every height after the start's has its message (the start's height is published by the start, with none).
      expect(messages.map((m) => m.height)).toEqual(Array.from({ length: chain.head - chain.era }, (_, i) => chain.era + 1 + i));
      // The date map: the writer's, fed the spends and the first coins before each block from the era's first block.
      expect(hex(fileOnDisk(core, "date-map"))).toBe(hex(await expectedDateMap(firstCoinsCore({ chain, folder: folder.path }).model, chain, chain.head)));
    } finally {
      await core.close();
      folder.done();
    }
  }, 120_000);

  it("splits the table at the small profile's limit, and every record is the chain's after the switch", async () => {
    const folder = tempFolder();
    const chain = new FirstCoinChain("first coins split", 1);
    chain.add({ coins: 32_000 }, { coins: 700, spends: [5, 20_000] }, { coins: 100, spends: [31_999] }, { coins: 0, spends: [32_500] });
    const { core } = firstCoinsCore({ chain, folder: folder.path, chunk: 600 });
    try {
      core.head(chain.head);
      const tables: number[] = [];
      await follow(core, 0, chain.head, async (h) => {
        if (h < chain.era) return;
        await expectServed(core, chain, h);
        tables.push(manifestOf(core).names["first-coins"]!.tables!);
      });
      expect(tables[0]).toBe(1);
      expect(tables.at(-1)).toBe(2);
    } finally {
      await core.close();
      folder.done();
    }
  }, 300_000);

  it("moves `changed` for the block a Night's record lies in, and for the open block at an append; a block with neither does no work", async () => {
    const folder = tempFolder();
    const chain = new FirstCoinChain("first coins changed", 1);
    // Two column blocks of records: 2,048 a block at 256 rows, further from the step's end (6,000) than the margin, so no
    // next layout is built beside the blocks and every compile counted is a chain block's own.
    chain.add({ coins: 2100 }, { coins: 0 }, { coins: 0, spends: [7] }, { coins: 1 }, { coins: 0 });
    const { core, engine } = firstCoinsCore({ chain, folder: folder.path, chunk: 6000 });
    try {
      core.head(chain.head);
      const at: Record<number, Manifest> = {};
      let compiles = 0;
      await follow(core, 0, chain.head, async (h) => {
        if (h < chain.era) return;
        at[h] = manifestOf(core);
        if (h === 2) compiles = (engine as StandInEngine).compiles.length;
        if (h === 5) expect((engine as StandInEngine).compiles.length).toBe(compiles + 2);
      });
      expect(at[1]!.names["first-coins"]!.cols).toBe(2 * TEST_PROFILE.ring);
      expect(at[1]!.names["first-coins"]!.changed).toEqual([[1, 1]]);
      // Height 2 adds nothing: no compile, the same etags, the same `changed`.
      expect(at[2]!.names["first-coins"]!.changed).toEqual([[1, 1]]);
      expect(at[2]!.names["first-coins"]!.etag).toBe(at[1]!.names["first-coins"]!.etag);
      expect(at[2]!.names["first-coins-changes"]!.etag).toBe(at[1]!.names["first-coins-changes"]!.etag);
      // Height 3 rewrites record 7, in block 0; height 4 appends record 2,100, in block 1 (the open one).
      expect(at[3]!.names["first-coins"]!.changed).toEqual([[3, 1]]);
      expect(at[4]!.names["first-coins"]!.changed).toEqual([[3, 4]]);
      expect(at[5]!.names["first-coins"]!.changed).toEqual([[3, 4]]);
      // A returning wallet reads again exactly the blocks that changed since its copy, and the change log's new entries.
      const since = changesSince(at[2]!, at[5]!).names.find((n) => n.name === "first-coins")!;
      expect(since.masks.map((m) => m.block)).toEqual([0, 1]);
      const sinceRewrite = changesSince(at[3]!, at[5]!).names.find((n) => n.name === "first-coins")!;
      expect(sinceRewrite.masks.map((m) => m.block)).toEqual([1]);
      const log = changesSince(at[2]!, at[5]!).names.find((n) => n.name === "first-coins-changes")!;
      expect(log.file).toMatchObject({ kind: "entries", entries: [[0, 1]], bytes: [[0, 8]] });
    } finally {
      await core.close();
      folder.done();
    }
  }, 120_000);

  it("publishes an empty table at its smallest shape while the era has no first coin, and answers a call", async () => {
    const folder = tempFolder();
    const chain = new FirstCoinChain("first coins empty", 2);
    chain.add({ coins: 0 }, { coins: 0 }, { coins: 1 });
    const { core } = firstCoinsCore({ chain, folder: folder.path });
    try {
      core.head(chain.head);
      await follow(core, 0, 3);
      const entry = manifestOf(core).names["first-coins"]!;
      expect([entry.entries, entry.tables, entry.rows, entry.cols]).toEqual([0, 1, TEST_PROFILE.ring, TEST_PROFILE.ring]);
      // With this submodule alone the date map is absent: its first column, spends, has no submodule.
      expect(Object.keys(manifestOf(core).names)).toEqual(["first-coins", "first-coins-changes"]);
      expect(manifestOf(core).names["first-coins-changes"]!.entries).toBe(0);
      expect([fileOnDisk(core, "first-coins").length, fileOnDisk(core, "first-coins-changes").length]).toEqual([0, 0]);
      const answer = await core.follower!.answer({ name: "first-coins", table: 0, height: 3 }, requestsFor(TEST_PROFILE, entry.rows!));
      expect(answer.length).toBeGreaterThan(0);
      await follow(core, 4, 4);
      await expectServed(core, chain, 4);
    } finally {
      await core.close();
      folder.done();
    }
  }, 120_000);

  it("gives files byte-equal to a run's from a late start and from restarts, one between the two files' appends", async () => {
    const chain = new FirstCoinChain("first coins restarts", 3);
    chain.grow(60);
    const reference = tempFolder();
    const late = tempFolder();
    const restarted = tempFolder();
    try {
      const whole = firstCoinsCore({ chain, folder: reference.path });
      whole.core.head(chain.head);
      await follow(whole.core, 0, chain.head);
      const want = [hex(fileOnDisk(whole.core, "first-coins")), hex(fileOnDisk(whole.core, "first-coins-changes"))];
      await whole.core.close();
      // A late start: the files written in pieces at the head.
      const lateCore = firstCoinsCore({ chain, folder: late.path, startWithin: 0, builder: { pieceBytes: 12, rangeHeights: 4 } });
      lateCore.core.head(chain.head);
      await follow(lateCore.core, chain.head, chain.head);
      expect([hex(fileOnDisk(lateCore.core, "first-coins")), hex(fileOnDisk(lateCore.core, "first-coins-changes"))]).toEqual(want);
      await lateCore.core.close();
      // Restarts at 20, 35 and 50; before the last, the map alone moved on, as a crash between the two appends leaves it.
      let from = 0;
      for (const stop of [20, 35, 50, chain.head]) {
        const run = firstCoinsCore({ chain, folder: restarted.path, startWithin: 0 });
        run.core.head(stop);
        await follow(run.core, Math.max(from, stop - 2), stop);
        await expectServed(run.core, chain, stop);
        await run.core.close();
        if (stop === 35) {
          const { AppendOnlyFile } = await import("../../../src/private-sync/tables/files/index.js");
          const map = await AppendOnlyFile.open(join(restarted.path, "mod-dust-first-coins"), "first-coins");
          expect(map.size).toBe(chain.mapAt(35).length);
          await map.append(42, chain.mapAt(42).subarray(map.size));
          await map.close();
        }
        from = stop;
      }
    } finally {
      reference.done();
      late.done();
      restarted.done();
    }
  }, 120_000);

  it("leaves the four names out at a damaged file, at an index out of order, at a value past its field, and without the submodule; spends stay", async () => {
    const run = async (chain: FirstCoinChain, options: { damage?: boolean; without?: boolean } = {}): Promise<{ names: string[]; logs: string[] }> => {
      const folder = tempFolder();
      try {
        if (options.damage === true) {
          const first = firstCoinsCore({ chain, folder: folder.path, spends: true, startWithin: 0 });
          first.core.head(10);
          await follow(first.core, 10, 10);
          await first.core.close();
          writeFileSync(join(first.core.filesFolder, "mod-dust-first-coins", "first-coins"), Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9));
        }
        const { core, logs } = firstCoinsCore({ chain, folder: folder.path, spends: true, withoutFirstCoins: options.without === true });
        core.head(chain.head);
        await follow(core, options.damage === true ? 11 : chain.head - 3, chain.head);
        const names = Object.keys(manifestOf(core).names);
        await core.close();
        return { names, logs };
      } finally {
        folder.done();
      }
    };
    const chainOf = (stream: string): FirstCoinChain => {
      const chain = new FirstCoinChain(stream, 2);
      chain.grow(20);
      return chain;
    };
    const healthy = await run(chainOf("first coins healthy"));
    expect(healthy.names).toEqual(["spends", "first-coins", "first-coins-changes", "date-map"]);
    for (const names of [
      (await run(chainOf("first coins damaged"), { damage: true })).names,
      (await run(chainOf("first coins without"), { without: true })).names,
    ]) {
      expect(names).toEqual(["spends"]);
    }
    const outOfOrder = chainOf("first coins out of order");
    const at = outOfOrder.coins.findIndex((c) => c.height === outOfOrder.head);
    outOfOrder.forcedIndexes.set(at === -1 ? 0 : at, 999);
    const dropped = await run(outOfOrder);
    expect(dropped.names.filter((n) => DUST_NAMES.includes(n))).toEqual([]);
    expect(dropped.logs.some((line) => /mod-dust-first-coins is dropped at block \d+/.test(line))).toBe(true);
    const value = chainOf("first coins value");
    value.forcedValues.set(value.count(value.head - 1), { creationTime: 0n });
    const tooEarly = await run(value);
    expect(tooEarly.names).toEqual(["spends"]);
    expect(tooEarly.logs.some((line) => /creation time/.test(line))).toBe(true);
  }, 120_000);
});
