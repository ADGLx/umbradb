import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { OutputsBuilder } from "../../../src/features/mod-shielded-outputs/builder.js";
import { outputSource } from "../../../src/features/mod-shielded-outputs/source.js";
import type { RecordSource } from "../../../src/private-sync/tables/follow/index.js";
import type { RowRead } from "../../../src/private-sync/tables/module/index.js";
import { BACKENDS, type TestDatabase } from "../../db/backends.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { LEDGER_TABLES_SQL } from "../mod-shielded-commitments/stored-rows.js";
import { countedReads, StoredOutputs } from "./stored-outputs.js";
import { STORED_HEIGHT } from "../../backbone/ledger-state-rows.js";

/**
 * The source of the table of `commitments` and the builder of `mod-shielded-outputs` over stored rows, on both
 * backends: the count after each height, ranges at a block's edges, inside one block and over blocks without outputs,
 * at a height below the latest, in pieces, each piece one short read whose statements are counted; a gap in the tree
 * positions refused; and each block's records, none for a block without outputs.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Every item a source gives for [first, end) at `height`, and the pieces' sizes. */
async function readAll(source: RecordSource, height: number, first: number, end: number): Promise<{ items: Uint8Array[]; pieces: number[] }> {
  const items: Uint8Array[] = [];
  const pieces: number[] = [];
  for await (const piece of source.read(height, first, end)) {
    pieces.push(piece.length);
    items.push(...piece);
  }
  return { items, pieces };
}

// Blocks: two outputs, none, none, one, five, none, a block of 40, then blocks of 0 to 5 (60 heights in all).
const COUNTS = [2, 0, 0, 1, 5, 0, 40, ...Array.from({ length: 53 }, (_, i) => (i % 3 === 0 ? 0 : (i % 5) + 1))];

describe.each(BACKENDS)("mod-shielded-outputs' source and builder over stored rows on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const outputs = new StoredOutputs("outputs source", COUNTS);
  const head = outputs.head;
  let database: TestDatabase;
  beforeAll(async () => {
    database = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
    await outputs.write(database.db);
  }, 120_000);
  afterAll(() => database?.db.close());

  const expectRecords = (items: readonly Uint8Array[], first: number, what: string): void => {
    expect(items.map(hex), what).toEqual(Array.from({ length: items.length }, (_, i) => hex(outputs.record(first + i))));
  };

  it("counts the tree's size after each height", async () => {
    const source = outputSource(countedReads(database.db));
    for (let h = 0; h <= head; h++) expect(await source.count(h), `height ${h}`).toBe(outputs.sizes[h]);
  });

  it("reads every range of positions in order, in pieces of one short read each", async () => {
    const reads = countedReads(database.db);
    const source = outputSource(reads, { piecePositions: 4 });
    const size = outputs.sizes[head]!;
    // A block's edges: exactly block 4's outputs, from block 3's last into block 4, block 6's 40 inside it, a range over
    // the empty blocks 1 and 2, and everything.
    const [b4, e4] = outputs.positions(4);
    const [b6, e6] = outputs.positions(6);
    for (const [first, end] of [
      [b4, e4],
      [b4 - 1, b4 + 2],
      [b6 + 3, e6 - 5],
      [0, 3],
      [1, 4],
      [0, size],
      [size - 1, size],
      [7, 7],
    ] as const) {
      const before = reads.reads;
      const { items, pieces } = await readAll(source, head, first, end);
      expect(items.length, `[${first}, ${end})`).toBe(end - first);
      expectRecords(items, first, `[${first}, ${end})`);
      expect(pieces.every((n) => n <= 4)).toBe(true);
      // One read for the size, then one a piece.
      expect(reads.reads - before, `[${first}, ${end}): reads`).toBe(end === first ? 0 : 1 + Math.ceil((end - first) / 4));
    }
  });

  it("finds a piece's blocks by a binary search over the heights: two searches of about log2(heights) reads", async () => {
    const reads = countedReads(database.db);
    const source = outputSource(reads, { piecePositions: 1 });
    const size = outputs.sizes[head]!;
    const before = reads.statements;
    await readAll(source, head, size - 1, size);
    // The size, then two searches over [0, head] of at most ⌈log2(head + 1)⌉ reads each, then the outputs' read.
    const search = Math.ceil(Math.log2(head + 1));
    expect(reads.statements - before).toBeLessThanOrEqual(1 + 2 * search + 1);
    expect(reads.statements - before).toBeGreaterThanOrEqual(3);
  });

  it("reads a height below the latest up to its size, and refuses a range past it", async () => {
    const source = outputSource(countedReads(database.db), { piecePositions: 3 });
    const h = 6;
    const size = outputs.sizes[h]!;
    const { items } = await readAll(source, h, 0, size);
    expectRecords(items, 0, `height ${h}`);
    await expect(readAll(source, h, 0, size + 1)).rejects.toThrow(`the tree after height ${h} holds ${size} positions, not ${size + 1}`);
    await expect(readAll(source, h, 3, 2)).rejects.toThrow(/no records \[3, 2\)/);
  });

  it("gives each block's records in position order, none for a block without outputs", async () => {
    const folder = tempFolder();
    try {
      const builder = new OutputsBuilder();
      const started = await database.db.read((read) =>
        builder.start({ module: "mod-shielded", height: 3, first: 0, genesis: "0".repeat(64), read: read as unknown as RowRead, reads: countedReads(database.db), folder: folder.path, windowHeights: 20 }),
      );
      expect(Object.keys(started.files)).toEqual([]);
      expect(Object.keys(started.sources ?? {})).toEqual(["commitments"]);
      expect(started.fields).toBeUndefined();
      // It writes nothing to its folder.
      expect(readdirSync(folder.path)).toEqual([]);
      for (let h = 4; h <= head; h++) {
        const result = await database.db.read((read) => builder.block({ height: h, read: read as unknown as RowRead }));
        const [first, end] = outputs.positions(h);
        if (first === end) {
          expect(result, `block ${h}`).toEqual({});
          continue;
        }
        expect(Object.keys(result)).toEqual(["changes"]);
        expectRecords(result.changes!.commitments!.appended!, first, `block ${h}`);
        expect(result.changes!.commitments!.appended!.length).toBe(end - first);
      }
      // A block given again gives the same records.
      const again = await database.db.read((read) => builder.block({ height: 6, read: read as unknown as RowRead }));
      expectRecords(again.changes!.commitments!.appended!, outputs.positions(6)[0], "block 6 again");
      await builder.close();
      await expect(database.db.read((read) => builder.block({ height: 6, read: read as unknown as RowRead }))).rejects.toThrow(/not started/);
    } finally {
      folder.done();
    }
  });

  it("refuses a gap in the tree positions: in a range read and at the block that holds it", async () => {
    const gapped = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
    try {
      const [first] = outputs.positions(6);
      await outputs.write(gapped.db, 0, head, { skip: first + 10 });
      const source = outputSource(countedReads(gapped.db), { piecePositions: 50 });
      await expect(readAll(source, head, first, first + 20)).rejects.toThrow(`has tree position ${first + 11}, where ${first + 10} comes next`);
      // A piece that ends at the gap misses its last position.
      await expect(readAll(source, head, first + 5, first + 11)).rejects.toThrow(`give 5 of positions [${first + 5}, ${first + 11}), not 6`);
      const builder = new OutputsBuilder();
      await gapped.db.read((read) =>
        builder.start({ module: "mod-shielded", height: 5, first: 0, genesis: "0".repeat(64), read: read as unknown as RowRead, reads: countedReads(gapped.db), folder: "/nonexistent", windowHeights: 20 }),
      );
      await expect(gapped.db.read((read) => builder.block({ height: 6, read: read as unknown as RowRead }))).rejects.toThrow(
        `has tree position ${first + 11}, where ${first + 10} comes next`,
      );
    } finally {
      await gapped.db.close();
    }
  });
});
