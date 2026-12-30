import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { HEADER_BYTES, masksBytes as clientMasksBytes } from "../../../src/private-sync/ipir-sp/client/sizes.js";
import {
  blockMasksBytes,
  blocksHolding,
  blocksOfLeaves,
  callOf,
  dateStart,
  describeName,
  entryRange,
  fileEntries,
  fileLength,
  groupsOf,
  IPIR_SP_1,
  leavesPerBlock,
  type Manifest,
  maskRoute,
  masksOf,
  masksToDownload,
  maxColsFor,
  namedTable,
  NULLIFIER_BYTES,
  NULLIFIER_ENTRY_BYTES,
  NULLIFIER_RECORD,
  nullifierEntry,
  nullifierReadMasks,
  nullifierRecord,
  pathOf,
  placeKey,
  queryNames,
  readNullifierRecord,
  recordsIn,
  recordGeometry,
  type RecordPlace,
  requestsPerTable,
  SETUP_SEED_BYTES,
  setupInputs,
  shapeFor,
  spendChunks,
  spendEntry,
  syncNames,
  tablesFor,
  tablesOf,
  treeSize,
  writeManifest,
} from "../../../src/private-sync/tables/index.js";
import { labelEtagOf } from "../file-etag.js";
import { dustMainnet, patched, shielded50Million, shieldedMainnet, tablesAtLeast, vectorJson, vectorManifest } from "./manifests.js";
import { seeded } from "./random.js";

/** What a place and its name give, in the examples' terms. */
function placed(m: Manifest, name: string, at: RecordPlace) {
  const t = tablesOf(m, name);
  return {
    tables: t.tables,
    rows: t.rows,
    table: at.table,
    index: at.index,
    unit: at.unit,
    row: at.row,
    slot: at.slot,
    columns: [at.firstColumn, at.lastColumn],
    blocks: [at.firstBlock, at.lastBlock],
    blocksHoldingRecords: blocksHolding(m, name, at.table),
    requestsPerTable: callOf(m, name).requestsPerTable,
  };
}

describe("the recorded examples, from the library's functions", () => {
  const { examples, mainnetShapes } = vectorJson("examples.json");
  const manifestOf = (e: any): Manifest => vectorManifest(e.module, e.manifest);

  it("example 1: Mainnet, one table, the shielded output at position 30,000", () => {
    const e = examples[0];
    const m = manifestOf(e);
    const c = e.commitments;
    expect({ entryBytes: entryRange(m, "commitments", c.position), ...placed(m, "commitments", placeKey(m, "commitments", c.position)) }).toEqual(c.expect);
    const p = pathOf(m, "paths", e.paths.position);
    expect({ group: p.group, offset: p.offset, fileEntries: p.fileEntries, open: p.open, openGroup: p.openGroup, ...placed(m, "paths", p.place) }).toEqual(
      e.paths.expect,
    );
  });

  it("example 2: 50 million outputs, three tables, the output at position 49,999,999", () => {
    const e = examples[1];
    const m = manifestOf(e);
    const c = e.commitments;
    const t = tablesOf(m, "commitments");
    expect({
      cellsOneTable: t.records * t.geometry.cellsPerRecord,
      entryBytes: entryRange(m, "commitments", c.position),
      ...placed(m, "commitments", placeKey(m, "commitments", c.position)),
    }).toEqual(c.expect);
    const p = pathOf(m, "paths", e.paths.position);
    expect({ group: p.group, fileEntries: p.fileEntries, open: p.open, openGroup: p.openGroup, ...placed(m, "paths", p.place) }).toEqual(e.paths.expect);
    // The call and the masks the design states: 11 requests to each table, 33 in all; 3 × 20 = 60 blocks.
    expect(callOf(m, "commitments")).toEqual({ tables: 3, requestsPerTable: 11, requests: 33 });
    expect(masksOf(m, "commitments")).toHaveLength(60);
  });

  it("example 3: 50 million outputs, one table, where the nullifier at entry 49,999,999 was spent", () => {
    const e = examples[2];
    const m = manifestOf(e);
    const n = e.nullifiers;
    expect({ entryBytes: entryRange(m, "nullifiers", n.position), ...placed(m, "nullifiers", placeKey(m, "nullifiers", n.position)) }).toEqual(n.expect);
    expect(callOf(m, "nullifiers")).toEqual({ tables: 1, requestsPerTable: 32, requests: 32 });
  });

  it("example 4: Dust on Mainnet, the first coin at map index 9,876, its commitment's group and its generation group", () => {
    const e = examples[3];
    const m = manifestOf(e);
    const f = e["first-coins"];
    expect(placed(m, "first-coins", placeKey(m, "first-coins", f.key))).toEqual(f.expect);
    const p = pathOf(m, "paths", e.paths.position);
    expect({ group: p.group, offset: p.offset, leafBytes: [...p.leafBytes], ...placed(m, "paths", p.place) }).toEqual(e.paths.expect);
    const g = pathOf(m, "generation-paths", e["generation-paths"].position);
    expect({ group: g.group, ...placed(m, "generation-paths", g.place) }).toEqual(e["generation-paths"].expect);
  });

  it("the Mainnet shapes: the fewest tables of the shape rule for the records each manifest gives", () => {
    for (const s of mainnetShapes.shapes) {
      const m = s.module === "mod-shielded" ? shieldedMainnet() : dustMainnet();
      const t = tablesOf(m, s.name);
      expect({ module: s.module, name: s.name, ...tablesFor(m.profile, t.recordBytes, t.records) }).toEqual(s);
    }
    // What the Mainnet manifests serve: the same shapes, but the Dust paths at the allocation's 10,240 rows.
    expect(tablesOf(dustMainnet(), "paths")).toMatchObject({ tables: 1, rows: 10_240, cols: 4096, records: 3647 });
    expect(shapeFor(dustMainnet().profile, 8192, 3647)).toEqual({ rows: 2048, cols: 8192 });
  });
});

describe("records, blocks and masks of each name", () => {
  it("counts the records of each name from the manifest: entries, or the groups of the tree its description names", () => {
    const s = shieldedMainnet();
    const d = dustMainnet();
    expect([treeSize(s, "paths"), treeSize(d, "paths"), treeSize(d, "generation-paths")]).toEqual([38053, 933567, 10410]);
    expect(tablesOf(s, "commitments").records).toBe(38053);
    expect(tablesOf(s, "paths").records).toBe(149);
    expect(tablesOf(d, "paths").records).toBe(3647);
    expect(tablesOf(d, "first-coins").records).toBe(10410);
    expect(tablesOf(d, "generation-paths").records).toBe(41);
    expect(tablesOf(s, "nullifiers").records).toBe(38053);
    expect(() => tablesOf(s, "date-map")).toThrow(/date-map has no table/);
    expect(() => treeSize(s, "commitments")).toThrow(/is not a group table/);
    expect(() => tablesOf(d, "nullifiers")).toThrow(/has no name nullifiers/);
  });

  it("gives records in table k as ⌈(records − k) / N⌉, their sum the records", () => {
    const m = shielded50Million();
    expect([0, 1, 2].map((k) => recordsIn(m, "commitments", k))).toEqual([16_666_667, 16_666_667, 16_666_666]);
    expect([0, 1, 2].map((k) => blocksHolding(m, "commitments", k))).toEqual([20, 20, 20]);
    expect(() => recordsIn(m, "commitments", 3)).toThrow(/has no table 3 of 3/);
  });

  it("counts the nullifier records as any records by key: one per entry of the nullifier file", () => {
    expect(recordsIn(shielded50Million(), "nullifiers", 0)).toBe(50_000_000);
    expect(blocksHolding(shielded50Million(), "nullifiers", 0)).toBe(23);
    expect(blocksHolding(patched(shieldedMainnet(), { names: { nullifiers: { entries: 0 } } }), "nullifiers", 0)).toBe(0);
    const split = patched(shieldedMainnet(), { names: { nullifiers: { entries: 300_001, tables: 2, rows: 2048, cols: 2048 } } });
    expect([0, 1].map((k) => recordsIn(split, "nullifiers", k))).toEqual([150_001, 150_000]);
  });

  it("lists the masks a wallet downloads at a sync by route, every block served of every name it queries then and of the shielded paths", () => {
    const s = shieldedMainnet();
    expect(queryNames(s)).toEqual(["commitments", "nullifiers", "paths"]);
    // The shielded paths are needed only to spend, read at a time of the wallet's own; their masks are kept at a sync.
    expect(syncNames(s)).toEqual(["commitments"]);
    expect(masksToDownload(s).map((p) => p.route)).toEqual(["3605000/masks/commitments/0/0", "3605000/masks/paths/0/0", "3605000/masks/paths/0/1"]);
    const d = dustMainnet();
    expect(queryNames(d)).toEqual(["paths", "first-coins", "generation-paths"]);
    expect(syncNames(d)).toEqual(queryNames(d));
    expect(masksToDownload(d).map((p) => `${p.name}/${p.table}/${p.block}`)).toEqual([
      "paths/0/0",
      "paths/0/1",
      "first-coins/0/0",
      "generation-paths/0/0",
      "generation-paths/0/1",
    ]);
    const fifty = shielded50Million();
    // `paths` at 50 million: two tables of 8 blocks.
    expect(masksToDownload(fifty)).toHaveLength(60 + 16);
    expect(masksToDownload(fifty, ["paths"]).at(-1)).toEqual({ name: "paths", table: 1, block: 7, route: maskRoute(8861000, "paths", 1, 7) });
    expect(() => masksToDownload(s, ["date-map"])).toThrow(/has no table/);
  });

  it("gives the masks of a nullifier read: every block served of every nullifier table at the height read, none at a sync", () => {
    expect(nullifierReadMasks(shieldedMainnet()).map((p) => p.route)).toEqual(["3605000/masks/nullifiers/0/0"]);
    const fifty = nullifierReadMasks(shielded50Million());
    expect(fifty).toHaveLength(23);
    expect([fifty[0], fifty.at(-1)]).toEqual([
      { name: "nullifiers", table: 0, block: 0, route: maskRoute(8861000, "nullifiers", 0, 0) },
      { name: "nullifiers", table: 0, block: 22, route: maskRoute(8861000, "nullifiers", 0, 22) },
    ]);
    // A block the table serves that no record has reached yet is read too: every answer is `cols` wide.
    const wide = patched(shieldedMainnet(), { names: { nullifiers: { cols: 4096 } } });
    expect(nullifierReadMasks(wide).map((p) => p.route)).toEqual(["3605000/masks/nullifiers/0/0", "3605000/masks/nullifiers/0/1"]);
    expect(masksToDownload(shielded50Million()).some((p) => p.name === "nullifiers")).toBe(false);
    expect(nullifierReadMasks(patched(shieldedMainnet(), { names: { nullifiers: { entries: 0 } } }))).toEqual([]);
    expect(() => nullifierReadMasks(dustMainnet())).toThrow(/has no name nullifiers/);
  });

  it("gives a nullifier read every block served, with several tables and at block edges, the block of every record among them", () => {
    const base = shieldedMainnet();
    let edges = 0;
    for (const tables of [1, 2, 3, 5]) {
      for (const rows of [2048, 4096]) {
        // 120 records of 17 cells in a row of a block.
        const perBlock = rows * 120;
        for (const blocks of [0, 1, 2]) {
          for (const step of [-tables - 1, -tables, -1, 0, 1, tables - 1, tables]) {
            const entries = Math.max(0, blocks * perBlock * tables + step);
            // Table k holds the keys k, k + N, k + 2N, … below `entries`. Every table serves the blocks of the fullest,
            // table 0, whose last key reaches block ⌈fullest / P⌉ − 1; a read takes them all in every table.
            const fullest = entries > 0 ? Math.floor((entries - 1) / tables) + 1 : 0;
            const cols = Math.max(1, Math.ceil(fullest / perBlock)) * 2048;
            const held: string[] = [];
            for (let k = 0; entries > 0 && k < tables; k++) for (let b = 0; b < cols / 2048; b++) held.push(`${k}/${b}`);
            const m = patched(base, { names: { nullifiers: { entries, tables, rows, cols } } });
            const read = nullifierReadMasks(m);
            expect(read.map((p) => `${p.table}/${p.block}`), `${entries} in ${tables} × ${rows}`).toEqual(held);
            expect(read.every((p) => p.name === "nullifiers" && p.route === maskRoute(m.height, "nullifiers", p.table, p.block))).toBe(true);
            // The record of every key near a block's edge lies in a block of the read: key i is index ⌊i / N⌋ of table i mod N.
            for (const key of [0, perBlock * tables - 1, perBlock * tables, entries - 1].filter((i) => i >= 0 && i < entries)) {
              const at = placeKey(m, "nullifiers", key);
              const block = `${key % tables}/${Math.floor(Math.floor(key / tables) / perBlock)}`;
              expect(`${at.table}/${at.firstBlock}`).toBe(block);
              expect(held).toContain(block);
              edges++;
            }
          }
        }
      }
    }
    expect(edges).toBeGreaterThan(300);
  });

  /**
   * Every block served of every name read at a sync, written from the manifest's fields alone: per table k, blocks 0
   * to `cols` / 2,048 − 1, for a name whose records (`entries`, or the groups of the tree) are not 0.
   */
  function everyBlockServed(m: Manifest): string[] {
    const out: string[] = [];
    const names = m.module === "mod-shielded" ? ["commitments", "paths"] : ["paths", "first-coins", "generation-paths"];
    for (const name of names) {
      const e = m.names[name];
      if (e === undefined) continue;
      const group = name.endsWith("paths");
      const tree = name === "paths" ? (m.module === "mod-shielded" ? m.names.commitments!.entries! : e.leaves!) : m.names["first-coins"]?.entries;
      const records = group ? Math.ceil(tree! / 256) : e.entries!;
      for (let k = 0; records > 0 && k < e.tables!; k++) {
        for (let b = 0; b < e.cols! / 2048; b++) out.push(`${m.height}/masks/${name}/${k}/${b}`);
      }
    }
    return out;
  }

  it("lists every block served of every name read at a sync, whichever records are the wallet's", () => {
    for (const m of [shieldedMainnet(), dustMainnet(), shielded50Million()]) {
      expect(masksToDownload(m).map((p) => p.route)).toEqual(everyBlockServed(m));
    }
    // Generated manifests: two to four tables and other row counts, as `returning-wallet.test.ts` checks them too.
    const rng = seeded(0x3a5c);
    for (let i = 0; i < 100; i++) {
      const outputs = rng.int(0, 40_000_000);
      const c = tablesAtLeast(IPIR_SP_1, 98, outputs, rng.int(1, 4));
      const g = tablesAtLeast(IPIR_SP_1, 8192, Math.ceil(outputs / 256), rng.int(1, 4));
      const m = patched(shieldedMainnet(), { names: { commitments: { entries: outputs, ...c }, paths: g } });
      expect(masksToDownload(m).map((p) => p.route), JSON.stringify(m.names)).toEqual(everyBlockServed(m));
    }
  });

  it("gives the same masks for manifests that differ only in what does not shape a table: hashes, roots, etags, other files", () => {
    const h = (label: string) => createHash("sha256").update(label).digest("hex");
    for (const m of [shieldedMainnet(), dustMainnet(), shielded50Million()]) {
      const names = Object.fromEntries(
        Object.entries(m.names).map(([name, e]) => [
          name,
          {
            etag: labelEtagOf(m.module, m, name, `another ${name}`),
            ...(e.root === undefined ? {} : { root: h(`another root ${name}`), openRoot: h(`another open root ${name}`) }),
            ...(name === "date-map" || name === "first-coins-changes" || name === "spends" || name === "nullifiers" ? { entries: e.entries! + 7 } : {}),
          },
        ]),
      );
      const other = patched(m, { top: { blockHash: h("another block"), blockTime: "2026-11-25T00:00:00Z" }, names });
      expect(writeManifest(other)).not.toBe(writeManifest(m));
      expect(masksToDownload(other)).toEqual(masksToDownload(m));
    }
  });

  it("places by key only records that exist at the height", () => {
    const m = shieldedMainnet();
    expect(placeKey(m, "commitments", 38052).index).toBe(38052);
    expect(() => placeKey(m, "commitments", 38053)).toThrow(/has 38053 records at height 3605000, no key 38053/);
    // A nullifier's record by its entry's position in the nullifier file.
    expect(placeKey(m, "nullifiers", 38_052)).toMatchObject({ table: 0, index: 38_052, unit: 0, row: 317, slot: 12, firstColumn: 204, lastColumn: 220 });
    expect(() => placeKey(m, "nullifiers", 38_053)).toThrow(/nullifiers has 38053 records at height 3605000, no key 38053/);
    expect(() => pathOf(m, "paths", 38053)).toThrow(/tree has 38053 leaves, no position 38053/);
  });

  it("lists every block the route serves in every table, so each table's masks file is the length the client takes, also when table 0 holds a block more than the others", () => {
    const fifty = shielded50Million();
    const P = tablesOf(fifty, "commitments").recordsPerBlock;
    // 57 blocks of records and one, two or three more: table 0 opens block 19 first, tables 1 and 2 after it. Every
    // table serves 20 blocks all the same (the fullest table's), and every answer is 40,960 columns wide.
    for (const entries of [57 * P + 1, 57 * P + 2, 57 * P + 3]) {
      const m = patched(fifty, { names: { commitments: { entries }, nullifiers: { entries } } });
      const t = tablesOf(m, "commitments");
      expect(t.cols).toBe(40_960);
      const listed = masksToDownload(m, ["commitments"]);
      for (let k = 0; k < t.tables; k++) {
        const blocks = listed.filter((p) => p.table === k).map((p) => p.block);
        expect(blocks, `table ${k} at ${entries} entries`).toEqual(Array.from({ length: t.cols / m.profile.ring }, (_, b) => b));
        // The client refuses a masks file of another length than its header and every block's two masks at `cols`.
        expect(HEADER_BYTES + blocks.length * blockMasksBytes(m.profile), `table ${k} at ${entries} entries`).toBe(clientMasksBytes(t.cols));
      }
    }
    expect([0, 1, 2].map((k) => blocksHolding(patched(fifty, { names: { commitments: { entries: 57 * P + 1 } } }), "commitments", k))).toEqual([20, 19, 19]);
  });
});

describe("a group's two halves", () => {
  const route = (m: Manifest, ...parts: string[]) => parts.map((p) => `${m.height}/masks/${p}`);
  const leaves = (m: Manifest, first: number, end: number, name = "paths") => blocksOfLeaves(m, name, [first, end]).map((p) => p.route);

  it("holds 128 leaves a column block: a leaf's block is its record's first for offsets 0 to 127, its second after", () => {
    const m = shieldedMainnet();
    expect(leavesPerBlock(m.profile)).toBe(128);
    expect(pathOf(m, "paths", 30_000)).toMatchObject({ group: 117, offset: 48, leafBlock: 0 });
    expect(pathOf(m, "paths", 117 * 256 + 127).leafBlock).toBe(0);
    expect(pathOf(m, "paths", 117 * 256 + 128).leafBlock).toBe(1);
    // At 50 million, unit 3 of table 0: blocks 6 and 7.
    const fifty = shielded50Million();
    expect(pathOf(fifty, "paths", 49_999_999)).toMatchObject({ offset: 127, leafBlock: 6, place: { firstBlock: 6, lastBlock: 7 } });
    expect(pathOf(fifty, "paths", 49_999_871)).toMatchObject({ group: 195_311, offset: 255, leafBlock: 7, place: { table: 1, unit: 3 } });
    expect(() => leavesPerBlock({ ...m.profile, ring: 2047 })).toThrow(/does not hold whole leaves/);
  });

  it("gives the blocks new leaves change, per table, only in the halves they fall in", () => {
    const m = shieldedMainnet();
    // Group 148 (leaves 37,888 to 38,143) holds 38,053 leaves: offsets 0 to 164.
    expect(leaves(m, 37_888, 37_900)).toEqual(route(m, "paths/0/0"));
    expect(leaves(m, 38_020, 38_053)).toEqual(route(m, "paths/0/1"));
    expect(leaves(m, 38_000, 38_053)).toEqual(route(m, "paths/0/0", "paths/0/1"));
    expect(leaves(m, 38_015, 38_016)).toEqual(route(m, "paths/0/0"));
    expect(leaves(m, 38_016, 38_017)).toEqual(route(m, "paths/0/1"));
    expect(leaves(m, 0, 38_053)).toEqual(route(m, "paths/0/0", "paths/0/1"));
    expect(leaves(m, 38_053, 38_053)).toEqual([]);
    // Two tables: group 147 in table 1, its second half; group 148 in table 0, its first.
    const two = patched(m, { names: { paths: { tables: 2 } } });
    expect(leaves(two, 37_800, 37_900)).toEqual(route(two, "paths/0/0", "paths/1/1"));
    // Leaves of group 148 alone: table 1 gained none.
    expect(leaves(two, 37_888, 37_900)).toEqual(route(two, "paths/0/0"));
    // 50 million, two tables: groups 195,308 to 195,312, table 0 holding the even ones. Three of table 0's in unit 3,
    // the middle one whole: both halves.
    const fifty = shielded50Million();
    expect(leaves(fifty, 49_999_000, 50_000_000)).toEqual(route(fifty, "paths/0/6", "paths/0/7", "paths/1/6", "paths/1/7"));
    // Group 195,311 (table 1) from offset 84, group 195,312 (table 0) to offset 127: table 0's first half only.
    expect(leaves(fifty, 49_999_700, 50_000_000)).toEqual(route(fifty, "paths/0/6", "paths/1/6", "paths/1/7"));
    // Generations: 10,410 leaves, group 40 (from leaf 10,240) at offsets 0 to 169.
    const d = dustMainnet();
    expect(leaves(d, 10_368, 10_410, "generation-paths")).toEqual(route(d, "generation-paths/0/1"));
    expect(leaves(d, 10_300, 10_410, "generation-paths")).toEqual(route(d, "generation-paths/0/0", "generation-paths/0/1"));
  });

  it("refuses leaves past the tree, a range that runs backwards, and a name that is not a group table", () => {
    const m = shieldedMainnet();
    expect(() => blocksOfLeaves(m, "paths", [38_000, 38_054])).toThrow(/tree has 38053 leaves at height 3605000, no leaves \[38000, 38054\)/);
    expect(() => blocksOfLeaves(m, "paths", [100, 50])).toThrow(/no leaves \[100, 50\)/);
    expect(() => blocksOfLeaves(m, "paths", [-1, 50])).toThrow(RangeError);
    expect(() => blocksOfLeaves(m, "commitments", [0, 1])).toThrow(/is not a group table/);
  });
});

describe("a nullifier's entry and record", () => {
  const nullifier = Uint8Array.from({ length: 32 }, (_, i) => 0x9c - i * 7);
  /** The record written by hand: bytes 7 to 31 of the nullifier, then height and index as u32 little-endian. */
  const byHand = (n: Uint8Array, height: number, index: number): number[] => [
    ...n.slice(7),
    height & 0xff, (height >>> 8) & 0xff, (height >>> 16) & 0xff, height >>> 24,
    index & 0xff, (index >>> 8) & 0xff, (index >>> 16) & 0xff, index >>> 24,
  ];

  it("is 7 bytes in the file, the nullifier's first, and the manifest's fileBytes", () => {
    expect([NULLIFIER_BYTES, NULLIFIER_ENTRY_BYTES]).toEqual([32, 7]);
    expect(describeName("mod-shielded", "nullifiers").fileBytes).toBe(NULLIFIER_ENTRY_BYTES);
    expect([...nullifierEntry(nullifier)]).toEqual([...nullifier.slice(0, 7)]);
    expect(() => nullifierEntry(nullifier.subarray(1))).toThrow(/is 32 bytes, got 31/);
  });

  it("is 33 bytes in the table: bytes 7 to 31 of the nullifier, the height and the transaction's index", () => {
    expect(NULLIFIER_RECORD).toEqual({ nullifier: [0, 25], height: [25, 29], transactionIndex: [29, 33], bytes: 33, cellsBytes: 34 });
    expect(namedTable("mod-shielded", "nullifiers").recordBytes).toBe(NULLIFIER_RECORD.bytes);
    expect(describeName("mod-shielded", "nullifiers").tableBytes).toBe(NULLIFIER_RECORD.bytes);
    expect([...nullifierRecord(nullifier, 3_604_998, 2)]).toEqual(byHand(nullifier, 3_604_998, 2));
    expect([...nullifierRecord(nullifier, 0xffff_ffff, 0x0102_0304)].slice(25)).toEqual([0xff, 0xff, 0xff, 0xff, 4, 3, 2, 1]);
  });

  it("refuses a nullifier that is not 32 bytes, and a height or index past 32 bits", () => {
    expect(() => nullifierRecord(nullifier.subarray(1), 1, 0)).toThrow(/is 32 bytes, got 31/);
    expect(() => nullifierRecord(nullifier, 2 ** 32, 0)).toThrow(/a height is a 32-bit/);
    expect(() => nullifierRecord(nullifier, 1, -1)).toThrow(/a transaction index is a 32-bit/);
  });

  it("read at its entry's position, gives the spend when its 25 bytes are the nullifier's bytes 7 to 31", () => {
    const record = Uint8Array.from(byHand(nullifier, 3_604_998, 2));
    expect(readNullifierRecord(record, nullifier)).toEqual({ height: 3_604_998, transactionIndex: 2 });
    // A record read out of a larger answer.
    const answer = Uint8Array.from([0xaa, ...record, 0xbb]);
    expect(readNullifierRecord(answer.subarray(1, 34), nullifier)).toEqual({ height: 3_604_998, transactionIndex: 2 });
    // Its first 7 bytes are not in the record: the entry it matched fixes them.
    const sameTail = Uint8Array.from(nullifier, (b, i) => (i < 7 ? b ^ 0xff : b));
    expect(readNullifierRecord(record, sameTail)).toEqual({ height: 3_604_998, transactionIndex: 2 });
    // Another nullifier with the same first 7 bytes matched the entry: its record says nothing of this one.
    const sameEntry = Uint8Array.from(nullifier, (b, i) => (i === 31 ? b ^ 1 : b));
    expect(readNullifierRecord(record, sameEntry)).toBeUndefined();
    expect(() => readNullifierRecord(record.subarray(1), nullifier)).toThrow(/a nullifier record is 33 bytes, or the 34 of its cells, got 32/);
    expect(() => readNullifierRecord(Uint8Array.from([...record, 0, 0]), nullifier)).toThrow(/got 35/);
    expect(() => readNullifierRecord(record, nullifier.subarray(0, 8))).toThrow(/is 32 bytes/);
  });

  it("read from its 17 cells: the 34 bytes they decode to, the last cell's high byte zero, give the same spend; a 34th byte not zero is refused", () => {
    const record = Uint8Array.from(byHand(nullifier, 3_604_998, 2));
    // The cells a server writes: cell j is bytes 2j (its low 8 bits) and 2j + 1, the last one's high byte zero.
    const cells = Array.from({ length: 17 }, (_, j) => record[2 * j]! | ((record[2 * j + 1] ?? 0) << 8));
    expect(cells[16]! >>> 8).toBe(0);
    // What a wallet gets back from the cells of its answer's row.
    const decoded = Uint8Array.from(cells.flatMap((c) => [c & 0xff, c >>> 8]));
    expect(decoded).toHaveLength(NULLIFIER_RECORD.cellsBytes);
    expect([...decoded.subarray(0, 33)]).toEqual([...record]);
    expect(readNullifierRecord(decoded, nullifier)).toEqual({ height: 3_604_998, transactionIndex: 2 });
    const sameEntry = Uint8Array.from(nullifier, (b, i) => (i === 31 ? b ^ 1 : b));
    expect(readNullifierRecord(decoded, sameEntry)).toBeUndefined();
    const dirty = Uint8Array.from(decoded);
    dirty[33] = 1;
    expect(() => readNullifierRecord(dirty, nullifier)).toThrow(/past its 33 are zero/);
    expect(() => readNullifierRecord(dirty, sameEntry)).toThrow(/past its 33 are zero/);
  });
});

describe("calls and setups", () => {
  it("sends ⌈32 / N⌉ requests to each table: 32, 16, 11, 7 for N = 1, 2, 3, 5", () => {
    const base = shieldedMainnet();
    const got = [1, 2, 3, 5].map((tables) => callOf(patched(base, { names: { commitments: { tables } } }), "commitments"));
    expect(got).toEqual([
      { tables: 1, requestsPerTable: 32, requests: 32 },
      { tables: 2, requestsPerTable: 16, requests: 32 },
      { tables: 3, requestsPerTable: 11, requests: 33 },
      { tables: 5, requestsPerTable: 7, requests: 35 },
    ]);
    expect(got.map((c) => c.requestsPerTable)).toEqual([1, 2, 3, 5].map((n) => requestsPerTable(base.profile, n)));
  });

  it("identifies table k's setup by the profile, the rows, and a seed and snapshot of 32 zero bytes", () => {
    const m = shielded50Million();
    const zeros = new Uint8Array(SETUP_SEED_BYTES);
    for (const k of [0, 1, 2]) expect(setupInputs(m, "commitments", k)).toEqual({ profile: m.profile, rows: 20480, seed: zeros, snapshot: zeros });
    expect(setupInputs(m, "paths", 1).rows).toBe(24_576);
    expect(() => setupInputs(m, "commitments", 3)).toThrow(/no table 3/);
    // Each call gives its own bytes: a caller that writes into one does not change the next.
    setupInputs(m, "paths", 0).seed[0] = 1;
    expect(setupInputs(m, "paths", 0).seed).toEqual(zeros);
  });
});

describe("files", () => {
  it("gives each file's entries and bytes: the group-roots files hold the full groups", () => {
    const s = shieldedMainnet();
    const d = dustMainnet();
    expect([fileEntries(s, "commitments"), fileLength(s, "commitments")]).toEqual([38053, 1_369_908]);
    expect([fileEntries(s, "nullifiers"), fileLength(s, "nullifiers")]).toEqual([38053, 266_371]);
    expect([fileEntries(s, "paths"), fileLength(s, "paths")]).toEqual([148, 4736]);
    expect([fileEntries(d, "paths"), fileLength(d, "paths")]).toEqual([3646, 116_672]);
    expect([fileEntries(d, "first-coins"), fileLength(d, "first-coins")]).toEqual([10410, 41_640]);
    expect([fileEntries(d, "first-coins-changes"), fileLength(d, "first-coins-changes")]).toEqual([1240, 9920]);
    expect([fileEntries(d, "generation-paths"), fileLength(d, "generation-paths")]).toEqual([40, 1280]);
    expect(fileEntries(d, "date-map")).toBe(19);
    expect(() => fileLength(d, "spends")).toThrow(/no fixed size/);
    expect(() => fileLength(s, "date-map")).toThrow(/no fixed size/);
  });

  it("gives entry i of a fixed-size file as bytes [i × fileBytes, (i + 1) × fileBytes)", () => {
    const s = shieldedMainnet();
    expect(entryRange(s, "commitments", 30000)).toEqual([1_080_000, 1_080_036]);
    expect(entryRange(s, "paths", 147)).toEqual([4704, 4736]);
    expect(entryRange(s, "nullifiers", 38052)).toEqual([266_364, 266_371]);
    expect(() => entryRange(s, "nullifiers", 38053)).toThrow(/has 38053 entries/);
    expect(() => entryRange(s, "paths", 148)).toThrow(/has 148 entries at height 3605000, no entry 148/);
    expect(() => entryRange(dustMainnet(), "spends", 0)).toThrow(/no fixed size/);
  });

  it("reads the nullifier file from a position to the end, 7 bytes an entry", () => {
    const s = shieldedMainnet();
    expect([entryRange(s, "nullifiers", 30_000)[0], fileLength(s, "nullifiers")]).toEqual([210_000, 266_371]);
    expect(entryRange(s, "nullifiers", 0)).toEqual([0, 7]);
  });

  it("gives the Dust spend file's chunks: Mainnet's 923,157 spends in 226 chunks, 1,557 in the open one, an index of 1,808 bytes", () => {
    const d = dustMainnet();
    expect(spendChunks(d)).toEqual({ entries: 923_157, chunks: 226, fullChunks: 225, openEntries: 1557, indexBytes: 1808 });
    expect(spendEntry(d, 923_156)).toEqual({ entry: 923_156, chunk: 225, indexBytes: [1800, 1808], skip: 1556 });
    expect(spendEntry(d, 4096)).toEqual({ entry: 4096, chunk: 1, indexBytes: [8, 16], skip: 0 });
    expect(spendEntry(d, 0)).toEqual({ entry: 0, chunk: 0, indexBytes: [0, 8], skip: 0 });
    expect(() => spendEntry(d, 923_157)).toThrow(/has 923157 entries/);
    expect(spendChunks(patched(d, { names: { spends: { entries: 8192 } } }))).toEqual({ entries: 8192, chunks: 2, fullChunks: 2, openEntries: 0, indexBytes: 16 });
  });

  it("gives the groups of each tree, and the open one when a group is filling", () => {
    expect(groupsOf(shieldedMainnet(), "paths")).toEqual({ treeSize: 38053, groups: 149, fullGroups: 148, openGroup: 148 });
    expect(groupsOf(dustMainnet(), "generation-paths")).toEqual({ treeSize: 10410, groups: 41, fullGroups: 40, openGroup: 40 });
    const full = patched(shieldedMainnet(), { names: { commitments: { entries: 38144 } } });
    expect(groupsOf(full, "paths")).toEqual({ treeSize: 38144, groups: 149, fullGroups: 149, openGroup: undefined });
    expect(pathOf(full, "paths", 38143)).toMatchObject({ group: 148, open: false, fileEntries: 149, openGroup: undefined });
  });
});

describe("where a wallet of a known date starts", () => {
  const t0 = 1_762_462_260;
  const pairs = [
    [0, 0],
    [100, 5],
    [200, 7],
  ] as const;

  it("sums the pairs up to day ⌊(date − T0) / 86,400⌋, kept within the map, with no step back", () => {
    expect(dateStart(t0, pairs, t0, 0)).toEqual({ day: 0, positions: [0, 0] });
    expect(dateStart(t0, pairs, t0 + 86_399, 0)).toEqual({ day: 0, positions: [0, 0] });
    expect(dateStart(t0, pairs, t0 + 86_400, 0)).toEqual({ day: 1, positions: [100, 5] });
    expect(dateStart(t0, pairs, t0 + 2 * 86_400 + 5, 0)).toEqual({ day: 2, positions: [300, 12] });
    expect(dateStart(t0, pairs, t0 + 400 * 86_400, 0)).toEqual({ day: 2, positions: [300, 12] });
    expect(dateStart(t0, pairs, t0 - 10 * 86_400, 0)).toEqual({ day: 0, positions: [0, 0] });
  });

  it("starts the given number of days before the date's day, never before day 0", () => {
    expect(dateStart(t0, pairs, t0 + 2 * 86_400 + 5, 1)).toEqual({ day: 1, positions: [100, 5] });
    expect(dateStart(t0, pairs, t0 + 2 * 86_400 + 5, 2)).toEqual({ day: 0, positions: [0, 0] });
    expect(dateStart(t0, pairs, t0 + 2 * 86_400 + 5, 30)).toEqual({ day: 0, positions: [0, 0] });
    // A date past the map's last day starts from that day, then steps back.
    expect(dateStart(t0, pairs, t0 + 400 * 86_400, 1)).toEqual({ day: 1, positions: [100, 5] });
  });

  it("draws nothing itself: the step back is the caller's, so the same inputs give the same start", () => {
    const random = vi.spyOn(Math, "random");
    const values = vi.spyOn(globalThis.crypto, "getRandomValues");
    try {
      const first = dateStart(t0, pairs, t0 + 2 * 86_400, 1);
      for (let i = 0; i < 20; i++) expect(dateStart(t0, pairs, t0 + 2 * 86_400, 1)).toEqual(first);
      expect(random).not.toHaveBeenCalled();
      expect(values).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
      values.mockRestore();
    }
  });

  it("gives the start for a map with no pair, and refuses values that are not counts", () => {
    expect(dateStart(t0, [], t0 + 86_400, 3)).toEqual({ day: 0, positions: [0, 0] });
    expect(() => dateStart(-1, pairs, t0, 0)).toThrow(/T0/);
    expect(() => dateStart(t0, [[0.5, 0]], t0, 0)).toThrow(/a pair's value/);
    expect(() => dateStart(t0, pairs, t0, -1)).toThrow(/a step back in days/);
    expect(() => dateStart(t0, pairs, t0, 1.5)).toThrow(/a step back in days/);
  });
});

describe("generated manifests (fixed seed)", () => {
  it("every record counted in table k has its place in the blocks holding records of table k; the counts sum to the records", () => {
    const rng = seeded(0x1616);
    // The nullifier name's counts and layouts come from their own generator, so the other names' cases stay as they were.
    const nullifierRng = seeded(0x1617);
    const shielded = shieldedMainnet();
    const dust = dustMainnet();
    /** A shape of N tables for `records`, N at least the fewest plus 0 to 2, with 0 to 2 more units than served. */
    const layout = (recordBytes: number, records: number, r = rng) => {
      const fewest = tablesFor(shielded.profile, recordBytes, records).tables;
      const a = tablesAtLeast(shielded.profile, recordBytes, records, fewest + r.int(0, 2));
      const unit = recordBytes === 8192 ? 4096 : 2048;
      const widest = Math.min(shielded.profile.maxCells / a.rows, maxColsFor(shielded.profile, recordGeometry(shielded.profile, recordBytes)));
      const cols = Math.min(a.cols + r.int(0, 2) * unit, Math.floor(widest / unit) * unit);
      return { tables: a.tables, rows: a.rows, cols };
    };
    let splitNullifiers = 0;
    for (let i = 0; i < 200; i++) {
      const outputs = rng.int(0, 60_000_000);
      const coins = rng.int(0, 30_000_000);
      // Up to two splits of the nullifier table: one table holds 62,914,560 records of 33 bytes.
      const spends = nullifierRng.int(0, 130_000_000);
      const nullifiers = { entries: spends, ...layout(33, spends, nullifierRng) };
      if (nullifiers.tables > 1) splitNullifiers++;
      const s = patched(shielded, {
        names: {
          commitments: { entries: outputs, ...layout(98, outputs) },
          nullifiers,
          paths: layout(8192, Math.ceil(outputs / 256)),
        },
      });
      const fc = layout(64, coins);
      const gp = layout(8192, Math.ceil(coins / 256));
      const changed = (l: { tables: number; cols: number }) => Array.from({ length: l.tables }, () => Array<number>(l.cols / 2048).fill(1));
      const d = patched(dust, {
        names: {
          "first-coins": { entries: coins, ...fc, changed: changed(fc) },
          "generation-paths": { ...gp, changed: changed(gp) },
        },
      });
      for (const [m, name] of [
        [s, "commitments"],
        [s, "nullifiers"],
        [s, "paths"],
        [d, "first-coins"],
        [d, "generation-paths"],
      ] as const) {
        const t = tablesOf(m, name);
        let sum = 0;
        for (let k = 0; k < t.tables; k++) {
          const r = recordsIn(m, name, k);
          sum += r;
          const blocks = blocksHolding(m, name, k);
          expect(blocks).toBe(Math.ceil(r / t.recordsPerBlock) * t.geometry.blocksPerRecord);
          expect(blocks).toBeLessThanOrEqual(t.cols / m.profile.ring);
          if (r === 0) continue;
          for (const index of [0, r - 1, (name === "nullifiers" ? nullifierRng : rng).int(0, r - 1)]) {
            const at = placeKey(m, name, index * t.tables + k);
            expect(at.table).toBe(k);
            expect(at.lastBlock).toBeLessThan(blocks);
            expect(at.lastColumn).toBeLessThan(t.cols);
          }
        }
        expect(sum).toBe(t.records);
      }
    }
    expect(splitNullifiers).toBeGreaterThan(50);
  });
});
