import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_ZSWAP_ROWS } from "../../../src/features/mod-shielded-paths/rows.js";
import { GROUP_SIZE, groupRootOf, type MerklePath, NODE_BYTES, type TreeHash, UpperMemo } from "../../../src/private-sync/merkle/index.js";
import { AppendOnlyFile } from "../../../src/private-sync/tables/files/index.js";
import { IPIR_SP_1, type Manifest, masksToDownload } from "../../../src/private-sync/tables/index.js";
import type { ModuleApiServer } from "../../../src/runner/api-socket.js";
import { hex, ZERO } from "../../private-sync/merkle/fake-hash.js";
import type { StandInEngine, StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { bytesOf, tempFolder } from "../../private-sync/tables/module/harness.js";
import { standInDecode } from "../../private-sync/tables/module/paths/group-table.js";
import { follow, type PathsCore, pathsCore } from "./core.js";
import { ROWS_BACKENDS, type RowsDatabase } from "./databases.js";
import { LedgerChain, ledgerHash } from "./ledger-chain.js";
import { type Asked, PathWallet, serve, STAND_IN_SCHEME } from "./wallet.js";

/**
 * The acceptance of `mod-shielded-paths` in the default run: `mod-shielded`'s core with this submodule's builder and the
 * stand-in of `commitments`, over a ledger chain's rows in `core-ledger-state`'s own tables on each backend, the
 * stand-in engine at `ipir-sp-1`, served by UmbraDB's own listener. A wallet reads the manifest, `file/paths` from the
 * count it holds, the masks of every block of `paths` served, and its coin's group in a padded call; cuts the
 * record from the decoded row, checks its slot, assembles the path against the manifest's `root`; and the chain state
 * takes the spend built from that path alone. At every height of the window, for a coin in a full group and one in the
 * group still filling; refreshed at a newer height; assembled with no call at later heights from a full group's record
 * held; a coin received in the last block; the roots and the file at every
 * height; one column block changed per half; a failure at a block; absence; two servers; and what a read shows.
 */

/** Two full groups and an open one past the start, then a third group closed: 809 coins over 14 blocks. */
const COUNTS = [0, 5, 120, 0, 140, 7, 250, 1, 60, 2, 0, 4, 190, 30] as const;
const START = 2;
const CHUNKS = { commitments: 2000, paths: 8 };

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

let chain: LedgerChain;
beforeAll(() => {
  chain = new LedgerChain("paths acceptance");
  chain.add(...COUNTS);
}, 120_000);

/** A hash that counts its node hashes. */
function counting(hash: TreeHash): TreeHash & { nodes: number } {
  const counted = { nodes: 0, leaf: (v: Uint8Array) => hash.leaf(v), node: (l: Uint8Array, r: Uint8Array) => (counted.nodes++, hash.node(l, r)) };
  return counted;
}

/** What each backend served at the head, for the backends' comparison. */
const atHead: Record<string, { file: string; root: string; openRoot: string }> = {};

describe.each(ROWS_BACKENDS)("mod-shielded-paths on $name, a wallet's path accepted by the ledger", (backend) => {
  let db: RowsDatabase;
  let run: PathsCore;
  let http: { server: ModuleApiServer; base: string };
  /** Per height, the column blocks of the paths table compiled for it. */
  const compiled = new Map<number, number[]>();

  const decoder = (manifest: Manifest) => (read: Parameters<typeof standInDecode>[3]) =>
    standInDecode(run.core.follower!.name("paths").table(read.place.place.table)!.table as StandInTable, IPIR_SP_1, manifest, read);

  beforeAll(async () => {
    await backend.start();
    db = await backend.database(chain);
    await db.write(chain);
    run = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: folder(), reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS });
    run.core.head(chain.head, START);
    await run.core.idle();
    const engine = run.engine as StandInEngine;
    await follow(run.core, START + 1, chain.head, (h) => {
      const number = (run.core.follower!.name("paths").table(0)!.table as StandInTable).number;
      // Every block of the paths table compiled by a preparation so far.
      compiled.set(h, engine.compiles.filter((c) => c.table === number && c.by === "prepare").map((c) => c.block));
    });
    http = await serve(run.core, IPIR_SP_1);
  }, 240_000);
  afterAll(async () => {
    await http?.server.close();
    await run?.core.close();
    await db?.close();
    await backend.stop();
  }, 60_000);

  it("publishes at every height the stored root, the open group's root, and a file of each full group's root", async () => {
    const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    for (let h = START; h <= chain.head; h++) {
      const manifest = await wallet.manifest(h);
      const size = chain.sizes[h]!;
      expect(manifest.names.commitments!.entries).toBe(size);
      const entry = manifest.names.paths!;
      expect(entry.root, `root at ${h}`).toBe(hex(chain.roots[h]!));
      const full = Math.floor(size / GROUP_SIZE);
      const record = (g: number): Uint8Array => {
        const out = new Uint8Array(GROUP_SIZE * NODE_BYTES);
        for (let p = g * GROUP_SIZE; p < Math.min(size, (g + 1) * GROUP_SIZE); p++) out.set(chain.coins[p]!.commitment, (p - g * GROUP_SIZE) * NODE_BYTES);
        return out;
      };
      expect(entry.openRoot, `openRoot at ${h}`).toBe(size % GROUP_SIZE === 0 ? hex(ZERO) : hex(groupRootOf(ledgerHash, record(full), size % GROUP_SIZE)));
      await wallet.refreshRoots(manifest);
      for (let g = 0; g < full; g++) expect(hex(wallet.roots.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES)), `group ${g}`).toBe(hex(groupRootOf(ledgerHash, record(g), GROUP_SIZE)));
    }
    const file = await bytesOf(run.core.published().file("paths"));
    expect(file.length).toBe(3 * NODE_BYTES);
    const latest = run.core.published().latest!.manifest.names.paths!;
    atHead[backend.name] = { file: hex(file), root: latest.root!, openRoot: latest.openRoot! };
  });

  it("gives a path the ledger accepts, at every height of the window, for a coin in a full group and one in the group still filling", async () => {
    const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    let spends = 0;
    for (let h = START; h <= chain.head; h++) {
      const manifest = await wallet.manifest(h);
      await wallet.refreshRoots(manifest);
      expect((await wallet.downloadMasks(manifest)).length).toBe(2);
      const size = chain.sizes[h]!;
      const full = Math.floor(size / GROUP_SIZE);
      const positions: number[] = [];
      if (full > 0) positions.push(chain.ownedIn(0, 100, 256));
      if (size % GROUP_SIZE > 1) positions.push(chain.ownedIn(1, full * GROUP_SIZE, size));
      for (const position of positions) {
        const { record } = await wallet.readGroup(manifest, position, STAND_IN_SCHEME, decoder(manifest));
        const path = wallet.assemble(manifest, position, record, chain.coins[position]!.commitment);
        expect(hex(path.root), `the path of ${position} at ${h}`).toBe(hex(chain.roots[h]!));
        expect(() => chain.spend(path), `the spend of ${position} at ${h}`).not.toThrow();
        spends++;
      }
    }
    expect(spends).toBeGreaterThan(2 * (chain.head - START) - 4);
  });

  it("refuses, in the wallet's check, a record with a value changed or another group's record; a spend forced from a changed path is refused by the chain", async () => {
    const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    const manifest = await wallet.manifest(chain.head);
    await wallet.refreshRoots(manifest);
    const position = chain.ownedIn(1, 300, 512);
    const { record } = await wallet.readGroup(manifest, position, STAND_IN_SCHEME, decoder(manifest));
    const changed = Uint8Array.from(record);
    changed[5 * NODE_BYTES] = changed[5 * NODE_BYTES]! ^ 1;
    expect(() => wallet.assemble(manifest, position, changed, chain.coins[position]!.commitment)).toThrow(/does not hash to its published root/);
    const other = await wallet.readGroup(manifest, chain.ownedIn(1, 0, 256), STAND_IN_SCHEME, decoder(manifest));
    expect(() => wallet.assemble(manifest, position, other.record, chain.coins[position]!.commitment)).toThrow(/does not hold the wallet's commitment/);
    const path = wallet.assemble(manifest, position, record, chain.coins[position]!.commitment);
    for (const level of [0, 7, 8, 20]) {
      const siblings = path.siblings.map((s, l) => (l === level ? Uint8Array.from(s, (b, i) => (i === 0 ? b ^ 1 : b)) : s));
      expect(() => chain.spend(path, chain.state, siblings), `level ${level}`).toThrow(/unknown coin tree root/);
    }
  });

  it("refreshes a path read before its group closed: the old one no longer leads to the newer root, the new one does, and only it is taken once the old root left the history", async () => {
    // Height 4: group 1 holds 9 positions; by the head it closed, and group 2 after it.
    const h1 = 4;
    const position = chain.ownedIn(0, 256, chain.sizes[h1]!);
    const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    const first = await wallet.manifest(h1);
    await wallet.refreshRoots(first);
    const old = await wallet.readGroup(first, position, STAND_IN_SCHEME, decoder(first));
    const oldPath = wallet.assemble(first, position, old.record, chain.coins[position]!.commitment);
    expect(hex(oldPath.root)).toBe(hex(chain.roots[h1]!));

    const later = await wallet.manifest(chain.head);
    // The old path's root is not the newer manifest's: the wallet's check refuses it there.
    expect(later.names.paths!.root).not.toBe(hex(oldPath.root));
    // The new entries only: groups 1 and 2.
    expect(await wallet.refreshRoots(later)).toBe(2);
    const fresh = await wallet.readGroup(later, position, STAND_IN_SCHEME, decoder(later));
    const refreshed = wallet.assemble(later, position, fresh.record, chain.coins[position]!.commitment);
    expect(hex(refreshed.root)).toBe(hex(chain.roots[chain.head]!));
    expect(refreshed.siblings.slice(0, 8).map(hex)).not.toEqual(oldPath.siblings.slice(0, 8).map(hex));

    // Both taken while both roots are in the history; once the time passed the older root's time to live, only the new.
    expect(() => chain.spend(oldPath)).not.toThrow();
    expect(() => chain.spend(refreshed)).not.toThrow();
    const expired = chain.later(600, 60n);
    expect(() => chain.spend(oldPath, expired)).toThrow(/unknown coin tree root/);
    expect(() => chain.spend(refreshed, expired)).not.toThrow();
  });

  it("refreshes a path whatever its group was: a coin in a full group and one in the group still filling send the same requests, the group read again in a padded call", async () => {
    // Height 4: group 0 full, group 1 holding 9 positions; by the head both are full.
    const h1 = 4;
    const sent: Asked[][] = [];
    for (const position of [chain.ownedIn(0, 0, GROUP_SIZE), chain.ownedIn(0, GROUP_SIZE, chain.sizes[h1]!)]) {
      const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
      const first = await wallet.manifest(h1);
      await wallet.refreshRoots(first);
      await wallet.downloadMasks(first);
      const { record } = await wallet.readGroup(first, position, STAND_IN_SCHEME, decoder(first));
      const before = wallet.asked.length;
      const { path } = await wallet.refresh(chain.head, position, chain.coins[position]!.commitment, { manifest: first, record }, STAND_IN_SCHEME, decoder);
      expect(hex(path.root), `the refreshed path of ${position}`).toBe(hex(chain.roots[chain.head]!));
      expect(() => chain.spend(path)).not.toThrow();
      sent.push(wallet.asked.slice(before));
    }
    // The same routes, ranges and call sizes for both: nothing tells the server whether a group was still filling.
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]!.map((q) => `${q.method} ${q.path.replace(/\?.*/, "")}`)).toEqual([
      `GET ${chain.head}/manifest`,
      "GET file/paths",
      `GET ${chain.head}/masks/paths/0/0`,
      `GET ${chain.head}/masks/paths/0/1`,
      `POST ${chain.head}/query/paths`,
    ]);
  });

  it("rebuilds with no call the path of a coin whose group was full when read, against the root of any later height, from the record held and that height's public roots; the ledger takes it once the read's root has left its history", async () => {
    // Height 4: group 0 full, group 1 holding 9 positions. By the head groups 1 and 2 have filled and group 3 holds 41.
    const h1 = 4;
    const position = chain.ownedIn(0, 100, GROUP_SIZE);
    const own = chain.coins[position]!.commitment;
    const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    const first = await wallet.manifest(h1);
    await wallet.refreshRoots(first);
    await wallet.downloadMasks(first);
    const { record } = await wallet.readGroup(first, position, STAND_IN_SCHEME, decoder(first));
    const read = wallet.assemble(first, position, record, own);
    expect(hex(read.root)).toBe(hex(chain.roots[h1]!));

    // At each later height: that height's manifest and the file's new entries, both public, and the record held.
    const before = wallet.asked.length;
    const rebuilt = new Map<number, MerklePath>();
    for (let h = h1 + 1; h <= chain.head; h++) {
      const manifest = await wallet.manifest(h);
      await wallet.refreshRoots(manifest);
      const path = wallet.assemble(manifest, position, record, own);
      expect(hex(path.root), `the path rebuilt at ${h}`).toBe(hex(chain.roots[h]!));
      expect(() => chain.spend(path), `the spend rebuilt at ${h}`).not.toThrow();
      rebuilt.set(h, path);
    }
    const sent = wallet.asked.slice(before);
    const calls = sent.filter((q) => q.method === "POST");
    expect(calls).toEqual([]);
    expect(new Set(sent.map((q) => q.path.replace(/^\d+\//, "")))).toEqual(new Set(["manifest", "file/paths"]));

    // The same path as a wallet that reads the group at the head; it spends after the read's root has expired.
    const reader = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    const head = await reader.manifest(chain.head);
    await reader.refreshRoots(head);
    const fresh = await reader.readGroup(head, position, STAND_IN_SCHEME, decoder(head));
    expect(Buffer.from(fresh.record).equals(Buffer.from(record))).toBe(true);
    const atHeadPath = rebuilt.get(chain.head)!;
    expect(atHeadPath.siblings.map(hex)).toEqual(reader.assemble(head, position, fresh.record, own).siblings.map(hex));
    const expired = chain.later(600, 60n);
    expect(() => chain.spend(read, expired)).toThrow(/unknown coin tree root/);
    expect(() => chain.spend(atHeadPath, expired)).not.toThrow();

    // A coin whose group was still filling at the read: once the group took more positions, the record held no longer
    // hashes to its group's root, and the group is read again.
    const filling = chain.ownedIn(0, GROUP_SIZE, chain.sizes[h1]!);
    const early = await wallet.readGroup(first, filling, STAND_IN_SCHEME, decoder(first));
    expect(() => wallet.assemble(head, filling, early.record, chain.coins[filling]!.commitment)).toThrow(/does not hash to its published root/);
  });

  it("refreshes with a memo of the full groups left of the path: fewer hashes, the same path", async () => {
    // Height 7: group 2 still filling, groups 0 and 1 to its left (one node above them, kept by the memo).
    const h1 = 7;
    const position = chain.ownedIn(1, 512, chain.sizes[h1]!);
    const memoHash = counting(ledgerHash);
    const plainHash = counting(ledgerHash);
    const withMemo = new PathWallet(http.base, IPIR_SP_1, memoHash);
    const plain = new PathWallet(http.base, IPIR_SP_1, plainHash);
    const tree = { name: "test/zswap" };
    const memo = new UpperMemo(tree);
    const first = await withMemo.manifest(h1);
    await withMemo.refreshRoots(first);
    const old = await withMemo.readGroup(first, position, STAND_IN_SCHEME, decoder(first));
    withMemo.assemble(first, position, old.record, chain.coins[position]!.commitment, { memo, tree });
    expect(memo.size).toBeGreaterThan(0);
    const later = await withMemo.manifest(chain.head);
    await withMemo.refreshRoots(later);
    await plain.refreshRoots(later);
    const fresh = await withMemo.readGroup(later, position, STAND_IN_SCHEME, decoder(later));
    memoHash.nodes = 0;
    plainHash.nodes = 0;
    const refreshed = withMemo.assemble(later, position, fresh.record, chain.coins[position]!.commitment, { memo, tree });
    const whole = plain.assemble(later, position, fresh.record, chain.coins[position]!.commitment);
    expect(refreshed.siblings.map(hex)).toEqual(whole.siblings.map(hex));
    expect(hex(refreshed.root)).toBe(hex(chain.roots[chain.head]!));
    expect(memoHash.nodes).toBeLessThan(plainHash.nodes);
    expect(() => chain.spend(refreshed)).not.toThrow();
  });

  it("serves a coin received in the last block: its group's record holds the commitments so far and zeros after, its root is openRoot, and its path is taken", async () => {
    const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    const h = chain.head;
    const manifest = await wallet.manifest(h);
    await wallet.refreshRoots(manifest);
    const position = chain.sizes[h]! - 1;
    expect(position).toBeGreaterThanOrEqual(chain.firstOf(h));
    const { record } = await wallet.readGroup(manifest, position, STAND_IN_SCHEME, decoder(manifest));
    const filled = chain.sizes[h]! % GROUP_SIZE;
    expect(record.subarray(filled * NODE_BYTES).every((b) => b === 0)).toBe(true);
    expect(hex(groupRootOf(ledgerHash, record, filled))).toBe(manifest.names.paths!.openRoot);
    const path = wallet.assemble(manifest, position, record, chain.coins[position]!.commitment);
    expect(() => chain.spend(path)).not.toThrow();
  });

  it("compiles one column block for leaves inside one half of a group, two for leaves across halves; the other block's masks keep their bytes", async () => {
    // Positions 265 to 271 (half 0 of group 1); 272 to 521 (both halves of group 1, half 0 of group 2); 522; 523 to 582;
    // 583 to 584; none; 585 to 588; 589 to 778 (halves 0 and 1 of group 2, half 0 of group 3); 779 to 808.
    const expected: Record<number, number[]> = { 3: [], 4: [0, 1], 5: [0], 6: [0, 1], 7: [0], 8: [0], 9: [0], 10: [], 11: [0], 12: [0, 1], 13: [0] };
    const per = new Map<number, number[]>();
    let seen = 0;
    for (let h = START + 1; h <= chain.head; h++) {
      const all = compiled.get(h)!;
      per.set(h, [...new Set(all.slice(seen))].sort());
      seen = all.length;
    }
    expect(Object.fromEntries(per)).toEqual(expected);
    const masks = async (h: number, block: number): Promise<string> => hex((await run.core.masks.masks({ name: "paths", table: 0, block, height: h })));
    // Height 5 changed block 0 only: block 1's masks are those of height 4.
    expect(await masks(5, 1)).toBe(await masks(4, 1));
    expect(await masks(5, 0)).not.toBe(await masks(4, 0));
  });

  it("asks nothing that names a position or a group: calls for two groups at a height have one size, and every block's masks are read", async () => {
    const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
    const manifest = await wallet.manifest(chain.head);
    const a = await wallet.readGroup(manifest, 10, STAND_IN_SCHEME, decoder(manifest));
    const b = await wallet.readGroup(manifest, 700, STAND_IN_SCHEME, decoder(manifest));
    expect(a.place.group).not.toBe(b.place.group);
    expect(a.callBytes).toBe(b.callBytes);
    expect((await wallet.downloadMasks(manifest)).length).toBe(masksToDownload(manifest, ["paths"]).length);
    const routes = wallet.asked.map((q) => q.path.replace(/\?.*/, ""));
    expect(routes).toEqual([
      `${chain.head}/manifest`,
      `${chain.head}/query/paths`,
      `${chain.head}/query/paths`,
      `${chain.head}/masks/paths/0/0`,
      `${chain.head}/masks/paths/0/1`,
    ]);
  });
});

describe("mod-shielded-paths on both backends", () => {
  it("served the same file, root and openRoot at the head", () => {
    const names = ROWS_BACKENDS.map((b) => b.name);
    expect(Object.keys(atHead).sort()).toEqual([...names].sort());
    expect(atHead[names[1]!]).toEqual(atHead[names[0]!]);
  });
});

describe("mod-shielded-paths on PGlite: failures, absence, restarts and two servers", () => {
  const backend = ROWS_BACKENDS[0]!;

  async function database(): Promise<RowsDatabase> {
    const db = await backend.database(chain);
    await db.write(chain);
    return db;
  }

  it("is dropped at a block whose stored root the tree does not reach: paths leaves the manifest, its routes answer 404, commitments stays", async () => {
    const db = await database();
    // The tree after block 6 stored with another root: a row at 6 with the size the tree has there.
    await db.run(
      "INSERT INTO core_ledger_state.zswap_tree (height, first_free, root) SELECT 6, first_free, $1 FROM core_ledger_state.zswap_tree " +
        "WHERE height <= 6 ORDER BY height DESC LIMIT 1 ON CONFLICT (height) DO UPDATE SET root = EXCLUDED.root",
      [Uint8Array.of(0)],
    );
    const run = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: folder(), reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS });
    run.core.head(chain.head, START);
    await run.core.idle();
    await follow(run.core, START + 1, 6);
    const http = await serve(run.core, IPIR_SP_1);
    try {
      expect(run.core.published().manifestAt(5)!.manifest.names.paths).toBeDefined();
      const at6 = run.core.published().manifestAt(6)!.manifest;
      expect(at6.names.paths).toBeUndefined();
      expect(at6.names.commitments!.entries).toBe(chain.sizes[6]);
      expect(run.logs.some((line) => /mod-shielded-paths is dropped at block 6: .*the stored root is 0{64}/.test(line))).toBe(true);
      const genesis = at6.genesis;
      expect((await fetch(`${http.base}/file/paths`)).status).toBe(404);
      expect((await fetch(`${http.base}/6/masks/paths/0/0?genesis=${genesis}`)).status).toBe(404);
      expect((await fetch(`${http.base}/6/query/paths?genesis=${genesis}`, { method: "POST", body: new Uint8Array(8) })).status).toBe(404);
      expect((await fetch(`${http.base}/file/commitments`)).status).toBe(200);
    } finally {
      await http.server.close();
      await run.core.close();
      await db.close();
    }
  });

  it("leaves paths out without commitments, though it started; serves commitments without it", async () => {
    const db = await database();
    const without = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: folder(), reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS, withoutCommitments: true });
    without.core.head(chain.head, 6);
    await without.core.idle();
    expect(without.core.published().latest!.manifest.names.paths).toBeUndefined();
    expect(without.core.report().submodules["mod-shielded-paths"]).toEqual({ running: true });
    expect(without.core.report().names.find((n) => n.name === "paths")!.reason).toMatch(/its tree's size is commitments's, which is absent/);
    await without.core.close();
    const alone = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: folder(), reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS, withoutPaths: true });
    alone.core.head(chain.head, 6);
    await alone.core.idle();
    expect(alone.core.published().latest!.manifest.names.commitments!.entries).toBe(chain.sizes[6]);
    await alone.core.close();
    await db.close();
  });

  it("gives equal files and roots from one run, a late start, restarts at three heights (one in the block closing a group) and a second server", async () => {
    const db = await database();
    const one = folder();
    const base = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: one, reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS });
    base.core.head(chain.head, START);
    await base.core.idle();
    const seen = new Map<number, { file: string; root: string; openRoot: string }>();
    const take = async (core: PathsCore["core"]): Promise<{ file: string; root: string; openRoot: string }> => {
      const state = core.published();
      const entry = state.latest!.manifest.names.paths!;
      return { file: hex(await bytesOf(state.file("paths"))), root: entry.root!, openRoot: entry.openRoot! };
    };
    await follow(base.core, START + 1, chain.head, async (h) => {
      seen.set(h, await take(base.core));
    });
    await base.core.close();

    // Restarted at 4, at 6 (the block that closes group 1) and at 9, in one folder.
    const restarted = folder();
    for (const [from, to] of [[4, 6], [6, 9], [9, chain.head]] as const) {
      const run = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: restarted, reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS });
      run.core.head(chain.head, from);
      await run.core.idle();
      expect(await take(run.core), `restarted at ${from}`).toEqual(seen.get(from));
      await follow(run.core, from + 1, to, async (h) => expect(await take(run.core), `at ${h} after a restart at ${from}`).toEqual(seen.get(h)));
      await run.core.close();
    }
    // A second server started late: a first start hashing every full group.
    const late = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: folder(), reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS });
    late.core.head(chain.head, 11);
    await late.core.idle();
    expect(late.paths.startReport).toMatchObject({ height: 11, groupsHashed: 2, rootsInFile: 0 });
    for (let h = 11; h <= chain.head; h++) {
      if (h > 11) await follow(late.core, h, h);
      expect(await take(late.core), `the second server at ${h}`).toEqual(seen.get(h));
    }
    await late.core.close();
    await db.close();
  });

  it("refuses at its start a stored file whose roots are not the chain's: paths is absent, the other names served", async () => {
    const db = await database();
    const at = folder();
    const first = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: at, reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS });
    first.core.head(chain.head, 6);
    await first.core.idle();
    await first.core.close();
    // The file written again whole, its record with it: two roots at the height that closed them, group 0's not the chain's.
    const own = join(at, "mod-shielded-paths");
    rmSync(join(own, "paths"));
    rmSync(join(own, "paths.json"));
    const file = await AppendOnlyFile.open(own, "paths");
    const roots = new Uint8Array(2 * NODE_BYTES).fill(7);
    await file.append(6, roots);
    await file.close();
    const run = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: at, reads: db.reads, profile: IPIR_SP_1, chunks: CHUNKS });
    run.core.head(chain.head, 8);
    await run.core.idle();
    const manifest = run.core.published().latest!.manifest;
    expect(manifest.height).toBe(8);
    expect(manifest.names.paths).toBeUndefined();
    expect(manifest.names.commitments).toBeDefined();
    expect(run.core.report().submodules["mod-shielded-paths"]!.reason).toMatch(/its start failed: mod-shielded-paths: the tree restored at height 8 has the root [0-9a-f]{64}, and the stored root is/);
    await run.core.close();
    await db.close();
  });
});
