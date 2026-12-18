import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { fileEtag } from "../../../src/private-sync/tables/files/index.js";
import {
  firstCoinChangesOf,
  firstCoinMatches,
  IPIR_SP_1,
  type Manifest,
  placeKey,
  recordOfRow,
} from "../../../src/private-sync/tables/index.js";
import type { StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { follow, tempFolder } from "../../private-sync/tables/module/harness.js";
import { TEST_PROFILE } from "../../private-sync/tables/module/model.js";
import { fileOnDisk, firstCoinsCore, firstCoinsGenesis } from "./core.js";
import { FirstCoinWorld } from "./fixture-world.js";
import { readVector, type Side, send, writeVector } from "../../private-sync/http-vectors.js";
import { elementBytes } from "./ledger.js";
import { serve } from "./wallet.js";

/**
 * The vectors `fixture-world.json` and `rows.json` of `docs/private-sync/dust/first-coins.md`, made from the fixture
 * world and checked against `mod-dust`'s core serving it (the stand-in engine): at each height the map and the change
 * log equal the vector's bytes, `entries` and `etag`s; the wallet's matches, records and change-log range are the
 * vector's; a record's row at `ipir-sp-1`, its place and its cells as the table serves them, before and after the
 * record is rewritten; and HTTP/1.1 exchanges with UmbraDB's listener, sent byte for byte: a range of each file, a
 * `412` for an earlier height's `etag`, and the `404` when the name is absent. `UMBRADB_WRITE_VECTORS=1` writes them
 * again; otherwise they must be what the code gives.
 */

const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const WORLD_FILE = new URL("../../private-sync/vectors/first-coins/fixture-world.json", import.meta.url);
const ROWS_FILE = new URL("../../private-sync/vectors/first-coins/rows.json", import.meta.url);
const VECTORS = fileURLToPath(new URL("../../private-sync/vectors/first-coins/", import.meta.url));

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function check(file: URL, vector: unknown): void {
  const text = `${JSON.stringify(vector, null, 1)}\n`;
  if (WRITE) writeFileSync(file, text);
  expect(readFileSync(file, "utf8")).toBe(text);
}

describe("the first-coins vectors", () => {
  it("fixture-world.json: the files at each height, and wallet A's matches, records and change-log range", async () => {
    const world = new FirstCoinWorld();
    const { chain } = world;
    // Each file's etag: of the core's genesis, the era's first block, mod-dust and the file's name.
    const genesis = firstCoinsGenesis(chain);
    const etag = (name: string, bytes: Uint8Array): string => fileEtag({ genesis, era: chain.era, module: "mod-dust", name }, sha256(bytes));
    const heights = Array.from({ length: chain.head - chain.era + 1 }, (_, i) => chain.era + i).map((h) => {
      const map = chain.mapAt(h);
      const log = chain.changesAt(h);
      return {
        height: h,
        map: hex(map),
        mapEntries: map.length / 4,
        mapEtag: etag("first-coins", map),
        changes: hex(log),
        changeEntries: log.length / 8,
        changesEtag: etag("first-coins-changes", log),
        firstCoinsBefore: h === chain.era ? 0 : chain.count(h - 1),
      };
    });
    const head = chain.head;
    const keyA = elementBytes(world.a.key);
    const matches = firstCoinMatches(chain.mapAt(head), [keyA]).map((m) => m.index);
    const held = chain.changesAt(world.away.from).length;
    const range = chain.changesAt(head).subarray(held);
    const vector = {
      about:
        "The first-coins fixture world of docs/private-sync/dust/first-coins.md: a test era beginning at block 2 whose first coins belong to two test wallets (A and B, Dust keys from fixed test seeds) among other owners', with a coin whose key shares A's 4 bytes, and Nights spent. Per height: the map and the change log (hex), their entries and etags (docs/private-sync/common/public-files.md: of the genesis below, era the era's first block, mod-dust and the file's name), and the date map's second counter (the first coins before the block). For wallet A at the last height: its key (32 bytes little-endian), every matching entry of the map (its own and the false match), its first coins' records, and the change log's range since its last sync at awayFrom with the entries of its own indexes (index, spent time in seconds since 1970). Written by test/features/mod-dust-first-coins/vectors.test.ts.",
      era: chain.era,
      genesis,
      heights,
      walletA: {
        key: hex(keyA),
        matches,
        own: world.own(world.a, head),
        falseMatches: world.indexes.falseMatch,
        records: Object.fromEntries(world.own(world.a, head).map((i) => [i, hex(chain.recordAt(i, head))])),
        awayFrom: world.away.from,
        changesHeld: held / 8,
        range: hex(range),
        ownChanges: firstCoinChangesOf(range, world.own(world.a, world.away.from)).map((c) => ({ index: c.index, spentTime: c.spentTime.toString() })),
      },
    };
    check(WORLD_FILE, vector);
    expect(matches).toEqual([...world.own(world.a, head), ...world.indexes.falseMatch].sort((x, y) => x - y));
    expect(vector.walletA.ownChanges.map((c) => c.index)).toEqual([world.indexes.a[0], world.indexes.a[2]]);

    // The core serving the world gives the vector's files, entries and etags at every height.
    const folder = tempFolder();
    const { core } = firstCoinsCore({ chain, folder: folder.path, spends: true });
    try {
      core.head(head);
      await follow(core, 0, head, (h) => {
        if (h < chain.era) return;
        const at = heights[h - chain.era]!;
        const names = core.published().latest!.manifest.names;
        expect([hex(fileOnDisk(core, "first-coins")), names["first-coins"]!.entries, names["first-coins"]!.etag]).toEqual([at.map, at.mapEntries, at.mapEtag]);
        expect([hex(fileOnDisk(core, "first-coins-changes")), names["first-coins-changes"]!.entries, names["first-coins-changes"]!.etag]).toEqual([at.changes, at.changeEntries, at.changesEtag]);
      });
    } finally {
      await core.close();
      folder.done();
    }
  }, 120_000);

  it("rows.json: a record's place and row at ipir-sp-1, its cells as served, before and after its record is rewritten", async () => {
    const world = new FirstCoinWorld();
    const { chain } = world;
    const index = world.indexes.a[2]!;
    const spentAt = chain.nightSpends.find((u) => u.index === index)!.height;
    const folder = tempFolder();
    const { core, engine } = firstCoinsCore({ chain, folder: folder.path, profile: IPIR_SP_1 });
    const rows: Record<string, unknown>[] = [];
    try {
      core.head(chain.head);
      await follow(core, 0, spentAt, (h) => {
        if (h !== spentAt - 1 && h !== spentAt) return;
        const manifest: Manifest = core.published().latest!.manifest;
        const entry = manifest.names["first-coins"]!;
        const place = placeKey(manifest, "first-coins", index);
        const table = core.follower!.name("first-coins").table(place.table)!.table as StandInTable;
        const cells = new Uint16Array(table.served * IPIR_SP_1.ring);
        for (let b = 0; b < table.served; b++) {
          const block = table.cellsOf(b);
          for (let c = 0; c < IPIR_SP_1.ring; c++) cells[b * IPIR_SP_1.ring + c] = block[c * table.rows + place.row]!;
        }
        const record = recordOfRow(IPIR_SP_1, 64, { rows: entry.rows!, tables: entry.tables! }, index, cells);
        expect(hex(record)).toBe(hex(chain.recordAt(index, h)));
        rows.push({
          height: h,
          entry: { entries: entry.entries, tables: entry.tables, rows: entry.rows, cols: entry.cols, changed: entry.changed },
          place: { table: place.table, row: place.row, slot: place.slot, block: place.firstBlock, columns: [place.firstColumn, place.firstColumn + 31] },
          cells: hex(new Uint8Array(cells.buffer)),
          record: hex(record),
        });
      });
    } finally {
      await core.close();
      folder.done();
    }
    expect((engine as unknown as { builds: unknown[] }).builds.length).toBeGreaterThan(0);
    check(ROWS_FILE, {
      about:
        "A first-coin record's row at the profile ipir-sp-1, from the first-coins fixture world served by mod-dust's core: per height, the manifest's first-coins entry (entries, tables, rows, cols, changed), the record's place (placeKey: table, row, slot, block, its 32 columns), the row's cells across the served blocks as a decoded answer gives them (u16 little-endian, hex), and the record cut from them (recordOfRow). The first height is the one before the record's Night was spent, the second the one that rewrote bytes 60 to 63. Written by test/features/mod-dust-first-coins/vectors.test.ts.",
      index,
      heights: rows,
    });
    const [before, after] = rows as { record: string; cells: string }[];
    expect(before!.record.slice(0, 120)).toBe(after!.record.slice(0, 120));
    expect(before!.record.slice(120)).toBe("ffffffff");
    expect(after!.record.slice(120)).not.toBe("ffffffff");
  }, 120_000);
  it("the HTTP exchanges: a range of each file, a 412 for an earlier etag, the 404 of an absent name", async () => {
    const world = new FirstCoinWorld();
    const { chain } = world;
    const request = (path: string, headers: readonly string[] = []): Side => ({
      head: [`GET /dust/${path} HTTP/1.1`, "Host: umbradb.example", ...headers],
      body: new Uint8Array(0),
    });
    const exchange = async (port: number, name: string, about: string, sent: Side): Promise<void> => {
      if (WRITE) writeFileSync(join(VECTORS, name), writeVector({ about, request: sent, response: await send(port, sent) }));
      const vector = readVector(readFileSync(join(VECTORS, name), "utf8"));
      expect(vector.about).toBe(about);
      expect(await send(port, vector.request), name).toEqual(vector.response);
    };
    for (const without of [false, true]) {
      const folder = tempFolder();
      const { core } = firstCoinsCore({ chain, folder: folder.path, spends: true, withoutFirstCoins: without });
      const http = await serve(core, TEST_PROFILE);
      try {
        core.head(chain.head);
        await follow(core, 0, chain.head);
        const port = Number(new URL(http.base).port);
        if (without) {
          await exchange(port, "absent.txt", "Without the first-coins submodule the name is not in the manifest: its file answers 404.", request("file/first-coins"));
          // Its query and masks routes, and the change log's file, answer 404 too; spends is served.
          const genesis = core.published().latest!.manifest.genesis;
          const query = await fetch(`${http.base}/${chain.head}/query/first-coins?genesis=${genesis}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(8) });
          expect(query.status).toBe(404);
          expect((await fetch(`${http.base}/${chain.head}/masks/first-coins/0/0?genesis=${genesis}`)).status).toBe(404);
          expect((await fetch(`${http.base}/file/first-coins-changes`)).status).toBe(404);
          expect((await fetch(`${http.base}/file/spends`)).status).toBe(200);
          continue;
        }
        const names = core.published().latest!.manifest.names;
        const etag = (name: string) => `If-Match: "${names[name]!.etag}"`;
        await exchange(port, "map-range.txt", "Entries 1 to 3 of the first-coins map at the latest height: bytes 4 to 15, If-Match its etag, 206.", request("file/first-coins", ["Range: bytes=4-15", etag("first-coins")]));
        await exchange(
          port,
          "changes-range.txt",
          "Entries 2 to 4 of the change log at the latest height: bytes 16 to 39, If-Match its etag, 206.",
          request("file/first-coins-changes", ["Range: bytes=16-39", etag("first-coins-changes")]),
        );
        const latest = core.published().latest!.manifest;
        const earlier = fileEtag({ genesis: latest.genesis, era: latest.eraFirstHeight!, module: "mod-dust", name: "first-coins" }, sha256(chain.mapAt(chain.head - 3)));
        await exchange(
          port,
          "map-moved-on.txt",
          "The map read with an earlier height's etag: 412, none of its bytes, the current etag.",
          request("file/first-coins", ["Range: bytes=4-15", `If-Match: "${earlier}"`]),
        );
      } finally {
        await http.server.close();
        await core.close();
        folder.done();
      }
    }
  }, 120_000);
});
