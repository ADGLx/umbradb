import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_GENERATION_ROWS } from "../../../src/features/mod-dust-generation-paths/rows.js";
import type { RowRead } from "../../../src/private-sync/tables/module/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { NO_READ } from "../../private-sync/tables/module/paths/stand-in-rows.js";
import { ROWS_BACKENDS, type RowsDatabase } from "../../private-sync/tables/module/paths/databases.js";
import { type GenerationChain, generationChain } from "./generation-chain.js";

/**
 * `mod-dust-generation-paths`' stored rows, on both backends, in the tables the core modules' own migrations make: the
 * generation tree's size and root after each block, the leaves a block range appended (first coins) and rewrote
 * (updates) in chain order, and the leaves of a range of indexes as at a height, each its latest update's at or below it;
 * all equal to the chain's own, and nothing of an earlier era read.
 */

let chain: GenerationChain;
beforeAll(() => {
  chain = generationChain("generation paths rows");
}, 120_000);

const leaves = (got: readonly { height?: number; position: number; value: Uint8Array }[]) => got.map((l) => [l.height, l.position, hex(l.value)]);

describe.each(ROWS_BACKENDS)("mod-dust-generation-paths' stored rows on $name", (backend) => {
  let db: RowsDatabase;
  beforeAll(async () => {
    await backend.start();
    db = await backend.database(chain);
    await db.write(chain);
  }, 120_000);
  afterAll(async () => {
    await db?.close();
    await backend.stop();
  }, 60_000);

  const read = <T>(body: (r: RowRead) => Promise<T>): Promise<T> => db.reads.read(body);

  it("give the tree's size and root at every height, and refuse a height with no state", async () => {
    for (let h = chain.first; h <= chain.head; h++) {
      const got = await read((r) => STORED_GENERATION_ROWS.tree(r, h));
      const want = await chain.tree(NO_READ, h);
      expect([got.size, hex(got.root)], `at ${h}`).toEqual([want.size, hex(want.root)]);
    }
    await expect(read((r) => STORED_GENERATION_ROWS.tree(r, chain.head + 1))).rejects.toThrow(/tree at height 14: above the committed height, 13/);
  });

  it("give each block's appended and rewritten leaves in chain order, and those of the whole era", async () => {
    for (const [from, to] of [...Array.from({ length: chain.head - chain.first + 1 }, (_, i) => [chain.first + i, chain.first + i]), [chain.first, chain.head], [0, chain.head]] as const) {
      for (const kind of ["appended", "rewritten"] as const) {
        const got = await read((r) => STORED_GENERATION_ROWS[kind](r, from, to));
        expect(leaves(got), `${kind} of ${from} to ${to}`).toEqual(leaves(await chain[kind](NO_READ, Math.max(from, chain.first), to)));
      }
    }
    expect((await read((r) => STORED_GENERATION_ROWS.rewritten(r, 12, 12))).map((l) => l.position)).toEqual([10, 10]);
  });

  it("give the leaves of a range as at a height, each its latest update's at or below it, by index", async () => {
    for (const [h, first, end] of [
      [5, 0, 370],
      [6, 0, 10],
      [7, 128, 256],
      [8, 256, 700],
      [9, 290, 310],
      [11, 600, 702],
      [12, 0, 702],
      [13, 690, 702],
    ] as const) {
      const range = { first, end, height: h, low: chain.first };
      const got = await read((r) => STORED_GENERATION_ROWS.values(r, range));
      expect(got.map((v) => [v.position, hex(v.value)]), `[${first}, ${end}) at ${h}`).toEqual(
        Array.from({ length: Math.min(end, chain.size(h)) - first }, (_, i) => [first + i, hex(chain.leafAt(first + i, h))]),
      );
    }
    expect(await read((r) => STORED_GENERATION_ROWS.values(r, { first: 5, end: 5, height: 9, low: chain.first }))).toEqual([]);
  });
});
