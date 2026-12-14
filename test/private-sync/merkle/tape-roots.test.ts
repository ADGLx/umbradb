import { describe, expect } from "vitest";
import { z } from "zod";
import { ledgerVersionOf } from "../../../src/backbone/core-block-commit/core-block-commit.js";
import type { LedgerEvent } from "../../../src/ledger/types.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { committed, ingest } from "../../backbone/ingest-harness.js";
import { cappedAt, devnetSettings, LEDGER_CORE } from "../../backbone/ledger-restart.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../../tape/real/real-tapes.js";
import { ChainTrees, type StoredEvent, type StoredTree, TREE_EVENT_KINDS, type TreeName } from "./chain-trees.js";

/**
 * The library's roots against the roots `core-ledger-state` stores, at every height of a recorded tape
 * (`UMBRADB_TAPES`; skipped by name without its tape). The tape is replayed from genesis through the process on PGlite
 * with the ledger's core modules, as `test/backbone/ledger-state.test.ts` replays it, and a watcher module keeps every
 * event of the `ledger-events` item the trees take, with its block's ledger. Then those events are fed to the three
 * trees in chain order (`./chain-trees.ts`), and after each height each tree's size and root must be the ones its
 * table (`zswap_tree`, `dust_commitment_tree`, `dust_generation_tree`) gives there: its last row at or below the
 * height. Each table holds a row at height 0 and no row whose values are the row before's.
 *
 * - `preprod-0-10000`: ledger v8 from genesis; at 10,000 the stored trees hold 34 Zswap commitments, 70 Dust
 *   commitments and 67 generation records.
 * - `devnet-v8-v9-0-235`: the undeployed devnet across its v8 to v9 upgrade (its first v9 block 103 converts the state),
 *   where the Dust trees start again from empty.
 *
 * Each logs the events it fed and the trees' sizes at its end (shown with `--reporter=verbose --silent=false`).
 */

const backend = PROCESS_BACKENDS.find((candidate) => candidate.kind === "pglite") as ProcessBackend;

/** A replay of 10,001 heights on a loaded machine (about 5 minutes on a quiet one), and the checks after it. */
const REPLAY_MS = 3 * 3_600_000;

const TABLES: Readonly<Record<TreeName, string>> = {
  zswap: "core_ledger_state.zswap_tree",
  "dust-commitment": "core_ledger_state.dust_commitment_tree",
  "dust-generation": "core_ledger_state.dust_generation_tree",
};

/**
 * Each tree's size and root at every height up to `to`, each height taking its tree's last row at or below it; and the
 * problems of the rows themselves (no row at 0, a row with the values of the row before).
 */
async function storedTrees(db: ProcessDatabase, to: bigint): Promise<{ trees: Map<bigint, Record<TreeName, StoredTree>>; problems: string[] }> {
  const problems: string[] = [];
  const rows = {} as Record<TreeName, { height: bigint; tree: StoredTree }[]>;
  for (const [name, table] of Object.entries(TABLES) as [TreeName, string][]) {
    // Ordered by the column, not by its text output (which would put 117 before 7).
    rows[name] = (await db.query(`SELECT t.height::text AS height, t.first_free::text AS size, t.root FROM ${table} t ORDER BY t.height`)).map((row) => ({
      height: BigInt(row.height as string),
      tree: { size: BigInt(row.size as string), root: Uint8Array.from(row.root as Uint8Array) },
    }));
    if (rows[name][0]?.height !== 0n) problems.push(`${table}: no row at height 0`);
    rows[name].forEach((row, i) => {
      const before = rows[name][i - 1];
      if (before !== undefined && before.tree.size === row.tree.size && Buffer.compare(before.tree.root, row.tree.root) === 0) {
        problems.push(`${table}: the row at ${row.height} has the values of the row at ${before.height}`);
      }
    });
  }
  const trees = new Map<bigint, Record<TreeName, StoredTree>>();
  const next = { zswap: 0, "dust-commitment": 0, "dust-generation": 0 } as Record<TreeName, number>;
  for (let height = 0n; height <= to; height++) {
    const at = {} as Record<TreeName, StoredTree>;
    for (const name of Object.keys(TABLES) as TreeName[]) {
      while (rows[name][next[name] + 1] !== undefined && (rows[name][next[name] + 1] as { height: bigint }).height <= height) next[name] += 1;
      at[name] = (rows[name][next[name]] as { tree: StoredTree }).tree;
    }
    trees.set(height, at);
  }
  return { trees, problems };
}

/** A watcher module keeping the events the trees take from each block's `ledger-events` item, with the block's ledger. */
function treeEventsWatcher(kept: Map<bigint, StoredEvent[]>): ModuleDeclaration {
  return {
    id: "tree-events-watch",
    version: "1.0.0",
    requires: ["ledger-events", "ledger-version"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(_p, b) {
        const ledger = ledgerVersionOf(b);
        const events = b.items.get("ledger-events") as readonly LedgerEvent[];
        kept.set(
          b.height,
          events
            .filter((event) => (TREE_EVENT_KINDS as readonly string[]).includes(event.kind))
            .map((event) => ({ height: b.height, kind: event.kind, bytes: event.bytes, commitment: event.commitment, treeIndex: event.treeIndex, ledger })),
        );
      },
    },
  };
}

/** Replays `found` to `to` and holds the library's three roots to the stored ones at every height. */
async function rootsAtEveryHeight(found: FoundTape, to: bigint, settings: Readonly<Record<string, unknown>>): Promise<Record<string, number>> {
  const records = cappedAt(found.read().records, to);
  await backend.start();
  try {
    const db = await backend.database();
    const kept = new Map<bigint, StoredEvent[]>();
    const process = await ingest(db, records, { start: 0n, stop: to, core: LEDGER_CORE, user: [treeEventsWatcher(kept)], settings });
    try {
      await committed(process, to, REPLAY_MS);
    } finally {
      await process.close();
    }
    const { trees: stored, problems: rowProblems } = await storedTrees(db, to);
    expect(rowProblems).toEqual([]);
    const events = [...kept.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([, block]) => block);
    const ledgers = new Map(
      (
        await db.query(
          "SELECT b.height::text AS height, (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= b.height ORDER BY r.height DESC LIMIT 1) AS ledger_version " +
            "FROM core_block_commit.blocks b ORDER BY b.height",
        )
      ).map((row) => [
        BigInt(row.height as string),
        row.ledger_version as string,
      ]),
    );
    expect(stored.size).toBe(Number(to) + 1);
    const trees = new ChainTrees();
    const problems: string[] = [];
    const counts: Record<string, number> = {};
    let next = 0;
    for (let height = 0n; height <= to; height++) {
      trees.block(ledgers.get(height)!);
      while (next < events.length && events[next]!.height === height) {
        const event = events[next++]!;
        counts[event.kind] = (counts[event.kind] ?? 0) + 1;
        trees.apply(event);
      }
      problems.push(...trees.problems(height, stored.get(height)!));
      if (problems.length > 20) break;
    }
    expect(problems).toEqual([]);
    const sizes = Object.fromEntries(Object.entries(trees.trees).map(([name, tree]) => [name, tree.size]));
    console.log(`${found.tape.name}: events ${JSON.stringify(counts)}, tree sizes at ${to} ${JSON.stringify(sizes)}`);
    return counts;
  } finally {
    await backend.stop();
  }
}

describe("the library's roots are the stored roots at every height of a recorded tape (UMBRADB_TAPES)", () => {
  tapeTest(
    "preprod-0-10000",
    "preprod-0-10000, ledger v8: the Zswap, Dust commitment and generation roots at each of its 10,001 heights",
    async (found) => {
      const counts = await rootsAtEveryHeight(found, BigInt(found.tape.to), { network: found.tape.network });
      expect(counts["zswap-output"]).toBe(34);
      expect(counts["dust-initial-utxo"]).toBeGreaterThan(0);
    },
    { timeoutMs: REPLAY_MS + 600_000 },
  );

  tapeTest(
    "devnet-v8-v9-0-235",
    "devnet-v8-v9-0-235, across v8 to v9: the three roots at each of its 236 heights, the Dust trees started again at the upgrade",
    async (found) => {
      const counts = await rootsAtEveryHeight(found, 235n, devnetSettings(found));
      expect(Object.keys(counts).length).toBeGreaterThan(0);
    },
    { timeoutMs: REPLAY_MS },
  );
});
