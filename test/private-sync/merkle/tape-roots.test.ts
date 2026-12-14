import { describe, expect } from "vitest";
import { committed, ingest } from "../../backbone/ingest-harness.js";
import { cappedAt, devnetSettings, LEDGER_CORE } from "../../backbone/ledger-restart.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../../tape/real/real-tapes.js";
import { ChainTrees, type StoredEvent, type StoredTree, TREE_EVENT_KINDS, type TreeName } from "./chain-trees.js";

/**
 * The library's roots against the roots `core-ledger-state` stores, at every height of a recorded tape
 * (`UMBRADB_TAPES`; skipped by name without its tape). The tape is replayed from genesis through the process on PGlite
 * with the ledger's core modules, as `test/backbone/ledger-state.test.ts` replays it. Then every stored event the trees
 * take is fed to the three trees in chain order (`./chain-trees.ts`), and after each height each tree's size and root
 * must be the stored `zswap_*`, `dust_commitment_*` and `dust_generation_*` of `core_ledger_state.states`.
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

async function storedTrees(db: ProcessDatabase): Promise<Map<bigint, Record<TreeName, StoredTree>>> {
  const rows = await db.query(
    `SELECT height::text AS height, zswap_first_free::text AS zf, zswap_root AS zr, dust_commitment_first_free::text AS cf,
       dust_commitment_root AS cr, dust_generation_first_free::text AS gf, dust_generation_root AS gr
     FROM core_ledger_state.states ORDER BY height`,
  );
  const bytes = (value: unknown): Uint8Array => Uint8Array.from(value as Uint8Array);
  return new Map(
    rows.map((row) => [
      BigInt(row.height as string),
      {
        zswap: { size: BigInt(row.zf as string), root: bytes(row.zr) },
        "dust-commitment": { size: BigInt(row.cf as string), root: bytes(row.cr) },
        "dust-generation": { size: BigInt(row.gf as string), root: bytes(row.gr) },
      },
    ]),
  );
}

async function storedEvents(db: ProcessDatabase): Promise<StoredEvent[]> {
  const kinds = TREE_EVENT_KINDS.map((kind) => `'${kind}'`).join(", ");
  const rows = await db.query(
    `SELECT e.height::text AS height, e.kind, e.bytes, e.commitment, e.tree_index::text AS tree_index,
       (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= b.height ORDER BY r.height DESC LIMIT 1) AS ledger
     FROM core_ledger_state.events e JOIN core_block_commit.blocks b USING (height)
     WHERE e.kind IN (${kinds}) ORDER BY e.height, e.tx_index, e.event_index`,
  );
  return rows.map((row) => ({
    height: BigInt(row.height as string),
    kind: row.kind as string,
    bytes: Uint8Array.from(row.bytes as Uint8Array),
    commitment: row.commitment === null ? null : Uint8Array.from(row.commitment as Uint8Array),
    treeIndex: row.tree_index === null ? null : BigInt(row.tree_index as string),
    ledger: row.ledger as string,
  }));
}

/** Replays `found` to `to` and holds the library's three roots to the stored ones at every height. */
async function rootsAtEveryHeight(found: FoundTape, to: bigint, settings: Readonly<Record<string, unknown>>): Promise<Record<string, number>> {
  const records = cappedAt(found.read().records, to);
  await backend.start();
  try {
    const db = await backend.database();
    const process = await ingest(db, records, { start: 0n, stop: to, core: LEDGER_CORE, settings });
    try {
      await committed(process, to, REPLAY_MS);
    } finally {
      await process.close();
    }
    const stored = await storedTrees(db);
    const events = await storedEvents(db);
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
