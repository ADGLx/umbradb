import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  allocationFor,
  answerBytes,
  blocksHoldingRecords,
  callSize,
  cellsBytes,
  columnBlocks,
  fullGroups,
  groupCount,
  groupOf,
  IPIR_SP_1,
  isOpenGroup,
  masksBytes,
  memoryBytes,
  mostRecordsPerTable,
  namedTable,
  placeRecord,
  recordGeometry,
  recordsInTable,
  recordsPerBlock,
  requestBytes,
  requestsPerTable,
  tablesFor,
} from "../../../src/private-sync/tables/index.js";

/** The client vectors of the table layout, read as a client developer reads them. */
const VECTORS = new URL("../vectors/table-layout/", import.meta.url);
const read = (name: string): any => JSON.parse(readFileSync(new URL(name, VECTORS), "utf8"));
const p = IPIR_SP_1;

describe("the table-layout vectors", () => {
  it("sizes.json: the profile, and every byte length of each shape and call", () => {
    const v = read("sizes.json");
    expect(v.profile).toEqual({ ...p });
    expect(v.shapes.length).toBeGreaterThan(10);
    for (const s of v.shapes) {
      const shape = { rows: s.rows, cols: s.cols };
      expect({
        rows: s.rows,
        cols: s.cols,
        requestBytes: requestBytes(p, s.rows),
        answerBytes: answerBytes(p, s.cols),
        columnBlocks: columnBlocks(p, s.cols),
        masksBytes: masksBytes(p, s.cols),
        cellsBytes: cellsBytes(p, shape),
        memoryBytes: memoryBytes(p, shape),
      }).toEqual(s);
    }
    for (const c of v.calls) {
      expect({ rows: c.rows, cols: c.cols, tables: c.tables, ...callSize(p, { rows: c.rows, cols: c.cols }, c.tables) }).toEqual(c);
    }
  });

  it("shapes.json: the shape rule, balanced tables and the allocations of the six names today", () => {
    const v = read("shapes.json");
    for (const r of v.records) expect({ recordBytes: r.recordBytes, records: r.records, ...tablesFor(p, r.recordBytes, r.records) }).toEqual(r);
    expect(v.records.some((r: any) => r.recordBytes === namedTable("mod-shielded", "nullifiers").recordBytes)).toBe(true);
    for (const b of v.builds) {
      const t = namedTable(b.module, b.name);
      expect(t.recordBytes).toBe(b.recordBytes);
      expect(t.defaultChunk).toBe(b.chunk);
      const at = { entries: b.entries, chunk: b.chunk };
      expect({ module: b.module, name: b.name, recordBytes: b.recordBytes, ...at, ...allocationFor(p, t.recordBytes, at) }).toEqual(b);
    }
  });

  it("placement.json: places, records per table, blocks, requests and groups", () => {
    const v = read("placement.json");
    for (const r of v.records) {
      expect({ recordBytes: r.recordBytes, rows: r.rows, tables: r.tables, ...placeRecord(p, r.recordBytes, r, r.key) }).toEqual(r);
    }
    for (const r of v.recordsInTable) {
      expect(r.records).toEqual(Array.from({ length: r.tables }, (_, k) => recordsInTable(r.entries, r.tables, k)));
    }
    for (const b of v.blocksHoldingRecords) expect(blocksHoldingRecords(p, b.recordBytes, b, b.records)).toBe(b.blocks);
    for (const r of v.requestsPerTable) expect(requestsPerTable(p, r.tables)).toBe(r.requests);
    for (const g of v.groups) expect(groupOf(g.position)).toEqual(g);
    for (const t of v.trees) expect({ treeSize: t.treeSize, groups: groupCount(t.treeSize), fullGroups: fullGroups(t.treeSize) }).toEqual(t);
  });

  it("examples.json, example 1: Mainnet, one table, the output at position 30,000", () => {
    const { commitments: c, paths } = read("examples.json").examples[0];
    const g = recordGeometry(p, c.recordBytes);
    const a = tablesFor(p, c.recordBytes, c.entries);
    const at = placeRecord(p, c.recordBytes, a, c.key);
    expect({
      ...a,
      cellsPerRecord: g.cellsPerRecord,
      blocksPerRecord: g.blocksPerRecord,
      recordsPerRow: g.recordsPerRow,
      recordsPerBlock: recordsPerBlock(g, a.rows),
      table: at.table,
      index: at.index,
      unit: at.unit,
      row: at.row,
      slot: at.slot,
      columns: [at.firstColumn, at.lastColumn],
      blocks: [at.firstBlock, at.lastBlock],
      requestsPerTable: requestsPerTable(p, a.tables),
    }).toEqual(c.expect);

    const group = groupOf(paths.position);
    const pg = recordGeometry(p, paths.recordBytes);
    const pa = tablesFor(p, paths.recordBytes, groupCount(paths.treeSize));
    const pat = placeRecord(p, paths.recordBytes, pa, group.group);
    expect({
      group: group.group,
      offset: group.offset,
      groups: groupCount(paths.treeSize),
      fullGroups: fullGroups(paths.treeSize),
      openGroup: groupCount(paths.treeSize) - 1,
      ...pa,
      cellsPerRecord: pg.cellsPerRecord,
      blocksPerRecord: pg.blocksPerRecord,
      unit: pat.unit,
      row: pat.row,
      blocks: [pat.firstBlock, pat.lastBlock],
    }).toEqual(paths.expect);
    expect(isOpenGroup(paths.expect.openGroup, paths.treeSize)).toBe(true);
  });

  it("examples.json, example 2: 50 million outputs, three tables, the output at position 49,999,999; two group tables", () => {
    const { commitments: c, paths } = read("examples.json").examples[1];
    const g = recordGeometry(p, c.recordBytes);
    const a = tablesFor(p, c.recordBytes, c.entries);
    const at = placeRecord(p, c.recordBytes, a, c.key);
    const perTable = Array.from({ length: a.tables }, (_, k) => blocksHoldingRecords(p, c.recordBytes, a, recordsInTable(c.entries, a.tables, k)));
    expect({
      cellsOneTable: c.entries * g.cellsPerRecord,
      ...a,
      blocksPerTable: a.cols / p.ring,
      recordsPerBlock: recordsPerBlock(g, a.rows),
      table: at.table,
      index: at.index,
      unit: at.unit,
      indexInBlock: at.row * g.recordsPerRow + at.slot,
      row: at.row,
      slot: at.slot,
      columns: [at.firstColumn, at.lastColumn],
      requestsPerTable: requestsPerTable(p, a.tables),
      requests: callSize(p, a, a.tables).requests,
      maskBlocks: perTable.reduce((x, y) => x + y, 0),
    }).toEqual(c.expect);

    const group = groupOf(paths.position);
    const pa = tablesFor(p, paths.recordBytes, groupCount(paths.treeSize));
    const pat = placeRecord(p, paths.recordBytes, pa, group.group);
    expect({
      group: group.group,
      open: isOpenGroup(group.group, paths.treeSize),
      ...pa,
      table: pat.table,
      index: pat.index,
      unit: pat.unit,
      row: pat.row,
      blocks: [pat.firstBlock, pat.lastBlock],
    }).toEqual(paths.expect);
  });

  it("examples.json, example 3: 50 million outputs, one table, where the nullifier at entry 49,999,999 was spent", () => {
    const { nullifiers: n } = read("examples.json").examples[2];
    expect(n.recordBytes).toBe(namedTable("mod-shielded", "nullifiers").recordBytes);
    const g = recordGeometry(p, n.recordBytes);
    const a = tablesFor(p, n.recordBytes, n.entries);
    const at = placeRecord(p, n.recordBytes, a, n.key);
    expect({
      entryBytes: [n.key * n.fileBytes, (n.key + 1) * n.fileBytes],
      ...a,
      mostPerTable: mostRecordsPerTable(p, n.recordBytes),
      cellsPerRecord: g.cellsPerRecord,
      recordsPerRow: g.recordsPerRow,
      recordsPerBlock: recordsPerBlock(g, a.rows),
      table: at.table,
      index: at.index,
      unit: at.unit,
      indexInBlock: at.row * g.recordsPerRow + at.slot,
      row: at.row,
      slot: at.slot,
      columns: [at.firstColumn, at.lastColumn],
      requestsPerTable: requestsPerTable(p, a.tables),
      maskBlocks: blocksHoldingRecords(p, n.recordBytes, a, recordsInTable(n.entries, a.tables, 0)),
    }).toEqual(n.expect);
  });

  it("examples.json, example 4: Dust on Mainnet, the first coin at map index 9,876", () => {
    const { firstCoins: f, paths, generationPaths: gp } = read("examples.json").examples[3];
    const g = recordGeometry(p, f.recordBytes);
    const a = tablesFor(p, f.recordBytes, f.entries);
    const at = placeRecord(p, f.recordBytes, a, f.key);
    expect({
      ...a,
      cellsPerRecord: g.cellsPerRecord,
      recordsPerRow: g.recordsPerRow,
      recordsPerBlock: recordsPerBlock(g, a.rows),
      unit: at.unit,
      row: at.row,
      slot: at.slot,
      columns: [at.firstColumn, at.lastColumn],
    }).toEqual(f.expect);

    // The Dust commitment groups at the allocation of today's groups.
    const { capacity: _capacity, ...pa } = allocationFor(p, paths.recordBytes, { entries: paths.groupsToday, chunk: paths.chunk });
    const group = groupOf(paths.position);
    const pat = placeRecord(p, paths.recordBytes, pa, group.group);
    expect({
      ...pa,
      group: group.group,
      offset: group.offset,
      bytes: [group.firstByte, group.lastByte],
      unit: pat.unit,
      row: pat.row,
      blocks: [pat.firstBlock, pat.lastBlock],
    }).toEqual(paths.expect);

    const gen = groupOf(gp.position);
    const ga = tablesFor(p, gp.recordBytes, groupCount(gp.treeSize));
    const gat = placeRecord(p, gp.recordBytes, ga, gen.group);
    expect({ ...ga, group: gen.group, row: gat.row, blocks: [gat.firstBlock, gat.lastBlock] }).toEqual(gp.expect);
  });
});
