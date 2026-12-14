/**
 * Writes the chain-data fixtures of `../chain-roots.test.ts` from UmbraDB databases of the public networks (a local
 * `lss-bench-pg` container holding `tm_mainnet` and `tm_full`, Preprod, synced with `core-ledger-state`), read only:
 * every statement runs in a `BEGIN READ ONLY` transaction and is bounded by height (the tables' primary keys start with
 * the height). Run by hand, never by the tests:
 *
 *   npx tsx test/private-sync/merkle/fixtures/extract.ts [container]
 *
 * For each dataset below it reads the events the trees take and the stored tree values, builds the trees with the
 * library and the `v9` package's hash (`../chain-trees.ts`), checks every stored size and root on the way, and writes
 * `<name>.json`:
 * - `start`: each tree at the height before the first block of the dataset, as `GroupedTree.restore` takes it (size,
 *   the full groups' roots, the open group's values; base64), with the stored root there, and the records of the full
 *   groups whose leaves the range rewrites in place (`loadRecord`). A tree whose era starts with the dataset starts
 *   empty, and the stored root there is the old era's, so none is given;
 * - `blocks`: every height of the range at which a tree's stored size or root changed, and for each such tree what the
 *   height's events did (`append`: the values in order, base64; `set`: position, value, the generation record) and the
 *   stored size and root (hex, as stored). The heights left out are checked to store the values of the height before.
 * A dataset whose start is restored was built from the tree's leaves since its era began, which the script reads too
 * and the fixture does not keep: the test checks the restored root against the stored one at `start`.
 *
 * The databases it reads were written by a build whose `core_ledger_state.events` kept each ledger event's
 * serialization and whose `core_ledger_state.states` kept the six tree columns. A database of the current schema keeps
 * neither (the Dust events' bytes are stored nowhere), so the fixtures cannot be extracted from one.
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { GenerationRecord } from "../../../../src/ledger/merkle-hash.js";
import { GroupedTree, rootFromStored } from "../../../../src/private-sync/merkle/index.js";
import { ChainTrees, eraOf, type StoredEvent, TREE_HASH, type TreeChange, type TreeName } from "../chain-trees.js";

const CONTAINER = process.argv[2] ?? "lss-bench-pg";

interface Dataset {
  readonly name: string;
  readonly network: string;
  readonly database: string;
  readonly trees: readonly TreeName[];
  /** The first height of the trees' era (the Dust trees') or 0 (the Zswap tree): where reading their leaves starts. */
  readonly eraStart: number;
  /** The height the trees are restored at; `eraStart − 1` for an era that starts with the dataset (the trees empty). */
  readonly start: number;
  /** The last height. */
  readonly end: number;
  readonly about: string;
  /** Keep each appended generation record beside its value, so the test computes the value itself. */
  readonly records?: boolean;
}

const DATASETS: readonly Dataset[] = [
  {
    name: "mainnet-zswap",
    network: "mainnet",
    database: "tm_mainnet",
    trees: ["zswap"],
    eraStart: 0,
    start: 3_200_000,
    end: 3_500_000,
    about:
      "Mainnet's Zswap tree from 3,200,000 (32,777 commitments, restored from its full groups' roots and the open group's values) to 3,500,000 (34,682), across the ledger v8 to v9 upgrade at 3,346,139, which keeps this tree.",
  },
  {
    name: "mainnet-dust-era-start",
    network: "mainnet",
    database: "tm_mainnet",
    trees: ["dust-commitment", "dust-generation"],
    eraStart: 3_346_139,
    start: 3_346_138,
    end: 3_346_157,
    about:
      "Mainnet's two Dust trees from the first height of the ledger v9 era, 3,346,139, where they start empty, over the first ten blocks that re-create the first coins (3,346,148 to 3,346,157: 1,725 of the era's 6,805).",
  },
  {
    name: "mainnet-dust-later",
    network: "mainnet",
    database: "tm_mainnet",
    trees: ["dust-commitment", "dust-generation"],
    eraStart: 3_346_139,
    start: 3_346_187,
    end: 3_347_600,
    about:
      "Mainnet's two Dust trees restored at 3,346,187, after the era's 6,805 first coins, to 3,347,600: Dust spends, new generation records, and generation records rewritten in place when their Night is spent.",
  },
  {
    name: "preprod-dust-era-start",
    network: "preprod",
    database: "tm_full",
    trees: ["dust-commitment", "dust-generation"],
    eraStart: 3_348_434,
    start: 3_348_433,
    end: 3_352_000,
    records: true,
    about:
      "Preprod's two Dust trees from the first height of the ledger v9 era, 3,348,434, whose block re-creates 100 first coins, to 3,352,000, with every appended generation record kept beside its value.",
  },
];

const KIND_OF: Readonly<Record<TreeName, readonly string[]>> = {
  zswap: ["zswap-output"],
  "dust-commitment": ["dust-spend-processed", "dust-initial-utxo"],
  "dust-generation": ["dust-initial-utxo", "dust-generation-dtime-update"],
};

const COLUMNS: Readonly<Record<TreeName, string>> = {
  zswap: "zswap",
  "dust-commitment": "dust_commitment",
  "dust-generation": "dust_generation",
};

/** Rows of a read-only statement, tab-separated text. */
function query(database: string, sql: string): string[][] {
  const out = execFileSync(
    "docker",
    ["exec", CONTAINER, "psql", "-U", "postgres", "-d", database, "-At", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-c", "BEGIN READ ONLY", "-c", sql, "-c", "COMMIT"],
    { encoding: "utf8", maxBuffer: 1 << 30 },
  );
  return out
    .split("\n")
    .filter((line) => line !== "" && line !== "BEGIN" && line !== "COMMIT")
    .map((line) => line.split("\t"));
}

const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The statements, written once, so the fixture records them. */
const SQL = {
  events: (kinds: readonly string[], from: number, to: number): string =>
    `SELECT e.height, e.kind, encode(e.bytes, 'hex'), encode(e.commitment, 'hex'), e.tree_index, b.ledger_version
     FROM core_ledger_state.events e JOIN core_block_commit.blocks b ON b.height = e.height
     WHERE e.height BETWEEN ${from} AND ${to} AND e.kind IN (${kinds.map((k) => `'${k}'`).join(", ")})
     ORDER BY e.height, e.tx_index, e.event_index`,
  states: (tree: TreeName, from: number, to: number): string =>
    `SELECT height, size, encode(root, 'hex'), previous_size, encode(previous_root, 'hex') FROM (
       SELECT height, ${COLUMNS[tree]}_first_free AS size, ${COLUMNS[tree]}_root AS root,
         lag(${COLUMNS[tree]}_first_free) OVER (ORDER BY height) AS previous_size,
         lag(${COLUMNS[tree]}_root) OVER (ORDER BY height) AS previous_root
       FROM core_ledger_state.states WHERE height BETWEEN ${from} AND ${to}) s
     WHERE previous_root IS NULL OR previous_root <> root OR previous_size <> size ORDER BY height`,
  eventsAt: (kinds: readonly string[], heights: readonly number[]): string =>
    `SELECT e.height, e.kind, encode(e.bytes, 'hex'), encode(e.commitment, 'hex'), e.tree_index, b.ledger_version
     FROM core_ledger_state.events e JOIN core_block_commit.blocks b ON b.height = e.height
     WHERE e.height = ANY('{${heights.join(",")}}'::bigint[]) AND e.kind IN (${kinds.map((k) => `'${k}'`).join(", ")})
     ORDER BY e.height, e.tx_index, e.event_index`,
  statesAt: (tree: TreeName, heights: readonly number[]): string =>
    `SELECT height, ${COLUMNS[tree]}_first_free, encode(${COLUMNS[tree]}_root, 'hex') FROM core_ledger_state.states
     WHERE height = ANY('{${heights.join(",")}}'::bigint[]) ORDER BY height`,
  count: (from: number, to: number): string => `SELECT count(*) FROM core_ledger_state.states WHERE height BETWEEN ${from} AND ${to}`,
  ledgers: (from: number, to: number): string =>
    `SELECT ledger_version, min(height), max(height) FROM core_block_commit.blocks WHERE height BETWEEN ${from} AND ${to} GROUP BY 1 ORDER BY 2`,
};

/** The events of `kinds` from `from` to `to`, read 100,000 heights at a time. */
function events(database: string, kinds: readonly string[], from: number, to: number): StoredEvent[] {
  const all: StoredEvent[] = [];
  for (let a = from; a <= to; a += 100_000) {
    for (const [height, kind, bytes, commitment, treeIndex, ledger] of query(database, SQL.events(kinds, a, Math.min(to, a + 99_999)))) {
      all.push({
        height: BigInt(height!),
        kind: kind!,
        bytes: fromHex(bytes!),
        commitment: commitment === "" ? null : fromHex(commitment!),
        treeIndex: treeIndex === "" ? null : BigInt(treeIndex!),
        ledger: ledger!,
      });
    }
  }
  return all;
}

/** Each height's stored size of the tree in `column` (`zswap`, …), by primary-key lookups. */
function sizesAt(database: string, column: string, heights: readonly number[]): Map<number, bigint> {
  const sizes = new Map<number, bigint>();
  for (let i = 0; i < heights.length; i += 2_000) {
    const batch = heights.slice(i, i + 2_000);
    const sql = `SELECT height, ${column}_first_free FROM core_ledger_state.states WHERE height = ANY('{${batch.join(",")}}'::bigint[])`;
    for (const [height, size] of query(database, sql)) sizes.set(Number(height), BigInt(size!));
  }
  for (const height of heights) if (!sizes.has(height)) throw new Error(`no stored state at ${height}`);
  return sizes;
}

/**
 * The heights in (`from`, `to`] at which the append-only tree in `column` grew, found by bisection over primary-key
 * lookups: its size never falls, so a range whose two ends store one size holds no growth. No statement reads a range
 * of the large tables.
 */
function growthHeights(database: string, column: string, from: number, to: number): number[] {
  const size = sizesAt(database, column, [from, to]);
  let open: [number, number][] = size.get(from) === size.get(to) ? [] : [[from, to]];
  const grew: number[] = [];
  while (open.length > 0) {
    const mids = open.filter(([a, b]) => b - a > 1).map(([a, b]) => Math.floor((a + b) / 2));
    for (const [height, value] of sizesAt(database, column, mids)) size.set(height, value);
    const next: [number, number][] = [];
    for (const [a, b] of open) {
      if (b - a === 1) grew.push(b);
      else {
        const m = Math.floor((a + b) / 2);
        if (size.get(a) !== size.get(m)) next.push([a, m]);
        if (size.get(m) !== size.get(b)) next.push([m, b]);
      }
    }
    open = next;
  }
  return grew.sort((a, b) => a - b);
}

/** The events of `kinds` at `heights`, by primary-key lookups. */
function eventsAt(database: string, kinds: readonly string[], heights: readonly number[]): StoredEvent[] {
  const all: StoredEvent[] = [];
  for (let i = 0; i < heights.length; i += 2_000) {
    const batch = heights.slice(i, i + 2_000);
    for (const [height, kind, bytes, commitment, treeIndex, ledger] of query(database, SQL.eventsAt(kinds, batch))) {
      all.push({
        height: BigInt(height!),
        kind: kind!,
        bytes: fromHex(bytes!),
        commitment: commitment === "" ? null : fromHex(commitment!),
        treeIndex: treeIndex === "" ? null : BigInt(treeIndex!),
        ledger: ledger!,
      });
    }
  }
  return all;
}

interface StoredChange {
  readonly height: number;
  readonly size: bigint;
  readonly root: string;
}

const recordJson = (r: GenerationRecord): Record<string, string | null> => ({
  value: r.value.toString(),
  owner: r.owner.toString(),
  nonce: hex(r.nonce),
  dtime: r.dtime === undefined ? null : r.dtime.toString(),
});

function extract(d: Dataset): void {
  const kinds = [...new Set(d.trees.flatMap((t) => KIND_OF[t]))];
  // The Zswap tree is never emptied, so its size only grows: the heights that change it are found by bisection over
  // primary-key lookups (`growthHeights`), and its events read at those heights only. The Dust datasets' short ranges
  // are read whole.
  const zswap = d.trees.length === 1 && d.trees[0] === "zswap";
  let era: string;
  let grew: number[] = [];
  if (zswap) {
    const [[ledger]] = query(d.database, `SELECT ledger_version FROM core_block_commit.blocks WHERE height = ${d.end}`) as [[string]];
    era = eraOf(ledger);
  } else {
    const expected = d.end - d.start + 1;
    const [[count]] = query(d.database, SQL.count(d.start, d.end)) as [[string]];
    if (Number(count) !== expected) throw new Error(`${d.name}: ${count} stored heights of ${expected}`);
    const ledgers = query(d.database, SQL.ledgers(d.start + 1, d.end));
    era = eraOf(ledgers.at(-1)![0]!);
    // The Dust trees start again at a new era.
    if (ledgers.some(([ledger]) => eraOf(ledger!) !== era)) throw new Error(`${d.name}: its range crosses another ledger era`);
  }

  // The trees at the start: built from their era's first leaves when restored, empty when the era starts here.
  const trees = new ChainTrees(undefined, era);
  if (d.start >= d.eraStart) {
    let before: StoredEvent[];
    if (zswap) {
      const atZero = sizesAt(d.database, "zswap", [d.eraStart]).get(d.eraStart)! > 0n ? [d.eraStart] : [];
      before = eventsAt(d.database, kinds, [...atZero, ...growthHeights(d.database, "zswap", d.eraStart, d.start)]);
    } else before = events(d.database, kinds, d.eraStart, d.start);
    for (const event of before) trees.apply(event);
  }
  const start: Record<string, unknown> = { height: d.start };
  const startRecords = new Map(d.trees.map((tree) => [tree, trees.trees[tree].state(true).closedRecords!]));
  for (const tree of d.trees) {
    const state = trees.trees[tree].state();
    const entry: Record<string, unknown> = { size: state.size, closedRoots: base64(state.closedRoots), openValues: base64(state.openValues) };
    if (d.start >= d.eraStart) {
      const [[size, root]] = query(d.database, `SELECT ${COLUMNS[tree]}_first_free, encode(${COLUMNS[tree]}_root, 'hex') FROM core_ledger_state.states WHERE height = ${d.start}`) as [[string, string]];
      if (BigInt(size) !== BigInt(state.size) || hex(rootFromStored(fromHex(root))) !== hex(trees.trees[tree].root())) {
        throw new Error(`${d.name}: ${tree} at its start is not the stored one`);
      }
      entry.root = root;
    } else if (state.size !== 0) throw new Error(`${d.name}: ${tree} is not empty at its era's start`);
    start[tree] = entry;
  }
  const stored = new Map<number, Map<TreeName, StoredChange>>();
  if (zswap) grew = growthHeights(d.database, "zswap", d.start, d.end);
  for (const tree of d.trees) {
    const rows = zswap ? query(d.database, SQL.statesAt(tree, grew)) : query(d.database, SQL.states(tree, d.start, d.end)).slice(1);
    for (const [height, size, root] of rows) {
      const at = stored.get(Number(height)) ?? new Map<TreeName, StoredChange>();
      at.set(tree, { height: Number(height), size: BigInt(size!), root: root! });
      stored.set(Number(height), at);
    }
  }
  const changes = new Map<number, TreeChange[]>();
  for (const event of zswap ? eventsAt(d.database, kinds, grew) : events(d.database, kinds, d.start + 1, d.end)) {
    const done = trees.apply(event).filter((c) => d.trees.includes(c.tree));
    changes.set(Number(event.height), [...(changes.get(Number(event.height)) ?? []), ...done]);
  }
  // A leaf rewritten in a group full at the start needs that group's record (`loadRecord`): the fixture keeps those.
  for (const tree of d.trees) {
    const entry = start[tree] as { size: number; records?: Record<string, string> };
    const full = Math.floor(entry.size / 256);
    const groups = new Set([...changes.values()].flat().filter((c) => c.tree === tree && c.kind === "set" && c.position < full * 256).map((c) => Math.floor(c.position / 256)));
    if (groups.size === 0) continue;
    const records = startRecords.get(tree)!;
    entry.records = Object.fromEntries([...groups].sort((a, b) => a - b).map((g) => [g, base64(records.subarray(g * 8192, (g + 1) * 8192))]));
  }
  // Every height whose events changed a tree must store a change, and the other way round, so the trees are checked
  // again at each listed height by replaying the changes in order, from the start as the test restores it.
  const replay = new ChainTrees(
    Object.fromEntries(
      d.trees.map((tree) => {
        const restored = GroupedTree.restore(TREE_HASH, stateOf(start[tree]), { inPlace: tree === "dust-generation" });
        const records = (start[tree] as { records?: Record<string, string> }).records ?? {};
        for (const [g, record] of Object.entries(records)) restored.loadRecord(Number(g), Buffer.from(record, "base64"));
        return [tree, restored];
      }),
    ),
    era,
  );
  const heights = [...new Set([...stored.keys(), ...changes.keys()])].sort((a, b) => a - b);
  const blocks: Record<string, unknown>[] = [];
  for (const height of heights) {
    const block: Record<string, unknown> = { height };
    const done = changes.get(height) ?? [];
    for (const tree of d.trees) {
      const mine = done.filter((c) => c.tree === tree);
      const want = stored.get(height)?.get(tree);
      if (mine.length === 0 && want === undefined) continue;
      if (want === undefined) throw new Error(`${d.name}: ${tree} changed at ${height} with no stored change`);
      const t = replay.trees[tree];
      const appended = mine.filter((c) => c.kind === "append");
      for (const c of mine) {
        if (c.kind === "append") t.append(c.value);
        else t.set(c.position, c.value);
      }
      if (BigInt(t.size) !== want.size || hex(t.root()) !== hex(rootFromStored(fromHex(want.root)))) {
        throw new Error(`${d.name}: ${tree} at ${height} is not the stored one`);
      }
      const entry: Record<string, unknown> = {};
      if (appended.length > 0) {
        const values = new Uint8Array(appended.length * 32);
        appended.forEach((c, i) => values.set(c.value, i * 32));
        entry.append = base64(values);
        if (d.records === true && tree === "dust-generation") entry.records = appended.map((c) => recordJson(c.record!));
      }
      const sets = mine.filter((c) => c.kind === "set");
      if (sets.length > 0) entry.set = sets.map((c) => [c.position, hex(c.value), recordJson(c.record!)]);
      entry.size = Number(want.size);
      entry.root = want.root;
      block[tree] = entry;
    }
    blocks.push(block);
  }
  const fixture = {
    about: d.about,
    network: d.network,
    source: `the ${d.database} database of a local lss-bench-pg container (UmbraDB with core-ledger-state), read only by fixtures/extract.ts`,
    queries: zswap
      ? {
          growth: "growthHeights in fixtures/extract.ts: bisection over SELECT height, zswap_first_free FROM core_ledger_state.states WHERE height = ANY(…)",
          events: SQL.eventsAt(kinds, [0]).replace(/\s+/g, " ").replace("{0}", "{<the heights the tree grew at>}"),
          states: SQL.statesAt("zswap", [0]).replace(/\s+/g, " ").replace("{0}", "{<the heights the tree grew at>}"),
        }
      : {
          events: SQL.events(kinds, d.start + 1, d.end).replace(/\s+/g, " "),
          states: d.trees.map((tree) => SQL.states(tree, d.start, d.end).replace(/\s+/g, " ")),
          restoredFrom: d.start >= d.eraStart ? SQL.events(kinds, d.eraStart, d.start).replace(/\s+/g, " ") : null,
        },
    // The Zswap tree goes on across eras; only the Dust trees belong to one.
    era: zswap ? null : era,
    trees: d.trees,
    from: d.start + 1,
    to: d.end,
    start,
    blocks,
  };
  const file = new URL(`./${d.name}.json`, import.meta.url);
  writeFileSync(file, `${JSON.stringify(fixture)}\n`);
  const counts = d.trees.map((tree) => `${tree} ${(start[tree] as { size: number }).size} → ${replay.trees[tree].size}`);
  console.log(`${d.name}: ${blocks.length} heights; ${counts.join(", ")}`);
}

/** A start entry as `GroupedTree.restore` takes it. */
function stateOf(entry: unknown): { size: number; closedRoots: Uint8Array; openValues: Uint8Array } {
  const e = entry as { size: number; closedRoots: string; openValues: string };
  return { size: e.size, closedRoots: Buffer.from(e.closedRoots, "base64"), openValues: Buffer.from(e.openValues, "base64") };
}

const only = process.argv[3];
for (const d of DATASETS) if (only === undefined || only === d.name) extract(d);
