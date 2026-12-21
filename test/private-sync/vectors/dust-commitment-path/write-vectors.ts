/**
 * Writes `groups.json` and `check.json` beside it, from the tests' Dust chain (`test/features/mod-dust-paths/dust-chain.ts`:
 * first coins and spends made with the vendored `v9` ledger package, its stored roots the ledger's own) served by
 * `mod-dust`'s core with `mod-dust-paths` over its rows in the core modules' tables (PGlite) and the stand-in engine at
 * `ipir-sp-1`. The chain is the same at every run (its owners' keys from fixed seeds, drawn values from a fixed
 * stream), so the files change only when the format or the chain does. Run by hand: `npx tsx test/private-sync/vectors/dust-commitment-path/write-vectors.ts`;
 * given a folder as its argument, it writes there instead. The test that reads them is
 * `test/features/mod-dust-paths/vectors.test.ts`; the one that writes them again and compares is
 * `test/private-sync/vectors-writers.test.ts`.
 *
 * - `groups.json`: at heights 10 and 13, the manifest as published and `file/paths`; for a position in a full group (one
 *   whose commitment's byte 31 is not 0) and one in the open group, what a wallet reads and computes; the open position
 *   of height 10 again at 13, its group closed.
 * - `check.json`: the wallet's walk at the head (every coin it reached, read in one call: its group and slot, the value
 *   the slot holds, the outcome) and at height 8 with the head's spend entries (coins past `leaves`).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { STORED_DUST_COMMITMENT_ROWS } from "../../../../src/features/mod-dust-paths/sql.js";
import { GROUP_SIZE, merklePath, NODE_BYTES } from "../../../../src/private-sync/merkle/index.js";
import { IPIR_SP_1, type Manifest, parseManifest, pathOf, recordOfRow, treeSize } from "../../../../src/private-sync/tables/index.js";
import type { StandInTable } from "../../tables/follow/stand-in-engine.js";
import { ROWS_BACKENDS } from "../../tables/module/paths/databases.js";
import { rowCells } from "../../tables/module/paths/group-table.js";
import type { GroupRead } from "../../tables/module/paths/path-wallet.js";
import { dustPathsCore, follow } from "../../../features/mod-dust-paths/core.js";
import { fieldBytes, ledger, ledgerHash, testChain } from "../../../features/mod-dust-paths/dust-chain.js";
import { walkChains } from "../../../features/mod-dust-paths/dust-wallet.js";

/** Where the files are written: beside this script, or in the folder given as the argument. */
const OUT = process.argv[2] === undefined ? new URL("./", import.meta.url) : pathToFileURL(`${resolve(process.argv[2])}/`);

const FIRST = 10;
const LATER = 13;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const chain = testChain();
const db = await ROWS_BACKENDS[0]!.database(chain);
await db.write(chain);
const folder = mkdtempSync(join(tmpdir(), "umbradb-dust-path-vectors-"));
const run = dustPathsCore({ rows: STORED_DUST_COMMITMENT_ROWS, hash: ledgerHash, folder, reads: db.reads, profile: IPIR_SP_1, first: chain.first, chunks: { paths: 8 } });

/** The manifest the core publishes now. */
const latest = (): Manifest => run.core.published().latest!.manifest;

/** The groups of `positions` as a decoded row gives them at `manifest`'s height: the table's cells, slots past `leaves` zero. */
async function groupsAt(manifest: Manifest, positions: readonly number[]): Promise<GroupRead[]> {
  const entry = manifest.names.paths!;
  return positions.map((position) => {
    const place = pathOf(manifest, "paths", position);
    const table = run.core.follower!.name("paths").table(place.place.table)!.table as StandInTable;
    const record = recordOfRow(IPIR_SP_1, 8192, { rows: entry.rows!, tables: entry.tables! }, place.group, rowCells(table, IPIR_SP_1, place.place.row));
    const filled = Math.max(0, Math.min(GROUP_SIZE, treeSize(manifest, "paths") - place.group * GROUP_SIZE));
    record.fill(0, filled * NODE_BYTES);
    return { position, place, record };
  });
}

/** What a wallet reads and computes for `position` at the height the core serves now. */
async function read(position: number): Promise<Record<string, unknown>> {
  const manifest = latest();
  const entry = manifest.names.paths!;
  const [group] = await groupsAt(manifest, [position]);
  const place = group!.place;
  const file = run.core.published().file("paths")!;
  const closedRoots = await file.read(0, file.size);
  const roots = { size: treeSize(manifest, "paths"), closedRoots, openRoot: Buffer.from(entry.openRoot!, "hex") };
  const path = merklePath(ledgerHash, roots, position, group!.record, { expectedRoot: Buffer.from(entry.root!, "hex") });
  return {
    position,
    group: place.group,
    slot: place.offset,
    open: place.open,
    table: place.place.table,
    row: place.place.row,
    blocks: [place.place.firstBlock, place.place.firstBlock + 1],
    firstColumn: place.place.firstColumn,
    commitment: hex(chain.coins[position]!.commitment),
    record: hex(group!.record),
    siblings: path.siblings.map(hex),
    goesLeft: path.goesLeft,
    root: hex(path.root),
  };
}

async function height(h: number, positions: readonly number[]): Promise<Record<string, unknown>> {
  const published = run.core.published().latest!;
  if (published.manifest.height !== h) throw new Error(`the core serves ${published.manifest.height}, not ${h}`);
  const file = run.core.published().file("paths")!;
  return {
    height: h,
    manifest: Buffer.from(published.bytes).toString("utf8"),
    filePaths: hex(await file.read(0, file.size)),
    ledgerRoot: hex(chain.roots[h]!),
    reads: await Promise.all(positions.map(read)),
  };
}

// Started at 8, so the manifest of height 8 is in the window for the walk past leaves.
run.core.head(chain.head, 8);
await run.core.idle();
await follow(run.core, 9, FIRST);
const full = Array.from({ length: GROUP_SIZE }, (_, p) => p).find((p) => chain.coins[p]!.commitment[NODE_BYTES - 1] !== 0)!;
const open = Number(chain.lastCoin("A", FIRST).coin.mtIndex);
const first = await height(FIRST, [full, open]);
await follow(run.core, FIRST + 1, LATER);
const later = await height(LATER, [open, Number(chain.lastCoin("B", LATER).coin.mtIndex)]);

/** Every candidate a walk checked, with what its group's slot held. */
async function walkAt(manifest: Manifest, spendsHeight: number): Promise<Record<string, unknown>> {
  const checked: Record<string, unknown>[] = [];
  const names = ["A", "B", "C", "D"].filter((n) => chain.coins[chain.chains.get(n)![0]!]!.height <= manifest.height);
  const walk = await walkChains(chain, names, manifest, groupsAt, { spendsHeight });
  // The coins read again, each with its slot, in the call's order.
  for (const call of walk.calls) {
    const groups = await groupsAt(manifest, call);
    for (const g of groups) {
      const slot = g.position % GROUP_SIZE;
      const held = g.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES);
      checked.push({ position: g.position, group: g.place.group, slot, held: hex(held) });
    }
  }
  return {
    height: manifest.height,
    leaves: treeSize(manifest, "paths"),
    spendsHeight,
    calls: walk.calls,
    reads: checked,
    chains: walk.chains.map((c) => ({
      name: c.name,
      first: chain.chains.get(c.name)![0],
      steps: c.steps,
      dropped: c.dropped,
      status: c.status,
      position: c.position,
      commitment: hex(fieldBytes(ledger.dustCommitment(c.coin))),
      group: Math.floor(c.position / GROUP_SIZE),
      slot: c.position % GROUP_SIZE,
    })),
  };
}

const atHead = await walkAt(latest(), LATER);
const manifest8 = parseManifest("mod-dust", Buffer.from(run.core.published().manifestAt(8)!.bytes).toString("utf8"), [IPIR_SP_1]);
const pastLeaves = await walkAt(manifest8, LATER);
await run.core.close();
await db.close();
rmSync(folder, { recursive: true, force: true });

writeFileSync(
  new URL("./groups.json", OUT),
  `${JSON.stringify(
    {
      about:
        "The tests' Dust commitment tree (first coins and spends made with the vendored ledger package, from the era's first " +
        "block 3) served by mod-dust-paths: at height 10 (565 commitments: groups 0 and 1 full, group 2 filling with 53) a " +
        "position of the full group 0 whose commitment's byte 31 is not 0, and the wallet's coin A2 in the open group; at " +
        "height 13 (775 commitments: groups 0 to 2 full, group 3 filling with 7) A2 again, its group closed, and the " +
        "wallet's coin B2 in the open group. Each read gives its place (pathOf: group, slot, table, row, the record's two " +
        "column blocks and first column), the record cut from the decoded row (at this shape a row holds one group, so the " +
        "row's 4,096 cells are the record's 8,192 bytes, two little-endian bytes a cell), the 32 siblings from the leaf's " +
        "level up with their directions, and the root, which is the manifest's paths.root and the ledger's own root of that " +
        "height (ledgerRoot). A leaf is a commitment's bytes 0 to 30; the record keeps all 32. filePaths is file/paths at the " +
        "height: the closed roots.",
      profile: IPIR_SP_1.name,
      eraFirstHeight: chain.first,
      heights: [first, later],
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  new URL("./check.json", OUT),
  `${JSON.stringify(
    {
      about:
        "The wallet's check of its four Dust chains (A, B, C, D) in the tests' chain, through the group table of paths. " +
        "The walk needs no call: from each chain's first coin, every spend entry after a coin's position whose 4 bytes are " +
        "the coin's nullifier's opens a branch, the coin that spend would have made derived and walked on in turn. Every " +
        "coin reached, each chain's first coin with them, is read in one padded call (calls: one list), and a coin passes " +
        "when its group's slot holds the commitment the wallet derived (all 32 bytes); a chain ends at the coin reached " +
        "through coins that passed from which no coin passed. headWalk: at height 13 with its spend entries; the coins 200 " +
        "and 773 (from another owner's entries sharing A's and A2's 4 bytes) and 422 (sharing C's, a coin never spent) fail, " +
        "the chains end at A2 (523), B2 (774), C (90) and D (771). pastLeaves: the paths of height 8 (422 leaves) with the " +
        "spend entries of height 13: the coins at or past 422 are not read, not checkable yet. reads gives each position " +
        "read, its group and slot, and the 32 bytes the slot held.",
      profile: IPIR_SP_1.name,
      headWalk: atHead,
      pastLeaves,
    },
    null,
    2,
  )}\n`,
);
console.log(`groups.json: positions ${full}, ${open}; check.json: ${(atHead.calls as unknown[][])[0]!.length} positions in the call at the head`);
