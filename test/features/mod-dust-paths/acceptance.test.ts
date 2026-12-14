import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_DUST_COMMITMENT_ROWS } from "../../../src/features/mod-dust-paths/rows.js";
import { GROUP_SIZE, groupRootOf, NODE_BYTES, type TreeHash, UpperMemo } from "../../../src/private-sync/merkle/index.js";
import { AppendOnlyFile } from "../../../src/private-sync/tables/files/index.js";
import { IPIR_SP_1, type Manifest, masksToDownload } from "../../../src/private-sync/tables/index.js";
import type { ModuleApiServer } from "../../../src/runner/api-socket.js";
import { hex, ZERO } from "../../private-sync/merkle/fake-hash.js";
import type { StandInEngine, StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { bytesOf, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ROWS_BACKENDS, type RowsDatabase } from "../../private-sync/tables/module/paths/databases.js";
import { standInDecode } from "../../private-sync/tables/module/paths/group-table.js";
import { PathWallet, STAND_IN_SCHEME, serve } from "../../private-sync/tables/module/paths/path-wallet.js";
import { type DustPathsCore, dustPathsCore, follow } from "./core.js";
import { blockSeconds, type DustChain, ledgerHash, rootBytes, testChain } from "./dust-chain.js";
import { type GroupReader, walkChains } from "./dust-wallet.js";

/**
 * The acceptance of `mod-dust-paths` in the default run: `mod-dust`'s core with this submodule's builder, over the
 * tests' Dust chain stored in the core modules' own tables on each backend, the stand-in engine at `ipir-sp-1`, served
 * by UmbraDB's own listener. At every height of the window a wallet walks its chains, every spend entry sharing a coin's
 * 4 bytes opening a branch, and checks every coin its walk reached in the one padded call it sends to `paths` at every
 * sync: the last coin of each chain passes, a coin derived from another owner's entry fails and is dropped, a coin past
 * `leaves` is not checkable yet, and what does not fit the call waits for the next sync. A fee paid with a path read from
 * a group (a coin in a full group and one in the group still filling, at the latest height and an earlier one) gives the
 * ledger's local state both stored roots, which a changed sibling does not, and a well-formed transaction (its form
 * only: no proof is made, and no root is compared with a node's root history). Then the roots and the
 * file at every height, the controls, a refresh with and without a memo, one column block changed per half, what a read
 * shows, a failure at a block, absence, restarts and a second server.
 */

const CHUNKS = { paths: 8 };

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

let chain: DustChain;
let START: number;
beforeAll(() => {
  chain = testChain("dust paths acceptance");
  START = chain.first;
}, 120_000);

/** A hash that counts its node hashes. */
function counting(hash: TreeHash): TreeHash & { nodes: number } {
  const counted = { nodes: 0, leaf: (v: Uint8Array) => hash.leaf(v), node: (l: Uint8Array, r: Uint8Array) => (counted.nodes++, hash.node(l, r)) };
  return counted;
}

/** Group `g`'s record at a tree of `size` positions, from the chain's commitments. */
function recordAt(g: number, size: number): Uint8Array {
  const out = new Uint8Array(GROUP_SIZE * NODE_BYTES);
  for (let p = g * GROUP_SIZE; p < Math.min(size, (g + 1) * GROUP_SIZE); p++) out.set(chain.coins[p]!.commitment, (p - g * GROUP_SIZE) * NODE_BYTES);
  return out;
}

/** What each backend served at the head, for the backends' comparison. */
const atHead: Record<string, { file: string; leaves: number; root: string; openRoot: string }> = {};

/** The wallet's chains whose first coin exists at `height`. */
const chainsAt = (height: number): string[] => ["A", "B", "C", "D"].filter((n) => chain.coins[chain.chains.get(n)![0]!]!.height <= height);

describe.each(ROWS_BACKENDS)("mod-dust-paths on $name: a chain's check and a fee paid with the path", (backend) => {
  let db: RowsDatabase;
  let run: DustPathsCore;
  let http: { server: ModuleApiServer; base: string };
  /** Per height, the column blocks of the paths table compiled for it. */
  const compiled = new Map<number, number[]>();

  const decoder = (manifest: Manifest) => (read: Parameters<typeof standInDecode>[3]) =>
    standInDecode(run.core.follower!.name("paths").table(read.place.place.table)!.table as StandInTable, IPIR_SP_1, manifest, read);
  const reader = (wallet: PathWallet): GroupReader => async (manifest, positions) =>
    (await wallet.readGroups(manifest, positions, STAND_IN_SCHEME, decoder(manifest))).groups;
  const wallet = (hash: TreeHash = ledgerHash): PathWallet => new PathWallet(http.base, IPIR_SP_1, hash, "mod-dust");

  beforeAll(async () => {
    await backend.start();
    db = await backend.database(chain);
    await db.write(chain);
    run = dustPathsCore({ rows: STORED_DUST_COMMITMENT_ROWS, hash: ledgerHash, folder: folder(), reads: db.reads, profile: IPIR_SP_1, first: chain.first, chunks: CHUNKS });
    run.core.head(chain.head, START);
    await run.core.idle();
    const engine = run.engine as StandInEngine;
    await follow(run.core, START + 1, chain.head, (h) => {
      const number = (run.core.follower!.name("paths").table(0)!.table as StandInTable).number;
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

  it("publishes at every height the stored size as leaves, the stored root, the open group's root, and a file of each full group's root", async () => {
    const w = wallet();
    for (let h = START; h <= chain.head; h++) {
      const manifest = await w.manifest(h);
      expect(manifest.eraFirstHeight).toBe(chain.first);
      const size = chain.sizes[h]!;
      const entry = manifest.names.paths!;
      expect([entry.leaves, entry.root], `at ${h}`).toEqual([size, hex(chain.roots[h]!)]);
      const full = Math.floor(size / GROUP_SIZE);
      expect(entry.openRoot, `openRoot at ${h}`).toBe(size % GROUP_SIZE === 0 ? hex(ZERO) : hex(groupRootOf(ledgerHash, recordAt(full, size), size % GROUP_SIZE)));
      await w.refreshRoots(manifest);
      expect(w.roots.length).toBe(full * NODE_BYTES);
      for (let g = 0; g < full; g++) expect(hex(w.roots.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES)), `group ${g}`).toBe(hex(groupRootOf(ledgerHash, recordAt(g, GROUP_SIZE * (g + 1)), GROUP_SIZE)));
    }
    const file = await bytesOf(run.core.published().file("paths"));
    expect(file.length).toBe(3 * NODE_BYTES);
    const latest = run.core.published().latest!.manifest.names.paths!;
    atHead[backend.name] = { file: hex(file), leaves: latest.leaves!, root: latest.root!, openRoot: latest.openRoot! };
  });

  it("answers each chain's check at every height of the window: the last coin passes, another owner's entry sharing its 4 bytes is dropped", async () => {
    const w = wallet();
    const latest = await w.manifest(chain.head);
    // The last coin of each chain at each height, and the candidates dropped (another owner's entries).
    const ends = (h: number): Record<string, number> => ({ A: h >= 10 ? 523 : h >= 7 ? 261 : 10, B: h >= 13 ? 774 : h >= 10 ? 524 : 50, C: 90, ...(h >= 13 ? { D: 771 } : {}) });
    for (let h = START; h <= chain.head; h++) {
      const manifest = await w.manifest(h);
      await w.downloadMasks(manifest);
      const names = chainsAt(h);
      const walk = await walkChains(chain, names, manifest, reader(w));
      const got = Object.fromEntries(walk.chains.map((c) => [c.name, c.position]));
      expect(got, `the last coins at ${h}`).toEqual(ends(h));
      for (const c of walk.chains) {
        expect(c.status, `${c.name} at ${h}`).toBe("checked");
        expect(hex(chain.coins[c.position]!.commitment)).toBe(hex(chain.lastCoin(c.name, h).commitment));
        expect(c.read!.position, `${c.name}'s group read at ${h}`).toBe(c.position);
      }
      const dropped = Object.fromEntries(walk.chains.map((c) => [c.name, c.dropped]));
      expect(dropped.A, `A's dropped at ${h}`).toEqual([...(h >= 6 ? [200] : []), ...(h >= 13 ? [773] : [])]);
      expect(dropped.C, `C's dropped at ${h}`).toEqual(h >= 9 ? [422] : []);
      expect(dropped.B).toEqual([]);
      expect(walk.calls, `the calls at ${h}`).toHaveLength(1);
    }
    // At the head: two entries share A's 4 bytes (200, another's; 261, its own) and one A2's (773, another's, though
    // A2 was never spent); one shares C's, which was never spent. Every coin the walk reached, each chain's start coin
    // with them, goes in one call: A2 is the last coin of A because it passed and 773, the only coin derived from it,
    // did not.
    const head = await walkChains(chain, chainsAt(chain.head), latest, reader(w));
    expect(head.calls).toEqual([[10, 200, 261, 523, 773, 50, 524, 774, 90, 422, 771]]);
  });

  it("leaves what does not fit one call to the next sync, which walks on from where each chain ended", async () => {
    const w = wallet();
    const latest = await w.manifest(chain.head);
    // Three rows of the table a call, taken chain by chain, each chain's start coin first: groups 0, 1 and 2, so 773,
    // 774 (group 3) and D (771, group 3) wait.
    const first = await walkChains(chain, chainsAt(chain.head), latest, reader(w), { requests: 3 });
    expect(first.calls).toEqual([[10, 200, 261, 523, 50, 524, 90, 422]]);
    expect(first.chains.map((c) => [c.name, c.status, c.position])).toEqual([
      ["A", "waiting", 523],
      ["B", "waiting", 524],
      ["C", "checked", 90],
      ["D", "waiting", 771],
    ]);
    // The next sync walks on from each chain's end: groups 2, 3 and 0, so C's coin from another owner's entry (422,
    // group 1) waits this time, C staying at its coin.
    const from = new Map(first.chains.map((c) => [c.name, c.coin]));
    const second = await walkChains(chain, chainsAt(chain.head), latest, reader(w), { requests: 3, from });
    expect(second.calls).toEqual([[523, 773, 524, 774, 90, 771]]);
    expect(second.chains.map((c) => [c.name, c.status, c.position])).toEqual([
      ["A", "checked", 523],
      ["B", "checked", 774],
      ["C", "waiting", 90],
      ["D", "checked", 771],
    ]);
    expect(second.chains[0]!.dropped).toEqual([773]);
  });

  it("sends one padded call at every sync whatever its chains did, of the size of a call for nothing", async () => {
    const w = wallet();
    for (let h = START; h <= chain.head; h++) {
      const manifest = await w.manifest(h);
      await w.downloadMasks(manifest);
      const before = w.asked.length;
      await walkChains(chain, chainsAt(h), manifest, reader(w));
      const posts = w.asked.slice(before).filter((q) => q.method === "POST");
      expect(posts.map((q) => q.path.replace(/\?.*/, "")), `the calls at ${h}`).toEqual([`${h}/query/paths`]);
      const none = await w.readGroups(manifest, [], STAND_IN_SCHEME, decoder(manifest));
      expect(posts[0]!.bytes, `the call's size at ${h}`).toBe(none.callBytes[0]);
    }
  });

  it("finds a coin past the tree's leaves not checkable yet, and a wallet with nothing to check sends a call of the same size", async () => {
    const w = wallet();
    const at8 = await w.manifest(8);
    // The spend entries of the head, the paths of height 8: A2 (523), B1 (524) and the entry sharing C's 4 bytes (422) are
    // at or past its 422 leaves.
    const walk = await walkChains(chain, ["A", "B", "C"], at8, reader(w), { spendsHeight: chain.head });
    expect(walk.chains.map((c) => [c.name, c.status, c.position])).toEqual([["A", "not-checkable", 261], ["B", "not-checkable", 50], ["C", "not-checkable", 90]]);
    const none = await w.readGroups(at8, [], STAND_IN_SCHEME, decoder(at8));
    const three = await w.readGroups(at8, [10, 261, 300], STAND_IN_SCHEME, decoder(at8));
    expect(none.calls).toBe(1);
    expect(none.callBytes).toEqual(three.callBytes);
  });

  it("pays a fee with the path, for a coin in a full group and one in the group still filling, at the latest height and an earlier one: the local state built from the path alone has both stored roots, one from a changed sibling has another, and the transaction is well formed", async () => {
    const w = wallet();
    const cases: [number, string, "full" | "open"][] = [
      [chain.head, "A", "full"],
      [chain.head, "B", "open"],
      [10, "C", "full"],
      [10, "A", "open"],
    ];
    for (const [h, name, kind] of cases) {
      const manifest = await w.manifest(h);
      w.roots = new Uint8Array(0);
      await w.refreshRoots(manifest);
      const stored = chain.lastCoin(name, h);
      const position = Number(stored.coin.mtIndex);
      const size = chain.sizes[h]!;
      expect(Math.floor(position / GROUP_SIZE) < Math.floor(size / GROUP_SIZE) ? "full" : "open", `${name} at ${h}`).toBe(kind);
      // The group comes from the sync's one call, which read every chain's last coin: no read is made for the fee.
      const calls = w.asked.length;
      const walk = await walkChains(chain, chainsAt(h), manifest, reader(w));
      const read = walk.chains.find((c) => c.name === name)!.read;
      expect(w.asked.slice(calls).filter((q) => q.method === "POST")).toHaveLength(1);
      const path = w.assemble(manifest, position, read!.record, stored.commitment);
      expect(hex(path.root)).toBe(hex(chain.roots[h]!));
      const local = chain.localState(stored, path, h);
      expect(hex(rootBytes(local.commitmentTreeRoot())), `the commitment root of ${name} at ${h}`).toBe(hex(chain.roots[h]!));
      expect(hex(rootBytes(local.generatingTreeRoot())), `the generation root at ${h}`).toBe(hex(chain.generationRoots[h]!));
      const ctime = new Date(blockSeconds(h) * 1000);
      const paid = chain.payFee(local, stored, ctime);
      expect(paid.fee).toBeGreaterThan(0n);
      expect(paid.vFee).toBeGreaterThanOrEqual(paid.fee);
      expect(() => chain.wellFormed(paid.transaction, ctime), `${name} at ${h}`).not.toThrow();
      // What ties the path to the chain is the comparison of the roots: a changed sibling gives another root. The
      // transaction's well-formedness is its form only (proofs not made, no root compared with a root history): a
      // transaction from the changed path is well formed too. A spend proved and accepted by a node is not shown here.
      for (const level of [3, 12]) {
        const siblings = path.siblings.map((s, l) => (l === level ? Uint8Array.from(s, (b, i) => (i === 0 ? b ^ 1 : b)) : s));
        const wrong = chain.localState(stored, path, h, siblings);
        expect(hex(rootBytes(wrong.commitmentTreeRoot())), `${name} at ${h}, sibling ${level} changed`).not.toBe(hex(chain.roots[h]!));
        expect(() => chain.wellFormed(chain.payFee(wrong, stored, ctime).transaction, ctime), `${name} at ${h}, sibling ${level} changed`).not.toThrow();
      }
    }
  }, 120_000);

  it("refuses, in the wallet's check, a record with a value changed or another group's record; a local state from a changed sibling has another root", async () => {
    const w = wallet();
    const manifest = await w.manifest(chain.head);
    await w.refreshRoots(manifest);
    const stored = chain.lastCoin("A", chain.head);
    const position = Number(stored.coin.mtIndex);
    const [read] = (await w.readGroups(manifest, [position], STAND_IN_SCHEME, decoder(manifest))).groups;
    const changed = Uint8Array.from(read!.record);
    changed[5 * NODE_BYTES] = changed[5 * NODE_BYTES]! ^ 1;
    expect(() => w.assemble(manifest, position, changed, stored.commitment)).toThrow(/does not hash to its published root/);
    const [other] = (await w.readGroups(manifest, [100], STAND_IN_SCHEME, decoder(manifest))).groups;
    expect(() => w.assemble(manifest, position, other!.record, stored.commitment)).toThrow(/does not hold the wallet's commitment/);
    const path = w.assemble(manifest, position, read!.record, stored.commitment);
    for (const level of [0, 7, 8, 20]) {
      const siblings = path.siblings.map((s, l) => (l === level ? Uint8Array.from(s, (b, i) => (i === 0 ? b ^ 1 : b)) : s));
      const local = chain.localState(stored, path, chain.head, siblings);
      expect(hex(rootBytes(local.commitmentTreeRoot())), `level ${level}`).not.toBe(hex(chain.roots[chain.head]!));
    }
  }, 120_000);

  it("refreshes a path read before its group closed: the old one leads to the old root only, the new one to the newer root; with a memo, fewer hashes and the same path", async () => {
    // Height 10: A2 at 523 in group 2, still filling; by the head group 2 closed.
    const h1 = 10;
    const stored = chain.lastCoin("A", chain.head);
    const position = Number(stored.coin.mtIndex);
    const memoHash = counting(ledgerHash);
    const plainHash = counting(ledgerHash);
    const withMemo = wallet(memoHash);
    const plain = wallet(plainHash);
    const tree = { name: `test/era-${chain.first}/dust-commitments` };
    const memo = new UpperMemo(tree);
    const first = await withMemo.manifest(h1);
    await withMemo.refreshRoots(first);
    const [old] = (await withMemo.readGroups(first, [position], STAND_IN_SCHEME, decoder(first))).groups;
    const oldPath = withMemo.assemble(first, position, old!.record, stored.commitment, { memo, tree });
    expect(hex(oldPath.root)).toBe(hex(chain.roots[h1]!));
    expect(memo.size).toBeGreaterThan(0);
    const later = await withMemo.manifest(chain.head);
    expect(later.names.paths!.root).not.toBe(hex(oldPath.root));
    expect(await withMemo.refreshRoots(later)).toBe(1);
    await plain.refreshRoots(later);
    const [fresh] = (await withMemo.readGroups(later, [position], STAND_IN_SCHEME, decoder(later))).groups;
    memoHash.nodes = 0;
    plainHash.nodes = 0;
    const refreshed = withMemo.assemble(later, position, fresh!.record, stored.commitment, { memo, tree });
    const whole = plain.assemble(later, position, fresh!.record, stored.commitment);
    expect(refreshed.siblings.map(hex)).toEqual(whole.siblings.map(hex));
    expect(hex(refreshed.root)).toBe(hex(chain.roots[chain.head]!));
    expect(memoHash.nodes).toBeLessThan(plainHash.nodes);
    expect(refreshed.siblings.slice(0, 8).map(hex)).not.toEqual(oldPath.siblings.slice(0, 8).map(hex));
    // A memo of another tree is refused.
    expect(() => withMemo.assemble(later, position, fresh!.record, stored.commitment, { memo, tree: { name: "test/zswap" } })).toThrow(/this memo belongs to the tree/);
  });

  it("compiles one column block for leaves inside one half of a group, two for leaves across halves; the other block's masks keep their bytes", async () => {
    // 100 to 199 (half 0 of group 0, then 128 on: both); none; 200 to 260 (half 1 of group 0, half 0 of group 1); 261 to
    // 271; 272 to 421 (both halves of group 1); 422 to 522 (half 1 of group 1, half 0 of group 2); 523 to 564; 565 to
    // 769 (both halves of group 2, half 0 of group 3); none; 770 to 774.
    const expected: Record<number, number[]> = { 4: [0, 1], 5: [], 6: [0, 1], 7: [0], 8: [0, 1], 9: [0, 1], 10: [0], 11: [0, 1], 12: [], 13: [0] };
    const per = new Map<number, number[]>();
    let seen = 0;
    for (let h = START + 1; h <= chain.head; h++) {
      const all = compiled.get(h)!;
      per.set(h, [...new Set(all.slice(seen))].sort());
      seen = all.length;
    }
    expect(Object.fromEntries(per)).toEqual(expected);
    const masks = async (h: number, block: number): Promise<string> => hex(await run.core.masks.masks({ name: "paths", table: 0, block, height: h }));
    // Height 7 changed block 0 only: block 1's masks are those of height 6.
    expect(await masks(7, 1)).toBe(await masks(6, 1));
    expect(await masks(7, 0)).not.toBe(await masks(6, 0));
  });

  it("asks nothing that names a position or a group: calls for different groups at a height have one size, and every block's masks are read", async () => {
    const w = wallet();
    const manifest = await w.manifest(chain.head);
    const a = await w.readGroups(manifest, [10], STAND_IN_SCHEME, decoder(manifest));
    const b = await w.readGroups(manifest, [700], STAND_IN_SCHEME, decoder(manifest));
    expect(a.groups[0]!.place.group).not.toBe(b.groups[0]!.place.group);
    expect(a.callBytes).toEqual(b.callBytes);
    expect((await w.downloadMasks(manifest)).length).toBe(masksToDownload(manifest, ["paths"]).length);
    expect(w.asked.map((q) => q.path.replace(/\?.*/, ""))).toEqual([
      `${chain.head}/manifest`,
      `${chain.head}/query/paths`,
      `${chain.head}/query/paths`,
      `${chain.head}/masks/paths/0/0`,
      `${chain.head}/masks/paths/0/1`,
    ]);
  });
});

describe("mod-dust-paths on both backends", () => {
  it("served the same file, leaves, root and openRoot at the head", () => {
    const names = ROWS_BACKENDS.map((b) => b.name);
    expect(Object.keys(atHead).sort()).toEqual([...names].sort());
    expect(atHead[names[1]!]).toEqual(atHead[names[0]!]);
  });
});

describe("mod-dust-paths on PGlite: failures, absence, restarts and two servers", () => {
  const backend = ROWS_BACKENDS[0]!;

  async function database(): Promise<RowsDatabase> {
    const db = await backend.database(chain);
    await db.write(chain);
    return db;
  }

  const core = (db: RowsDatabase, at: string, more: Partial<Parameters<typeof dustPathsCore>[0]> = {}): DustPathsCore =>
    dustPathsCore({ rows: STORED_DUST_COMMITMENT_ROWS, hash: ledgerHash, folder: at, reads: db.reads, profile: IPIR_SP_1, first: chain.first, chunks: CHUNKS, ...more });

  it("is dropped at a block whose stored root the tree does not reach, or with a position missing: paths leaves the manifest, its routes answer 404, spends stays", async () => {
    for (const [what, sql, at] of [
      // The tree after block 8 stored with another root: a row at 8 with the size the tree has there.
      [
        "a root",
        "INSERT INTO core_ledger_state.dust_commitment_tree (height, first_free, root) SELECT 8, first_free, $1 " +
          "FROM core_ledger_state.dust_commitment_tree WHERE height <= 8 ORDER BY height DESC LIMIT 1 " +
          "ON CONFLICT (height) DO UPDATE SET root = EXCLUDED.root",
        8,
      ],
      ["a position", "DELETE FROM core_dust_spends.spends WHERE height = 7 AND commitment_index = 265", 7],
    ] as const) {
      const db = await database();
      await db.run(sql, sql.startsWith("INSERT") ? [Uint8Array.of(0)] : []);
      const run = core(db, folder(), { withSpends: true });
      run.core.head(chain.head, START);
      await run.core.idle();
      await follow(run.core, START + 1, at);
      const http = await serve(run.core, IPIR_SP_1);
      try {
        expect(run.core.published().manifestAt(at - 1)!.manifest.names.paths, what).toBeDefined();
        const manifest = run.core.published().manifestAt(at)!.manifest;
        expect(manifest.names.paths, what).toBeUndefined();
        expect(manifest.names.spends, what).toBeDefined();
        const reason = what === "a root" ? /the stored root is 0{64}/ : /an output at position 266, where the tree's next position is 265/;
        expect(run.logs.some((line) => line.includes(`mod-dust-paths is dropped at block ${at}`) && reason.test(line)), what).toBe(true);
        const genesis = manifest.genesis;
        expect((await fetch(`${http.base}/file/paths`)).status).toBe(404);
        expect((await fetch(`${http.base}/${at}/masks/paths/0/0?genesis=${genesis}`)).status).toBe(404);
        expect((await fetch(`${http.base}/${at}/query/paths?genesis=${genesis}`, { method: "POST", body: new Uint8Array(8) })).status).toBe(404);
        expect((await fetch(`${http.base}/file/spends`)).status).toBe(200);
      } finally {
        await http.server.close();
        await run.core.close();
        await db.close();
      }
    }
  });

  it("without this submodule serves spends, paths absent", async () => {
    const db = await database();
    const alone = core(db, folder(), { withSpends: true, withoutPaths: true });
    alone.core.head(chain.head, 6);
    await alone.core.idle();
    const manifest = alone.core.published().latest!.manifest;
    expect(manifest.names.paths).toBeUndefined();
    expect(manifest.names.spends).toBeDefined();
    await alone.core.close();
    await db.close();
  });

  it("gives equal files and roots from one run, restarts at three heights (one in the block closing a group) and a second server", async () => {
    const db = await database();
    const one = folder();
    const base = core(db, one);
    base.core.head(chain.head, START);
    await base.core.idle();
    const seen = new Map<number, { file: string; leaves: number; root: string; openRoot: string }>();
    const take = async (c: DustPathsCore["core"]) => {
      const state = c.published();
      const entry = state.latest!.manifest.names.paths!;
      return { file: hex(await bytesOf(state.file("paths"))), leaves: entry.leaves!, root: entry.root!, openRoot: entry.openRoot! };
    };
    seen.set(START, await take(base.core));
    await follow(base.core, START + 1, chain.head, async (h) => {
      seen.set(h, await take(base.core));
    });
    await base.core.close();

    // Restarted at 5, at 9 (the block that closes group 1) and at 11, in one folder.
    const restarted = folder();
    for (const [from, to] of [[5, 9], [9, 11], [11, chain.head]] as const) {
      const run = core(db, restarted);
      run.core.head(chain.head, from);
      await run.core.idle();
      expect(await take(run.core), `restarted at ${from}`).toEqual(seen.get(from));
      await follow(run.core, from + 1, to, async (h) => expect(await take(run.core), `at ${h} after a restart at ${from}`).toEqual(seen.get(h)));
      await run.core.close();
    }
    // A second server started late: a first start hashing every full group.
    const late = core(db, folder());
    late.core.head(chain.head, 12);
    await late.core.idle();
    expect(late.paths.startReport).toMatchObject({ height: 12, groupsHashed: 3, rootsInFile: 0 });
    for (let h = 12; h <= chain.head; h++) {
      if (h > 12) await follow(late.core, h, h);
      expect(await take(late.core), `the second server at ${h}`).toEqual(seen.get(h));
    }
    await late.core.close();
    await db.close();
  });

  it("starts the builder again at a new era's first block while the module serves: the new era's file and roots, no row below it read, the earlier era's folder as it was", async () => {
    const db = await database();
    const at = folder();
    // Two eras: from 0, where the chain's heights below its first block hold no whole tree (sizes from 500, two stray
    // rows at positions 0 and 1), so the builder's start there fails; and from the chain's first block.
    const run = core(db, at, { eras: [0, chain.first] });
    run.core.head(chain.head, chain.first - 1);
    await run.core.idle();
    const earlier = run.core.published().latest!.manifest;
    expect([earlier.height, earlier.eraFirstHeight, earlier.names.paths]).toEqual([chain.first - 1, 0, undefined]);
    expect(run.core.report().submodules["mod-dust-paths"]!.reason).toMatch(/its start failed/);
    const listing = (dir: string): Record<string, string> =>
      Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), hex(readFileSync(join(e.parentPath, e.name)))]));
    const before = listing(join(at, "era-0"));
    await follow(run.core, chain.first, chain.head, async (h) => {
      const manifest = run.core.published().latest!.manifest;
      expect([manifest.height, manifest.eraFirstHeight], `at ${h}`).toEqual([h, chain.first]);
      expect(manifest.oldestHeight, `at ${h}`).toBeGreaterThanOrEqual(chain.first);
      const entry = manifest.names.paths!;
      expect([entry.leaves, entry.root], `at ${h}`).toEqual([chain.sizes[h], hex(chain.roots[h]!)]);
      const full = Math.floor(chain.sizes[h]! / GROUP_SIZE);
      const file = await bytesOf(run.core.published().file("paths"));
      expect(hex(file), `the file at ${h}`).toBe(Array.from({ length: full }, (_, g) => hex(groupRootOf(ledgerHash, recordAt(g, GROUP_SIZE * (g + 1)), GROUP_SIZE))).join(""));
    });
    // The same builder object, started again from the new era's first block, its tree from that block's rows only.
    expect(run.paths.startReport).toMatchObject({ height: chain.first, size: chain.sizes[chain.first], groupsHashed: 0, rootsInFile: 0 });
    expect(run.core.published().manifestAt(chain.first - 1)).toBeUndefined();
    expect(readdirSync(at).sort()).toEqual(["era-0", `era-${chain.first}`]);
    expect(listing(join(at, "era-0"))).toEqual(before);
    await run.core.close();
    await db.close();
  });

  it("refuses at its start a stored file whose roots are not the chain's: paths is absent, the other names served", async () => {
    const db = await database();
    const at = folder();
    const first = core(db, at, { withSpends: true });
    first.core.head(chain.head, 9);
    await first.core.idle();
    await first.core.close();
    // The file written again whole, its record with it: two roots at the height that closed them, not the chain's.
    const own = join(at, `era-${chain.first}`, "mod-dust-paths");
    rmSync(join(own, "paths"));
    rmSync(join(own, "paths.json"));
    const file = await AppendOnlyFile.open(own, "paths");
    await file.append(9, new Uint8Array(2 * NODE_BYTES).fill(7));
    await file.close();
    const run = core(db, at, { withSpends: true });
    run.core.head(chain.head, 10);
    await run.core.idle();
    const manifest = run.core.published().latest!.manifest;
    expect(manifest.height).toBe(10);
    expect(manifest.names.paths).toBeUndefined();
    expect(manifest.names.spends).toBeDefined();
    expect(run.core.report().submodules["mod-dust-paths"]!.reason).toMatch(/its start failed: mod-dust-paths: the tree restored at height 10 has the root [0-9a-f]{64}, and the stored root is/);
    await run.core.close();
    await db.close();
  });
});
