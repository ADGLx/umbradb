import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_FIRST_COIN_ROWS } from "../../../src/features/mod-dust-first-coins/rows.js";
import { FirstCoinChain } from "./chain.js";
import { ROWS_BACKENDS } from "./databases.js";

/**
 * The submodule's SQL over the core's own tables (`src/features/mod-dust-first-coins/rows.ts`), on PGlite and
 * PostgreSQL 18: the first coins and updates of a height range in chain order, the count of updates, the generation
 * tree's size, and the records of a range as at a height, bounded below by the era's first block, equal what the
 * chain's stand-in gives. Rows of an earlier era (generation indexes from 0 again) are never read.
 */

/** A chain whose first era began at 0 and whose current era begins at 6: its rows of 0 to 5 are an earlier era's. */
function chainOf(): { readonly chain: FirstCoinChain; readonly old: FirstCoinChain } {
  const old = new FirstCoinChain("first coins rows, earlier era", 0);
  old.grow(6);
  const chain = new FirstCoinChain("first coins rows", 6);
  chain.grow(25);
  chain.add({ coins: 2, spends: [0] }, { coins: 1, spends: [0, 3] });
  return { chain, old };
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)));

for (const backend of ROWS_BACKENDS) {
  describe(`the first-coins submodule's SQL on ${backend.name}`, () => {
    beforeAll(() => backend.start(), 120_000);
    afterAll(() => backend.stop());

    it("gives what the stored rows hold: first coins, updates, counts, tree sizes and records as at a height", async () => {
      const { chain, old } = chainOf();
      const db = await backend.database(chain);
      try {
        // The earlier era's rows at heights 0 to 5, then this era's (no state or tree row twice: the current chain's are
        // the stored ones).
        const earlier = old.storedRows(0).inserts.filter(([sql]) => !sql.includes("core_ledger_state."));
        for (const [sql, params] of earlier) await db.read.query(sql, params.map((v) => (v instanceof Uint8Array ? Buffer.from(v) : typeof v === "bigint" ? v.toString() : v)));
        await db.write(chain);
        const q = db.read.query.bind(db.read);
        const rows = STORED_FIRST_COIN_ROWS;
        for (const [from, to] of [
          [6, 6],
          [6, 15],
          [16, chain.head],
        ] as const) {
          expect(plain(await rows.firstCoins(q, from, to)), `first coins ${from}..${to}`).toEqual(plain(await chain.firstCoins(q, from, to)));
          expect(plain(await rows.updates(q, from, to)), `updates ${from}..${to}`).toEqual(plain(await chain.updates(q, from, to)));
          expect(await rows.updateCount(q, from, to)).toBe(await chain.updateCount(q, from, to));
        }
        for (const h of [6, 20, chain.head]) expect(await rows.treeSize(db.read, h)).toBe(chain.sizes[h]);
        await expect(rows.treeSize(db.read, chain.head + 1)).rejects.toThrow(/above the committed height/);
        for (const height of [chain.head - 2, chain.head - 1, chain.head]) {
          const count = chain.count(height);
          for (const [first, end] of [
            [0, count],
            [0, 4],
            [2, count],
          ] as const) {
            const got = await rows.records(q, chain.era, height, first, end);
            expect(plain(got), `records [${first}, ${end}) at ${height}`).toEqual(plain(await chain.records(q, chain.era, height, first, end)));
          }
        }
        // Record 0 of this era: unspent until its update, spent after; the earlier era's index 0 is not read.
        const [zero] = await rows.records(q, chain.era, chain.head, 0, 1);
        expect(zero!.values.spentTime).toBe(chain.spentAt(0, chain.head));
        expect(Buffer.from(zero!.values.initialNonce).toString("hex")).toBe(Buffer.from(chain.coins[0]!.initialNonce).toString("hex"));
      } finally {
        await db.close();
      }
    }, 120_000);
  });
}
