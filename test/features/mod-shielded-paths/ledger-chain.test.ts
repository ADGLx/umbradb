import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_ZSWAP_ROWS } from "../../../src/features/mod-shielded-paths/rows.js";
import { GROUP_SIZE, GroupedTree, merklePath } from "../../../src/private-sync/merkle/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { ROWS_BACKENDS, type RowsDatabase } from "./databases.js";
import { LedgerChain, ledgerHash } from "./ledger-chain.js";

/**
 * The tests' ledger chain and its stored rows: the Merkle library's tree of its commitments has the ledger's root at
 * every height; written into `core-ledger-state`'s tables on each backend, the submodule's SQL reads back each height's
 * size, root and outputs; and a path built from the tree is accepted by the chain state's spend.
 */

/** Two full groups and an open one past the start, then a third group closed: 809 coins over 14 blocks. */
export const COUNTS = [0, 5, 120, 0, 140, 7, 250, 1, 60, 2, 0, 4, 190, 30] as const;

let chain: LedgerChain;
beforeAll(() => {
  chain = new LedgerChain("paths ledger chain");
  chain.add(...COUNTS);
}, 120_000);

describe("the tests' ledger chain", () => {
  it("has, at every height, the ledger's root in the Merkle library's tree of its commitments", () => {
    expect(chain.sizes.at(-1)).toBe(809);
    const tree = new GroupedTree(ledgerHash);
    for (let h = 0; h <= chain.head; h++) {
      for (let p = chain.firstOf(h); p < chain.sizes[h]!; p++) expect(tree.append(chain.coins[p]!.commitment)).toBe(p);
      expect(hex(tree.root()), `the root at ${h}`).toBe(hex(chain.roots[h]!));
    }
  });

  it("takes a spend built from a path of the tree, and refuses one from a path with a sibling changed", () => {
    const tree = new GroupedTree(ledgerHash);
    for (const coin of chain.coins) tree.append(coin.commitment);
    const roots = { size: tree.size, closedRoots: tree.closedRoots(), openRoot: tree.openRoot() };
    for (const position of [3, 300, 800]) {
      const path = merklePath(ledgerHash, roots, position, tree.record(Math.floor(position / GROUP_SIZE)), { expectedRoot: tree.root() });
      expect(hex(chain.rootOfLocal(chain.localState(path)))).toBe(hex(path.root));
      expect(() => chain.spend(path)).not.toThrow();
      const changed = path.siblings.map((s, l) => (l === 9 ? Uint8Array.from(s, (b, i) => (i === 0 ? b ^ 1 : b)) : s));
      expect(() => chain.spend(path, chain.state, changed)).toThrow(/unknown coin tree root/);
    }
  });
});

describe.each(ROWS_BACKENDS)("the chain's rows in core-ledger-state's tables on $name", (backend) => {
  let db: RowsDatabase;
  beforeAll(async () => {
    await backend.start();
    db = await backend.database(chain);
    await db.write(chain);
  }, 180_000);
  afterAll(async () => {
    await db?.close();
    await backend.stop();
  }, 60_000);

  it("read back by the submodule's SQL: each height's size, root and outputs in chain order", async () => {
    await db.reads.read(async (read) => {
      for (let h = 0; h <= chain.head; h++) {
        const tree = await STORED_ZSWAP_ROWS.tree(read, h);
        expect(tree.size).toBe(chain.sizes[h]);
        expect(hex(tree.root)).toBe(hex(chain.roots[h]!));
      }
      const outputs = await STORED_ZSWAP_ROWS.outputs(read, 4, 6);
      expect(outputs.map((o) => [o.height, o.position])).toEqual(
        Array.from({ length: chain.sizes[6]! - chain.firstOf(4) }, (_, i) => {
          const p = chain.firstOf(4) + i;
          return [p < chain.sizes[4]! ? 4 : p < chain.sizes[5]! ? 5 : 6, p];
        }),
      );
      expect(outputs.map((o) => hex(o.commitment))).toEqual(chain.coins.slice(chain.firstOf(4), chain.sizes[6]).map((c) => hex(c.commitment)));
      expect(await STORED_ZSWAP_ROWS.outputs(read, 3, 3)).toEqual([]);
      await expect(STORED_ZSWAP_ROWS.tree(read, chain.head + 1)).rejects.toThrow(/zswap_tree at height \d+: above the committed height/);
    });
  });
});
