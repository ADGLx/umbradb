import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { ReadHandle } from "../../../src/db/api.js";
import { type EraAt, eraFolder, filesFromEra, HeldEras } from "../../../src/features/mod-dust/era.js";
import type { BlockContext } from "../../../src/modules/declaration.js";
import type { RowRead } from "../../../src/private-sync/tables/module/index.js";

/**
 * The ledger era `mod-dust` serves: where its files begin at a height, or why nothing is served there; the era helper
 * held at `on-compute` and read in the module's own read where it does not hold a height; the folder of each era.
 */

const era = (ledger: EraAt["ledger"], eraStart: number, firstStored: number): EraAt => ({ ledger, eraStart, firstStored });

describe("where the files of a height begin", () => {
  it("at the era's first block, from ledger 9 on, on a database that holds it", () => {
    expect(filesFromEra(era("v9", 3_348_434, 0))).toEqual({ first: 3_348_434 });
    expect(filesFromEra(era("v9-rc3", 0, 0))).toEqual({ first: 0 });
    expect(filesFromEra(era("v10", 103, 0))).toEqual({ first: 103 });
    // Stored blocks from 5 that cross the fork at 9: the era begins after them, and is held whole.
    expect(filesFromEra(era("v9", 9, 5))).toEqual({ first: 9 });
  });

  it("nowhere before ledger 9, nor where the stored blocks begin at or after the era's first block", () => {
    expect(filesFromEra(era("v8", 0, 0))).toEqual({ none: "the chain is in ledger 8, before the ledger era whose Dust it serves" });
    expect(filesFromEra(era("v9", 5, 5))).toEqual({
      none: "the stored blocks begin at 5, and the ledger era may begin before them: sync a database from height 0 to serve Dust",
    });
    expect(filesFromEra(era("v9", 3, 5))).toEqual({
      none: "the stored blocks begin at 5, above the ledger era's first block, 3: sync a database from height 0 to serve Dust",
    });
  });
});

/**
 * A read of a blocks table holding heights `low` to `high` and of its runtimes rows, `v8` below `fork`; it counts its
 * statements.
 */
function blocksRead(low: number, high: number, fork: number): RowRead & ReadHandle & { asked: number } {
  const read = {
    asked: 0,
    height: BigInt(high),
    async query(sql: unknown, params?: unknown[]) {
      read.asked++;
      const text = String(sql);
      if (text.includes("min(height)")) {
        const upTo = params?.[0] === undefined ? high : Math.min(high, Number(params[0]));
        return [{ low, high: upTo }];
      }
      // The runtimes rows up to the height asked: one at the first stored height, one at the fork.
      const top = Number(params![0]);
      const rows = [{ height: BigInt(low), ledger_version: low < fork ? "v8" : "v9" }];
      if (low < fork && fork <= high) rows.push({ height: BigInt(fork), ledger_version: "v9" });
      return rows.filter((row) => Number(row.height) <= top);
    },
  };
  return read as unknown as RowRead & ReadHandle & { asked: number };
}

const block = (height: number, ledger: string, continues: boolean): BlockContext =>
  ({ height: BigInt(height), refetch: !continues, items: new Map([["ledger-version", ledger]]) }) as unknown as BlockContext;

describe("the era helper held at on-compute", () => {
  it("answers a committed height it holds with no read, and reads one up to a height it does not hold", async () => {
    const eras = new HeldEras();
    // Not held yet (a restart's first after-commit call): read up to the height.
    const read = blocksRead(0, 30, 10);
    expect(await eras.at(12, read)).toEqual({ ledger: "v9", eraStart: 10, firstStored: 0 });
    expect(await eras.at(4, read)).toEqual({ ledger: "v8", eraStart: 0, firstStored: 0 });
    expect(read.asked).toBeGreaterThan(0);
    // Held from on-compute: read again at a block that does not continue, then told each block's version.
    await eras.compute(block(13, "v9", false), blocksRead(0, 12, 10));
    for (let h = 14; h <= 20; h++) await eras.compute(block(h, "v9", true), blocksRead(0, h - 1, 10));
    const none = blocksRead(0, 20, 10);
    expect(await eras.at(20, none)).toEqual({ ledger: "v9", eraStart: 10, firstStored: 0 });
    expect(await eras.at(9, none)).toEqual({ ledger: "v8", eraStart: 0, firstStored: 0 });
    expect(none.asked).toBe(0);
    // A height above what it holds: read in the work's read, the helper kept as it is.
    expect(await eras.at(25, blocksRead(0, 30, 10))).toEqual({ ledger: "v9", eraStart: 10, firstStored: 0 });
    expect(await eras.at(20, none)).toEqual({ ledger: "v9", eraStart: 10, firstStored: 0 });
    expect(none.asked).toBe(0);
  });

  it("says so for a height no block is stored at", async () => {
    await expect(new HeldEras().at(40, blocksRead(0, 30, 10))).rejects.toThrow(/no block of height 40 is stored/);
  });
});

describe("the folder of an era", () => {
  const root = mkdtempSync(join(tmpdir(), "umbradb-dust-era-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("is era-<first> in the module's folder; the folders of other eras are removed", async () => {
    const folder = join(root, "eras");
    mkdirSync(join(folder, "era-10", "test"), { recursive: true });
    writeFileSync(join(folder, "era-10", "module.json"), "{}");
    mkdirSync(join(folder, "era-25", "test"), { recursive: true });
    expect(await eraFolder(folder, 25)).toBe(join(folder, "era-25"));
    expect(readdirSync(folder)).toEqual(["era-25"]);
    expect(readdirSync(join(folder, "era-25"))).toEqual(["test"]);
    expect(await eraFolder(join(root, "new"), 7)).toBe(join(root, "new", "era-7"));
  });

  it("refuses a folder that holds anything but era folders, and removes nothing", async () => {
    const folder = join(root, "strangers");
    mkdirSync(join(folder, "era-10", "test"), { recursive: true });
    writeFileSync(join(folder, "notes.txt"), "the operator's");
    mkdirSync(join(folder, "era-old"));
    writeFileSync(join(folder, "module.json"), JSON.stringify({ format: 1, module: "mod-shielded" }));
    await expect(eraFolder(folder, 25)).rejects.toThrow(
      `mod-dust does not start on the folder ${folder}, which is not its own: it holds what mod-dust does not own (a folder per ledger era, era-<first block>): era-old, module.json, notes.txt`,
    );
    expect(readdirSync(folder).sort()).toEqual(["era-10", "era-old", "module.json", "notes.txt"]);
    for (let i = 0; i < 4; i++) writeFileSync(join(folder, `more-${i}`), "");
    await expect(eraFolder(folder, 25)).rejects.toThrow(/: era-old, module\.json, more-0, more-1, more-2 and 2 more$/);
  });
});
