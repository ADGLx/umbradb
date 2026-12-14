import { CORE_CHAIN_MIGRATION } from "../../src/backbone/core-chain/sql.js";
import { CORE_LEDGER_STATE_MIGRATIONS, type LedgerTree, LEDGER_TREES, TREE_TABLES } from "../../src/backbone/core-ledger-state/sql.js";

/**
 * `core-ledger-state`'s tables for the tests that stand in for its rows: its own migrations, and `core_chain.config`
 * with one `core-ledger-state` entry that provides its items over the heights given, which the tree reads (`treeAt`)
 * check a height against. Tree rows are written where a tree changes, as the module writes them ({@link TreeRows}).
 */

/** The heights the stand-in's `core-ledger-state` entry covers: from `start` (0 by default) to `stop` (none by default). */
export interface LedgerStateCover {
  readonly start?: number | bigint;
  readonly stop?: number | bigint | null;
}

/** The statements that create `core_chain.config` with the entry of `cover`, and `core-ledger-state`'s tables. */
export function ledgerStateSchema(cover: LedgerStateCover = {}): string {
  const stop = cover.stop ?? null;
  return [
    "CREATE SCHEMA core_chain;",
    CORE_CHAIN_MIGRATION.sql,
    "INSERT INTO core_chain.config (entry_id, start, stop, version, provides) VALUES " +
      `('core-ledger-state', ${cover.start ?? 0}, ${stop === null ? "NULL" : stop}, '0.0.0', ARRAY['ledger-state', 'ledger-events', 'segment-results']);`,
    "CREATE SCHEMA core_ledger_state;",
    ...CORE_LEDGER_STATE_MIGRATIONS.map((m) => m.sql),
  ].join("\n");
}

/** The statement of a `states` row: `$1` height, `$2` state key, `$3` state root. */
export const STATE_ROW_SQL = "INSERT INTO core_ledger_state.states (height, state_key, state_root) VALUES ($1, $2, $3)";

/** The statement of a row of `tree`'s table: `$1` height, `$2` first free index, `$3` root. */
export const treeRowSql = (tree: LedgerTree): string => `INSERT INTO ${TREE_TABLES[tree]} (height, first_free, root) VALUES ($1, $2, $3)`;

/** A tree's size and stored root after a block. */
export interface TreeAt {
  readonly firstFree: bigint | number;
  readonly root: Uint8Array;
}

/** The trees after a block; a tree left out keeps its last row. */
export type TreesAt = Partial<Readonly<Record<LedgerTree, TreeAt>>>;

/** The rows of the three tree tables for heights given in order: a row where a tree's size or root changes. */
export class TreeRows {
  readonly #last = new Map<LedgerTree, string>();

  /** The statements for the trees after block `height`: a row of each tree given that differs from its last row. */
  at(height: number | bigint, trees: TreesAt): [string, unknown[]][] {
    const out: [string, unknown[]][] = [];
    for (const tree of LEDGER_TREES) {
      const value = trees[tree];
      if (value === undefined) continue;
      const key = `${value.firstFree}/${Buffer.from(value.root).toString("hex")}`;
      if (this.#last.get(tree) === key) continue;
      this.#last.set(tree, key);
      out.push([treeRowSql(tree), [height, String(value.firstFree), value.root]]);
    }
    return out;
  }
}

/**
 * The committed height of a stand-in database: its highest `core_ledger_state.states` row, null without one (the read
 * height the tree reads check a height against).
 */
export const STORED_HEIGHT = async (read: { query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]> }): Promise<bigint | null> => {
  const [row] = await read.query("SELECT max(height)::text AS height FROM core_ledger_state.states");
  return row?.height === null || row?.height === undefined ? null : BigInt(row.height as string);
};

/**
 * Writes the zswap tree's row of block `height` with `w`, where the last stored row does not have `size` (the root is
 * the size's one byte stand-in, so a size gives its root), and the two Dust trees' rows at the first stored height.
 */
export async function writeZswapTree(
  w: { execute(sql: string, params?: unknown[]): Promise<unknown>; query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]> },
  height: bigint,
  size: bigint,
): Promise<void> {
  const [last] = await w.query("SELECT first_free::text AS first_free FROM core_ledger_state.zswap_tree WHERE height < $1 ORDER BY height DESC LIMIT 1", [height]);
  const root = Uint8Array.of(0);
  if (last === undefined) {
    await w.execute(treeRowSql("dust-commitment"), [height, 0n, root]);
    await w.execute(treeRowSql("dust-generation"), [height, 0n, root]);
  }
  if (last?.first_free !== String(size)) await w.execute(treeRowSql("zswap"), [height, size, root]);
}
