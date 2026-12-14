import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_DUST_COMMITMENT_ROWS } from "../../../src/features/mod-dust-paths/rows.js";
import { PathsBuilder } from "../../../src/private-sync/tables/module/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { ROWS_BACKENDS, type RowsDatabase } from "../../private-sync/tables/module/paths/databases.js";
import { type DustChain, ledgerHash, testChain } from "./dust-chain.js";

/**
 * `mod-dust-paths`' stored rows, on both backends, in the tables the core modules' own migrations make: the tree's size
 * and root after a block, and the commitments of a height range from the first coins' and the spends' tables, merged in
 * position order; a position held twice or missing; and the source of the table, which reads nothing below the era.
 */

const rows = STORED_DUST_COMMITMENT_ROWS;
let chain: DustChain;
beforeAll(() => {
  chain = testChain("dust paths rows");
}, 120_000);

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});

describe.each(ROWS_BACKENDS)("mod-dust-paths' stored rows on $name", (backend) => {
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

  const read = <T>(body: Parameters<RowsDatabase["reads"]["read"]>[0]): Promise<T> => db.reads.read(body) as Promise<T>;

  it("gives the tree's size and the ledger's root after each block of the era", async () => {
    for (let h = chain.first; h <= chain.head; h++) {
      const tree = await read<{ size: number; root: Uint8Array }>((r) => rows.tree(r, h));
      expect([tree.size, hex(tree.root)], `at ${h}`).toEqual([chain.sizes[h], hex(chain.roots[h]!)]);
    }
    await expect(read((r) => rows.tree(r, chain.head + 1))).rejects.toThrow(/tree at height 14: above the committed height, 13/);
  });

  it("gives a block's commitments from both tables in position order: both kinds, only spends, only first coins, none", async () => {
    const outputsOf = async (from: number, to: number) => read<{ height: number; position: number; commitment: Uint8Array }[]>((r) => rows.outputs(r, from, to));
    const expected = (from: number, to: number) => {
      const out: { height: number; position: number; commitment: string }[] = [];
      for (let h = from; h <= to; h++) for (let p = chain.firstOf(h); p < chain.sizes[h]!; p++) out.push({ height: h, position: p, commitment: hex(chain.coins[p]!.commitment) });
      return out;
    };
    const plain = (list: { height: number; position: number; commitment: Uint8Array }[]) => list.map((o) => ({ ...o, commitment: hex(o.commitment) }));
    // Block 4: spends then first coins; 7: a wallet's spend and others'; 8: first coins only; 5: none; 3 to 13 whole.
    for (const [from, to] of [[4, 4], [7, 7], [8, 8], [5, 5], [3, 13]] as const) expect(plain(await outputsOf(from, to)), `${from} to ${to}`).toEqual(expected(from, to));
    expect(chain.spendRows.filter((r) => r.height === 7).length).toBe(11);
    expect(await outputsOf(9, 8)).toEqual([]);
  });

  it("throws on a position held by two rows; a missing position stops the builder's block", async () => {
    // Below the era: the stray rows at height 2 hold positions 0 and 1, which the era's first block holds too.
    await expect(read((r) => rows.outputs(r, 2, 3))).rejects.toThrow(/position 0 is held by two stored rows, at heights 2 and 3/);
    // The database is not used after this test: position 300 (a first coin of block 8) removed.
    await db.run("DELETE FROM core_dust_generations.first_coins WHERE height = 8 AND commitment_index = 300");
    const builder = new PathsBuilder({ id: "mod-dust-paths", name: "paths", hash: () => ledgerHash, rows, leaves: true });
    const f = tempFolder();
    folders.push(f);
    const reads = db.reads;
    await reads.read((r) => builder.start({ module: "mod-dust", height: 7, first: chain.first, genesis: "00".repeat(32), read: r, reads, folder: f.path, windowHeights: 20 }));
    await expect(reads.read((r) => builder.block({ height: 8, read: r }))).rejects.toThrow(/block 8 has an output at position 301, where the tree's next position is 300/);
    await builder.close();
  });
});
