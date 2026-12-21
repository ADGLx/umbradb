/**
 * Writes `groups.json` beside it: a ledger chain of real coins (the vendored `v9` package's Zswap chain state) with two
 * full groups and an open one, served by `mod-shielded`'s core with `mod-shielded-paths` over its rows in
 * `core-ledger-state`'s tables (PGlite) and the stand-in engine at `ipir-sp-1`. At two heights: the manifest as
 * published, `file/paths`, and for a position in a full group and one in the open group what a wallet reads and
 * computes; both positions again at the later height, as a refresh reads a coin's group whether it was full or still
 * filling (the open one's group closed since). The coins are drawn afresh at each run, so
 * the file changes when it is written again. Run by hand when the format changes:
 * `npx tsx test/private-sync/vectors/shielded-path/write-vectors.ts`. The test that reads it is
 * `test/features/mod-shielded-paths/vectors.test.ts`.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { STORED_ZSWAP_ROWS } from "../../../../src/features/mod-shielded-paths/sql.js";
import { GROUP_SIZE, merklePath, NODE_BYTES } from "../../../../src/private-sync/merkle/index.js";
import { IPIR_SP_1, pathOf, recordOfRow, treeSize } from "../../../../src/private-sync/tables/index.js";
import type { StandInTable } from "../../tables/follow/stand-in-engine.js";
import { rowCells } from "../../tables/module/paths/group-table.js";
import { follow, pathsCore } from "../../../features/mod-shielded-paths/core.js";
import { ROWS_BACKENDS } from "../../../features/mod-shielded-paths/databases.js";
import { LedgerChain, ledgerHash } from "../../../features/mod-shielded-paths/ledger-chain.js";

const COUNTS = [0, 200, 100, 0, 250, 30];
const FIRST = 2;
const LATER = 5;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const chain = new LedgerChain("shielded path vectors");
chain.add(...COUNTS);
const db = await ROWS_BACKENDS[0]!.database(chain);
await db.write(chain);
const folder = mkdtempSync(join(tmpdir(), "umbradb-path-vectors-"));
const run = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder, reads: db.reads, profile: IPIR_SP_1, chunks: { commitments: 2000, paths: 8 } });

/** What a wallet reads and computes for `position` at the height the core serves now. */
async function read(position: number): Promise<Record<string, unknown>> {
  const published = run.core.published().latest!;
  const manifest = published.manifest;
  const place = pathOf(manifest, "paths", position);
  const entry = manifest.names.paths!;
  const table = run.core.follower!.name("paths").table(place.place.table)!.table as StandInTable;
  const cells = rowCells(table, IPIR_SP_1, place.place.row);
  const record = recordOfRow(IPIR_SP_1, 8192, { rows: entry.rows!, tables: entry.tables! }, place.group, cells);
  const file = run.core.published().file("paths")!;
  const closedRoots = await file.read(0, file.size);
  const roots = { size: treeSize(manifest, "paths"), closedRoots, openRoot: Buffer.from(entry.openRoot!, "hex") };
  const path = merklePath(ledgerHash, roots, position, record, { expectedRoot: Buffer.from(entry.root!, "hex") });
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
    record: hex(record),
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

run.core.head(chain.head, FIRST);
await run.core.idle();
const full = chain.ownedIn(0, 100, GROUP_SIZE);
const open = chain.ownedIn(1, GROUP_SIZE + 20, chain.sizes[FIRST]!);
const first = await height(FIRST, [full, open]);
await follow(run.core, FIRST + 1, LATER);
const later = await height(LATER, [full, open]);
await run.core.close();
await db.close();
rmSync(folder, { recursive: true, force: true });

const out = {
  about:
    "A shielded tree of real coins (the ledger's Zswap chain state) served by mod-shielded-paths: at height 2 (300 " +
    "commitments: group 0 full, group 1 filling with 44) a coin in the full group and one in the open group; at height 5 " +
    "(580 commitments: groups 0 and 1 full, group 2 filling with 68) both coins again, as a refresh reads a coin's " +
    "group whether it was full or still filling: the full one's record unchanged, the open one's group closed. Each read " +
    "gives its place (pathOf: group, slot, table, row, the record's two column blocks and first column), the record cut " +
    "from the decoded row (at this shape a row holds one group, so the row's 4,096 cells are the record's 8,192 bytes, two " +
    "little-endian bytes a cell), the 32 siblings from the leaf's level up with their directions, and the root, which is " +
    "the manifest's paths.root and the ledger's own root of that height (ledgerRoot). filePaths is file/paths at the " +
    "height: the closed roots.",
  profile: IPIR_SP_1.name,
  heights: [first, later],
};
writeFileSync(new URL("./groups.json", import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
console.log(`groups.json: positions ${full} and ${open}; ${NODE_BYTES}-byte roots`);
