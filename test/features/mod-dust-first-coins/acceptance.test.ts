import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_FIRST_COIN_ROWS } from "../../../src/features/mod-dust-first-coins/sql.js";
import { firstCoinRecordParts, masksToDownload, placeKey } from "../../../src/private-sync/tables/index.js";
import type { StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { follow, tempFolder } from "../../private-sync/tables/module/harness.js";
import { TEST_PROFILE } from "../../private-sync/tables/module/model.js";
import { standInScheme } from "../../private-sync/tables/stand-in.js";
import { firstCoinsCore } from "./core.js";
import { ROWS_BACKENDS } from "./databases.js";
import { FirstCoinWorld } from "./fixture-world.js";
import { elementOf, recordLeaf } from "./ledger.js";
import { FirstCoinWallet, serve, standInDecode } from "./wallet.js";

/**
 * The acceptance of the first-coins submodule in the default run: the fixture world's rows in the core's own tables on
 * PGlite and PostgreSQL 18, read by the submodule's SQL, served by `mod-dust`'s core (the stand-in engine, the small
 * profile) through UmbraDB's module API listener, and the test wallets over HTTP:
 * - **a wallet finds its first coins** at every height: the map from the count it held, every matching entry (its own
 *   and the false match sharing its 4 bytes), the masks of every block served, the records in a full call and
 *   in a short call, each settled by the commitment it computes with its key against the tree's at the record's
 *   position: its own pass, the false match fails; a wallet with no first coin finds none and still sends a full call;
 * - **it applies its changes**: synced at one height and away while two of its Nights and others are spent, it reads
 *   the change log from the count it held, finds its two indexes and their times, and its records then equal those
 *   read by PIR, with no call; a wallet with no count reads none of the log; the topic's messages carry the same
 *   entries;
 * - **privacy**: two wallets' calls at a height are of one size; no request carries a key or an index.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

for (const backend of ROWS_BACKENDS) {
  describe(`a wallet's first coins, on ${backend.name}`, () => {
    beforeAll(() => backend.start(), 120_000);
    afterAll(() => backend.stop());

    it("finds its first coins at every height, settles every match, and applies its changes after being away", async () => {
      const world = new FirstCoinWorld();
      const { chain } = world;
      const db = await backend.database(chain);
      await db.write(chain);
      const folder = tempFolder();
      const { core } = firstCoinsCore({ chain, folder: folder.path, reads: db.reads, spends: true, builder: { rows: STORED_FIRST_COIN_ROWS } });
      const http = await serve(core, TEST_PROFILE);
      try {
        core.head(chain.head);
        const a = new FirstCoinWallet(http.base, TEST_PROFILE, [world.a.key]);
        const b = new FirstCoinWallet(http.base, TEST_PROFILE, [world.b.key]);
        const none = new FirstCoinWallet(http.base, TEST_PROFILE, [elementOf(Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? 1 : 0x5a)))]);
        const decode = (read: { row: number; table: number; request: { bytes: Uint8Array }; answer: Uint8Array }) =>
          standInDecode(core.follower!.name("first-coins").table(read.table)!.table as StandInTable, TEST_PROFILE, read);
        let settledOwn = 0;
        let settledFalse = 0;
        let awayRecords: Map<number, Uint8Array> | undefined;
        let heldRecords: Map<number, Uint8Array> | undefined;
        await follow(core, 0, chain.head, async (h) => {
          if (h < chain.era) return;
          const sizes: number[] = [];
          for (const wallet of [a, b, none]) {
            const manifest = await wallet.manifest(h);
            await wallet.refreshMap(manifest);
            expect(hex(wallet.map), `the map at ${h}`).toBe(hex(chain.mapAt(h)));
            const candidates = wallet.candidates();
            const own = wallet === a ? world.own(world.a, h) : wallet === b ? world.own(world.b, h) : [];
            const falseMatches = wallet === a ? world.indexes.falseMatch.filter((i) => i < chain.count(h)) : [];
            expect(candidates.map((c) => c.index), `the candidates at ${h}`).toEqual([...own, ...falseMatches].sort((x, y) => x - y));
            const masks = await wallet.downloadMasks(manifest);
            expect(masks.length).toBe(masksToDownload(manifest, ["first-coins"]).length);
            const indexes = candidates.map((c) => c.index);
            const before = wallet.asked.length;
            for (const call of ["full", "short"] as const) {
              const records = await wallet.readRecords(manifest, indexes, call, standInScheme, decode);
              for (const i of indexes) expect(hex(records.get(i)!), `record ${i} at ${h}, ${call}`).toBe(hex(chain.recordAt(i, h)));
              const settled = wallet.settle(candidates, records, (p) => world.commitmentAt(p));
              for (const s of settled) {
                expect(s.own, `candidate ${s.index} at ${h}`).toBe(own.includes(s.index));
                if (s.own) settledOwn++;
                else settledFalse++;
              }
            }
            // A full call was sent even with nothing to read; its size is the same for every wallet at this height.
            const posts = wallet.asked.slice(before).filter((r) => r.method === "POST");
            sizes.push(posts[0]!.bytes);
            if (indexes.length === 0) expect(posts.length).toBe(1);
          }
          expect(new Set(sizes).size, `one call size at ${h}`).toBe(1);
          // The wallet's last sync before it goes away: it holds the change log's count from here.
          if (h === world.away.from) {
            await a.applyChanges(await a.manifest(h));
            expect(a.changesHeld).toBe(chain.changesAt(h).length / 8);
            heldRecords = new Map(a.records);
          }
          if (h === world.away.to) awayRecords = new Map(a.records);
        });
        expect(settledOwn).toBeGreaterThan(20);
        expect(settledFalse).toBeGreaterThan(10);

        // Back at the latest height after being away: the change log from the count held, no call.
        // The wallet as it was at its last sync: its records read by PIR then, and the change log's count then.
        const back = new FirstCoinWallet(http.base, TEST_PROFILE, [world.a.key]);
        const heldAt = world.away.from;
        expect([...heldRecords!.keys()]).toEqual(world.own(world.a, heldAt));
        for (const [i, record] of heldRecords!) back.records.set(i, record);
        back.changesHeld = chain.changesAt(heldAt).length / 8;
        const asked = back.asked.length;
        const latest = await back.manifest(chain.head);
        const applied = await back.applyChanges(latest);
        expect(applied.map((c) => c.index)).toEqual([world.indexes.a[0], world.indexes.a[2]]);
        expect(applied.map((c) => c.spentTime)).toEqual([chain.timeOf(13), chain.timeOf(14)]);
        expect(back.asked.slice(asked).filter((r) => r.method === "POST")).toEqual([]);
        for (const i of world.own(world.a, heldAt)) expect(hex(back.records.get(i)!), `record ${i} after the change log`).toBe(hex(chain.recordAt(i, chain.head)));
        // The same as the records read by PIR at the height it returned at, and the leaves are the chain's now.
        for (const i of world.own(world.a, heldAt)) expect(hex(back.records.get(i)!)).toBe(hex(awayRecords!.get(i)!));
        // The generation leaf a wallet computes from each record it changed is the spent Night record's.
        for (const i of [world.indexes.a[0]!, world.indexes.a[2]!]) {
          const record = back.records.get(i)!;
          expect(Buffer.from(record).readUInt32LE(60)).not.toBe(0xffff_ffff);
          const coin = chain.coins[i]!;
          const spent = { nightValue: coin.nightValue, initialNonce: coin.initialNonce, spentTime: chain.spentAt(i, chain.head) };
          expect(hex(recordLeaf(world.a.key, firstCoinRecordParts(record)))).toBe(hex(recordLeaf(world.a.key, spent)));
          expect(hex(recordLeaf(world.a.key, firstCoinRecordParts(record)))).not.toBe(hex(recordLeaf(world.a.key, { ...spent, spentTime: null })));
        }
        // A wallet with no count reads none of the log.
        const fresh = new FirstCoinWallet(http.base, TEST_PROFILE, [world.a.key]);
        expect(await fresh.applyChanges(latest)).toEqual([]);
        expect(fresh.asked.filter((r) => r.path.includes("first-coins-changes"))).toEqual([]);
        // A connected wallet: the topic's messages of the heights it was away give the same entries (those the frame of
        // the block after the head carries: every message queued, none carried before).
        const messages = core.messagesFor(chain.head + 1).filter((m) => m.height > heldAt && m.height <= chain.head);
        expect(messages.map((m) => m.entries["first-coins-changes"]).join("")).toBe(hex(chain.changesAt(chain.head).subarray(chain.changesAt(heldAt).length)));
        // No request names a key or an index.
        for (const wallet of [a, b, none, back]) {
          for (const r of wallet.asked) {
            expect(r.path).toMatch(/^(\d+\/manifest|file\/first-coins(-changes)?|\d+\/masks\/first-coins\/\d+\/\d+\?genesis=[0-9a-f]{64}|\d+\/query\/first-coins\?genesis=[0-9a-f]{64}(&counts=[\d,]+)?)$/);
            for (const key of wallet.keys) expect(r.path).not.toContain(hex(key).slice(0, 8));
          }
        }
        expect(placeKey(latest, "first-coins", 0).table).toBe(0);
      } finally {
        await http.server.close();
        await core.close();
        await db.close();
        folder.done();
      }
    }, 180_000);
  });
}
