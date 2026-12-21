import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_FIRST_COIN_ROWS } from "../../../src/features/mod-dust-first-coins/sql.js";
import { GENERATION_PATHS_NAME } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { STORED_GENERATION_ROWS } from "../../../src/features/mod-dust-generation-paths/sql.js";
import { GROUP_SIZE, groupRootOf, merklePath, NODE_BYTES, rootFromGroups, UpperMemo } from "../../../src/private-sync/merkle/index.js";
import { IPIR_SP_1, type Manifest, pathOf, treeSize } from "../../../src/private-sync/tables/index.js";
import type { ModuleApiServer } from "../../../src/runner/api-socket.js";
import { hex, ZERO } from "../../private-sync/merkle/fake-hash.js";
import { bytesOf, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ROWS_BACKENDS, type RowsDatabase } from "../../private-sync/tables/module/paths/databases.js";
import { type Asked, STAND_IN_SCHEME, serve } from "../../private-sync/tables/module/paths/path-wallet.js";
import { filler } from "../../private-sync/tables/stand-in.js";
import { ledgerHash } from "../mod-dust-paths/dust-chain.js";
import { follow, type GenerationCore, generationCore } from "./core.js";
import { type GenerationChain, generationChain } from "./generation-chain.js";
import { cellsOfGroup, GENERATION_TREE, GenerationWallet } from "./generation-wallet.js";

/**
 * The acceptance of `mod-dust-generation-paths` in the default run: `mod-dust`'s core with this submodule's builder and
 * the real first-coins submodule's, both reading the tests' generation chain from the core modules' own tables through
 * their own SQL on each backend, the stand-in engine at `ipir-sp-1` and a window of 8 heights, served by UmbraDB's own
 * listener. The chain's roots are the ledger's own (its test). At every height of the window, across every rewrite, a
 * wallet holding the file it read at that height reads the manifest, the masks and its first coins' groups in one padded
 * call at that height: each slot holds the leaf it hashes from its own first-coin record of that height, and its path
 * leads to that height's stored root; the group decoded is that height's (the stand-in accepts an answer only for the
 * cells it was made from). Then a returning wallet's refresh, no memo, what a read shows, and the two backends.
 */

const NAME = GENERATION_PATHS_NAME;
const WINDOW = 8;

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

let chain: GenerationChain;
beforeAll(() => {
  chain = generationChain("generation paths acceptance");
}, 120_000);

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The first coins whose paths the wallet reads at a height: one in each half of each group, and those spent. */
const OWN = [5, 10, 100, 200, 300, 400, 600, 650, 701];

/** What each backend served at the head, for the backends' comparison. */
const atHead: Record<string, { file: string; root: string; openRoot: string; etag: string }> = {};

describe.each(ROWS_BACKENDS)("mod-dust-generation-paths on $name: a generation path at every height of the window", (backend) => {
  let db: RowsDatabase;
  let run: GenerationCore;
  let http: { server: ModuleApiServer; base: string };
  /** The file at each height, as a wallet syncing then read it. */
  const files = new Map<number, Uint8Array>();

  /**
   * The stand-in's decoding at `manifest`'s height: the row's cells as the group's record of that height lays them,
   * accepted only when the answer is the stand-in's for those cells and this request.
   */
  const decodeAt = (manifest: Manifest) => (read: { place: { group: number }; request: { bytes: Uint8Array }; answer: Uint8Array }) => {
    const cells = cellsOfGroup(IPIR_SP_1, manifest, read.place.group, chain.record(read.place.group, manifest.height));
    const want = filler(`answer/${sha(new Uint8Array(cells.buffer))}/${sha(read.request.bytes)}`, read.answer.byteLength);
    if (!Buffer.from(want).equals(Buffer.from(read.answer))) throw new Error(`the answer at ${manifest.height} is not one of that height's cells`);
    return cells;
  };

  /** A wallet holding the file it read at `height`. */
  const walletAt = (height: number): GenerationWallet => {
    const w = new GenerationWallet(http.base, IPIR_SP_1, ledgerHash);
    w.roots = files.get(height)!;
    return w;
  };

  beforeAll(async () => {
    await backend.start();
    db = await backend.database(chain);
    await db.write(chain);
    run = generationCore({
      chain,
      folder: folder(),
      profile: IPIR_SP_1,
      hash: ledgerHash,
      rows: STORED_GENERATION_ROWS,
      firstCoinRows: STORED_FIRST_COIN_ROWS,
      reads: db.reads,
      windowHeights: WINDOW,
    });
    run.core.head(chain.head, chain.first);
    await run.core.idle();
    files.set(chain.first, await bytesOf(run.core.published().file(NAME)));
    await follow(run.core, chain.first + 1, chain.head, async (h) => {
      files.set(h, await bytesOf(run.core.published().file(NAME)));
    });
    http = await serve(run.core, IPIR_SP_1);
  }, 240_000);
  afterAll(async () => {
    await http?.server.close();
    await run?.core.close();
    await db?.close();
    await backend.stop();
  }, 60_000);

  it("publishes at every height the stored root, the open group's root, and a file of each full group's root of that height", async () => {
    const w = walletAt(chain.head);
    const oldest = (await w.manifest(chain.head)).oldestHeight;
    expect(oldest).toBe(chain.head - WINDOW + 1);
    for (let h = oldest; h <= chain.head; h++) {
      const manifest = await w.manifest(h);
      const entry = manifest.names[NAME]!;
      const size = chain.size(h);
      expect([treeSize(manifest, NAME), manifest.names["first-coins"]!.entries, entry.root], `at ${h}`).toEqual([size, size, hex(chain.roots[h]!)]);
      const full = Math.floor(size / GROUP_SIZE);
      expect(entry.openRoot).toBe(size % GROUP_SIZE === 0 ? hex(ZERO) : hex(groupRootOf(ledgerHash, chain.record(full, h), size % GROUP_SIZE)));
      const file = files.get(h)!;
      expect(file.length).toBe(full * NODE_BYTES);
      for (let g = 0; g < full; g++) expect(hex(file.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES)), `group ${g} at ${h}`).toBe(hex(groupRootOf(ledgerHash, chain.record(g, h), GROUP_SIZE)));
      expect(hex(rootFromGroups(ledgerHash, { size, closedRoots: file, openRoot: Buffer.from(entry.openRoot!, "hex") }))).toBe(entry.root);
    }
    const latest = run.core.published().latest!.manifest.names[NAME]!;
    atHead[backend.name] = { file: hex(files.get(chain.head)!), root: latest.root!, openRoot: latest.openRoot!, etag: latest.etag! };
  });

  it("reads each first coin's group at every height of the window, across every rewrite: its slot holds the wallet's leaf of that height, and its path leads to that height's root", async () => {
    const w = walletAt(chain.head);
    const oldest = (await w.manifest(chain.head)).oldestHeight;
    let reads = 0;
    for (let h = oldest; h <= chain.head; h++) {
      const at = walletAt(h);
      const manifest = await at.manifest(h);
      await at.downloadMasks(manifest);
      const own = OWN.filter((i) => i < chain.size(h));
      const { groups, calls } = await at.readGroups(manifest, own, STAND_IN_SCHEME, decodeAt(manifest));
      expect(calls).toBe(1);
      for (const group of groups) {
        const i = group.position;
        const path = at.path(manifest, i, group.record, chain.coins.recordAt(i, h), chain.owner(i));
        expect(hex(path.root), `${i} at ${h}`).toBe(hex(chain.roots[h]!));
        expect(hex(path.root)).toBe(manifest.names[NAME]!.root);
        reads++;
      }
    }
    expect(reads).toBeGreaterThan(50);
  });

  it("refuses, at each rewrite's height, the path read one height earlier for that index and for another of its group; read again, both lead to the new root", async () => {
    const oldest = (await walletAt(chain.head).manifest(chain.head)).oldestHeight;
    const within = chain.coins.nightSpends.filter((u) => u.height - 1 >= oldest);
    expect(within.map((u) => u.height)).toEqual([7, 9, 10, 11, 12, 12]);
    for (const u of within) {
      const h = u.height;
      const before = walletAt(h - 1);
      const m0 = await before.manifest(h - 1);
      const m1 = await before.manifest(h);
      const other = u.index % GROUP_SIZE === 0 ? u.index + 1 : u.index - 1;
      // A coin made in the rewrite's own block has no path one height earlier.
      const old = (await before.readGroups(m0, [u.index, other].filter((i) => i < chain.size(h - 1)), STAND_IN_SCHEME, decodeAt(m0))).groups;
      expect(hex(chain.roots[h - 1]!)).not.toBe(hex(chain.roots[h]!));
      for (const g of old) {
        const stale = before.path(m0, g.position, g.record, chain.coins.recordAt(g.position, h - 1), chain.owner(g.position));
        expect(hex(stale.root), `${g.position}'s path of ${h - 1}`).toBe(hex(chain.roots[h - 1]!));
        expect(hex(stale.root), `${g.position}'s path of ${h - 1} against the root of ${h}`).not.toBe(m1.names[NAME]!.root);
      }
      const after = walletAt(h);
      const fresh = (await after.readGroups(m1, [u.index, other], STAND_IN_SCHEME, decodeAt(m1))).groups;
      for (const g of fresh) expect(hex(after.path(m1, g.position, g.record, chain.coins.recordAt(g.position, h), chain.owner(g.position)).root)).toBe(m1.names[NAME]!.root);
      // The wallet's record of the earlier height no longer matches the slot: a stale spent time is another leaf.
      if (chain.coins.spentAt(u.index, h - 1) !== chain.coins.spentAt(u.index, h)) {
        const g = fresh.find((r) => r.position === u.index)!;
        expect(() => after.path(m1, u.index, g.record, chain.coins.recordAt(u.index, h - 1), chain.owner(u.index))).toThrow(/does not hold the wallet's/);
      }
    }
  });

  it("refreshes a returning wallet's roots from the changed units only, after Nights spent in full groups' halves and leaves appended", async () => {
    const w = walletAt(chain.head);
    const oldest = (await w.manifest(chain.head)).oldestHeight;
    const copy = await w.manifest(oldest);
    const now = await w.manifest(chain.head);
    const back = walletAt(oldest);
    const { ranges, masks } = await back.refresh(copy, now);
    expect(hex(back.roots)).toBe(hex(files.get(chain.head)!));
    expect(ranges.length).toBeGreaterThan(0);
    // The masks of every block whose `changed` is above the copy's height, and only those.
    const changed = now.names[NAME]!.changed!;
    const want = changed.flatMap((blocks, t) => blocks.map((c, b) => [t, b, c] as const)).filter(([, , c]) => c > copy.height).map(([t, b]) => `${now.height}/masks/${NAME}/${t}/${b}`);
    expect([...masks].sort()).toEqual([...want].sort());
    await back.downloadMasks(now);
    const { groups } = await back.readGroups(now, OWN, STAND_IN_SCHEME, decodeAt(now));
    for (const g of groups) expect(hex(back.path(now, g.position, g.record, chain.coins.recordAt(g.position, now.height), chain.owner(g.position)).root)).toBe(hex(chain.roots[now.height]!));
    // A wallet that kept the roots of 8 fails for an index of group 1, whose root changed at 9.
    const stale = walletAt(8);
    const [g] = (await stale.readGroups(now, [301], STAND_IN_SCHEME, decodeAt(now))).groups;
    expect(() => stale.path(now, 301, g!.record, chain.coins.recordAt(301, now.height), chain.owner(301))).toThrow(/group 1's record does not hash to its published root/);
  });

  it("keeps no memo for this tree: a memo cannot be made for it, and a path given one is refused", async () => {
    expect(() => new UpperMemo(GENERATION_TREE)).toThrow(/takes no memo/);
    const memo = new UpperMemo({ name: GENERATION_TREE.name });
    const w = walletAt(chain.head);
    const manifest = await w.manifest(chain.head);
    const [g] = (await w.readGroups(manifest, [300], STAND_IN_SCHEME, decodeAt(manifest))).groups;
    const entry = manifest.names[NAME]!;
    const roots = { size: treeSize(manifest, NAME), closedRoots: w.roots, openRoot: Buffer.from(entry.openRoot!, "hex") };
    expect(() => merklePath(ledgerHash, roots, 300, g!.record, { memo, tree: GENERATION_TREE })).toThrow(/takes no memo/);
    expect(hex(merklePath(ledgerHash, roots, 300, g!.record, { tree: GENERATION_TREE, expectedRoot: Buffer.from(entry.root!, "hex") }).root)).toBe(entry.root);
  });

  it("shows the server a height and a name only: calls for none, one or several groups have one size; the routes take no index; a height older than the window is gone", async () => {
    const w = walletAt(chain.head);
    const manifest = await w.manifest(chain.head);
    const none = await w.readGroups(manifest, [], STAND_IN_SCHEME, decodeAt(manifest));
    const one = await w.readGroups(manifest, [650], STAND_IN_SCHEME, decodeAt(manifest));
    const three = await w.readGroups(manifest, [5, 300, 650], STAND_IN_SCHEME, decodeAt(manifest));
    expect(none.callBytes).toEqual(one.callBytes);
    expect(one.callBytes).toEqual(three.callBytes);
    await w.readRoots(manifest);
    await w.downloadMasks(manifest);
    const forms = [/^\d+\/manifest$/, /^file\/generation-paths$/, /^\d+\/masks\/generation-paths\/\d+\/\d+\?genesis=[0-9a-f]{64}$/, /^\d+\/query\/generation-paths\?genesis=[0-9a-f]{64}$/];
    for (const asked of w.paths.asked) expect(forms.some((f) => f.test(asked.path)), asked.path).toBe(true);
    const gone = await fetch(`${http.base}/${manifest.oldestHeight - 1}/query/${NAME}?genesis=${manifest.genesis}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(one.callBytes[0]!),
    });
    expect(gone.status).toBe(410);
    expect(await gone.text()).toMatch(/height-gone/);
    // A read of the file with an earlier height's etag after a change with no new entry: 412.
    const at11 = await w.manifest(11);
    expect(pathOf(at11, NAME, 10).open).toBe(false);
    expect(await walletAt(11).readRoots(at11)).toBe(412);
  });

  it("reads its first coins' groups at every sync in one padded call, so a sync before a fee sends what any sync sends; the fee's generation path comes from that read", async () => {
    const h = chain.head;
    const own = OWN.filter((i) => i < chain.size(h));
    const sent: Asked[][] = [];
    for (const fee of [false, true]) {
      const w = walletAt(h);
      const manifest = await w.manifest(h);
      const before = w.paths.asked.length;
      const synced = await w.sync(manifest, own, STAND_IN_SCHEME, decodeAt(manifest));
      if (fee) {
        const i = own[2]!;
        const path = w.feePath(synced, i, chain.coins.recordAt(i, h), chain.owner(i));
        expect(hex(path.root)).toBe(hex(chain.roots[h]!));
      }
      sent.push(w.paths.asked.slice(before));
    }
    expect(sent[1], "the requests of a sync before a fee").toEqual(sent[0]);
    expect(sent[0]!.filter((q) => q.method === "POST").map((q) => q.path.replace(/\?.*/, ""))).toEqual([`${h}/query/${NAME}`]);
  });
});

describe("mod-dust-generation-paths on both backends", () => {
  it("served the same file, root, open root and etag at the head", () => {
    const [a, b] = ROWS_BACKENDS.map((backend) => atHead[backend.name]);
    expect(a).toBeDefined();
    expect(b).toEqual(a);
  });
});
