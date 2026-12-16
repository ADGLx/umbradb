import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LedgerTree, treeAt } from "../../src/backbone/core-ledger-state/sql.js";
import type { Database } from "../../src/db/api.js";
import { BACKENDS } from "../db/backends.js";
import { ledgerStateSchema, type LedgerStateCover, STATE_ROW_SQL, STORED_HEIGHT, TreeRows } from "./ledger-state-rows.js";

/**
 * `treeAt`, the one read of a tree's size and root at a height over rows stored where the tree changes, on PostgreSQL
 * and PGlite:
 * - at each height it gives the tree's last row at or below it, with that row's height (`since`);
 * - it refuses a height above the committed height the read sees (and any height before the first block commits), a
 *   height that no configuration entry providing the trees covers (below its start, above its stop), and a height
 *   with no row at or below it.
 */

const root = (n: number) => Uint8Array.of(n);

/**
 * A database whose `core-ledger-state` entry covers `cover`, with states at `from`..`to` and these changes: the zswap
 * tree 0 at `from`, 3 at 5, 4 at 7; the Dust trees 0 at `from`.
 */
async function stored(backend: (typeof BACKENDS)[number], cover: LedgerStateCover, from: number, to: number): Promise<Database> {
  const { db } = await backend.database(ledgerStateSchema(cover), STORED_HEIGHT);
  const trees = new TreeRows();
  const zswap: Record<number, number> = { [from]: 0, 5: 3, 7: 4 };
  await db.transaction(async (tx) => {
    for (let h = from; h <= to; h++) {
      const key = new Uint8Array(32).fill(h);
      await tx.execute(STATE_ROW_SQL, [h, key, key]);
      const size = zswap[h];
      const statements = trees.at(h, {
        ...(size === undefined ? {} : { zswap: { firstFree: size, root: root(size) } }),
        "dust-commitment": { firstFree: 0, root: root(0) },
        "dust-generation": { firstFree: 0, root: root(0) },
      });
      for (const [sql, params] of statements) await tx.execute(sql, params);
    }
  });
  return db;
}

const at = (db: Database, tree: LedgerTree, height: number) =>
  db.read(async (read) => {
    const value = await treeAt(read, tree, BigInt(height));
    return [Number(value.since), Number(value.firstFree), Buffer.from(value.root).toString("hex")];
  });

describe.each(BACKENDS)("treeAt on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("gives each height the tree's last row at or below it, with that row's height", async () => {
    const db = await stored(backend, { start: 2 }, 2, 8);
    try {
      const sizes: unknown[] = [];
      for (let h = 2; h <= 8; h++) sizes.push(await at(db, "zswap", h));
      expect(sizes).toEqual([[2, 0, "00"], [2, 0, "00"], [2, 0, "00"], [5, 3, "03"], [5, 3, "03"], [7, 4, "04"], [7, 4, "04"]]);
      expect(await at(db, "dust-commitment", 8)).toEqual([2, 0, "00"]);
      expect(await at(db, "dust-generation", 5)).toEqual([2, 0, "00"]);
      // One row a change: three zswap rows, one of each Dust tree.
      const counts = await db.read((read) =>
        read.query(`SELECT (SELECT count(*) FROM core_ledger_state.zswap_tree)::int AS z, (SELECT count(*) FROM core_ledger_state.dust_commitment_tree)::int AS c,
          (SELECT count(*) FROM core_ledger_state.dust_generation_tree)::int AS g`),
      );
      expect(counts).toEqual([{ z: 3, c: 1, g: 1 }]);
    } finally {
      await db.close();
    }
  });

  it("refuses a height above the committed height, and every height before the first block commits", async () => {
    const db = await stored(backend, { start: 2 }, 2, 8);
    try {
      await expect(at(db, "zswap", 9)).rejects.toThrow("core_ledger_state.zswap_tree at height 9: above the committed height, 8");
      await expect(at(db, "dust-generation", 100)).rejects.toThrow("core_ledger_state.dust_generation_tree at height 100: above the committed height, 8");
    } finally {
      await db.close();
    }
    const { db: empty } = await backend.database(ledgerStateSchema(), STORED_HEIGHT);
    try {
      await expect(at(empty, "zswap", 0)).rejects.toThrow("core_ledger_state.zswap_tree at height 0: above the committed height, none yet");
    } finally {
      await empty.close();
    }
  });

  it("refuses a height no configuration entry providing the trees covers: below its start, above its stop", async () => {
    // Rows stored at 2..10 with the entry stopped at 8: what the tables hold above the stop is not the entry's.
    const db = await stored(backend, { start: 3, stop: 8 }, 2, 10);
    try {
      expect(await at(db, "zswap", 3)).toEqual([2, 0, "00"]);
      expect(await at(db, "zswap", 8)).toEqual([7, 4, "04"]);
      for (const h of [2, 9, 10]) {
        await expect(at(db, "zswap", h), `${h}`).rejects.toThrow(
          `core_ledger_state.zswap_tree at height ${h}: no configuration entry that provides ledger-state covers the height`,
        );
      }
    } finally {
      await db.close();
    }
  });

  it("refuses a height with no row at or below it", async () => {
    const db = await stored(backend, {}, 2, 8);
    try {
      await expect(at(db, "zswap", 1)).rejects.toThrow("core_ledger_state.zswap_tree holds no row at or below 1");
    } finally {
      await db.close();
    }
  });
});
