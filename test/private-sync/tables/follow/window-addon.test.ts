import { createHash } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { instantiateIpirClient, type IpirRequest } from "../../../../src/private-sync/ipir-sp/client/index.js";
import { IpirSpTable } from "../../../../src/private-sync/ipir-sp/index.js";
import { type ModuleFollower, type TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft, IPIR_SP_1, placeRecord, recordOfRow, requestBytes } from "../../../../src/private-sync/tables/index.js";
import { scriptedRandom, wasmBytes } from "../../ipir-sp/client/vectors.js";
import { addonOrSkip, backendsOf, LEAST_COPY_BYTES, MOST_COPY_BYTES } from "../../ipir-sp/helpers.js";
import { type NameSpec, TestChain } from "./chain.js";
import { follow, startFollower, wholeTables } from "./harness.js";

/**
 * The window over the server's add-on, on `ipir-sp-1`: at every height of a short chain, every height of the window is
 * answered as tables built whole at that height answer, to a wallet's requests (which decode to the records then) and
 * to pseudo-random ones, and the masks of every block are that height's; with one recent copy
 * of each block kept, most of the replaced blocks' states are made again for the answers. On each device, a height since
 * which a table did not change is answered by the device, with the same bytes. Skipped without the add-on unless
 * `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const p = IPIR_SP_1;
const backends = await backendsOf(addon);
const picked = addon === undefined ? null : (await addon.backends()).picked;

/** `mod-dust`'s names: the open block of `first-coins` fills; first coins and generation leaves rewritten in place. */
const DUST: readonly NameSpec[] = [
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 3000, appended: [5, 15] },
  { name: "first-coins", layout: "records", recordBytes: 64, initial: 131_072 - 25, appended: [5, 15], rewrites: { count: [1, 3], offset: 60, length: 4 } },
  { name: "generation-paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "first-coins", rewrites: { count: [1, 3], offset: 0, length: 32 } },
];
const SIZING = { paths: { chunk: 110 }, "first-coins": { chunk: 110_000 }, "generation-paths": { chunk: 420 } };

/** `count` requests of the profile's magic, `setupId` and words drawn from `label`: canonical, so answered. */
function pseudoRandomCall(rows: number, setupId: Uint8Array, label: string, count = 2): Uint8Array {
  const each = requestBytes(p, rows);
  const call = new Uint8Array(count * each);
  for (let i = 0; i < count; i++) {
    call.set(new TextEncoder().encode("RNQ3"), i * each);
    call.set(setupId, i * each + 4);
    for (let at = i * each + 36, n = 0; at < (i + 1) * each; at += 32, n++) {
      const words = createHash("sha256").update(`${label}/${i}/${n}`).digest();
      call.set(words.subarray(0, Math.min(32, (i + 1) * each - at)), at);
    }
  }
  return call;
}

/** One call to one table at one height, and what tables built whole at that height answered it with. */
interface Expected {
  readonly name: string;
  readonly table: number;
  readonly call: Uint8Array;
  readonly answers: Uint8Array;
  /** A wallet's call: its requests' states and the records they read, to decode the answers (once). */
  readonly reads?: { readonly decode: (answers: Uint8Array) => void };
  /** Each served block's masks. */
  readonly masks: readonly Uint8Array[];
}

/** The calls and their expected answers at the follower's height, from tables built whole there. */
async function expectedAt(follower: ModuleFollower, chain: TestChain, engine: TableEngine): Promise<Expected[]> {
  const height = follower.height;
  const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`window ${height}`).source });
  const out: Expected[] = [];
  for (const name of follower.names) {
    const view = follower.view(name);
    const spec = chain.specs.get(name)!;
    const whole = await wholeTables(engine, p, chain, name, view, height);
    for (let k = 0; k < view.tables; k++) {
      const built = whole[k] as IpirSpTable;
      const masks = Array.from({ length: built.info().blocks }, (_, b) => built.masks(b).bytes);
      const random = pseudoRandomCall(view.rows, built.info().setupId, `${name}/${k}/${height}`);
      out.push({ name, table: k, call: random, answers: await built.respond(random), masks });
      // A wallet reads the last record (or group) of the name and record 0 (group 0).
      const count = chain.count(name, height);
      const keys = spec.layout === "groups" ? [0, Math.floor((count - 1) / 256)] : [0, count - 1];
      const reads = keys
        .map((key) => ({ key, place: placeRecord(p, spec.recordBytes, { rows: view.rows, tables: view.tables }, key) }))
        .filter((r) => r.place.table === k);
      if (reads.length === 0) continue;
      const client = ipir.client({ rows: view.rows, cols: view.cols, masks: built.publishedMasks().bytes });
      const requests: IpirRequest[] = reads.map((r) => client.request(r.place.row));
      const call = new Uint8Array(requests.length * client.requestBytes);
      requests.forEach((r, i) => call.set(r.bytes, i * client.requestBytes));
      const items = chain.items(name, height);
      const decode = (answers: Uint8Array): void => {
        reads.forEach((read, i) => {
          const row = client.decode(requests[i]!.state, answers.subarray(i * client.responseBytes, (i + 1) * client.responseBytes));
          const record = recordOfRow(p, spec.recordBytes, { rows: view.rows, tables: view.tables }, read.key, row);
          if (spec.layout === "records") {
            expect(Buffer.from(record).equals(Buffer.from(items[read.key]!)), `${name} record ${read.key} at ${height}`).toBe(true);
          } else {
            for (let leaf = read.key * 256; leaf < Math.min(items.length, read.key * 256 + 256); leaf++) {
              const at = (leaf - read.key * 256) * 32;
              expect(Buffer.from(record.subarray(at, at + 32)).equals(Buffer.from(items[leaf]!)), `${name} leaf ${leaf} at ${height}`).toBe(true);
            }
          }
        });
      };
      out.push({ name, table: k, call, answers: await built.respond(call), reads: { decode }, masks });
    }
    for (const t of whole) t.release();
  }
  return out;
}

describe.skipIf(addon === undefined)(`the window over the server's add-on${skip}`, () => {
  it("answers every height of the window as tables built whole, its wallet's calls decoding to the records then", async () => {
    const chain = new TestChain("addon/window", DUST, 1000).grow(6);
    const pasts = addon!.pastCount();
    const tables = addon!.tableCount();
    // Every block a serve hands back: what the add-on itself says of each copy.
    const serve = vi.spyOn(IpirSpTable.prototype, "serve");
    onTestFinished(() => serve.mockRestore());
    const copies = (): number[] =>
      serve.mock.results
        .flatMap((r) => (r.type === "return" ? r.value.previous : []))
        .filter((past) => !past.released)
        .map((past) => past.info())
        .flatMap((info) => (info.loaded ? [info.bytes] : []));
    // One copy of each block stays: the others are made again for the calls that need them.
    const follower = await startFollower(chain, addon!, p, { sizing: SIZING, window: { heights: 4, loadedHeights: 1, recentCopies: 1 } });
    // Also when the test fails: the next one counts the add-on's past blocks.
    onTestFinished(() => follower.close());
    const expected = new Map<number, Expected[]>([[1000, await expectedAt(follower, chain, addon!)]]);
    for (let h = 1001; h <= chain.height; h++) {
      const published = await follow(follower, chain, h);
      for (const g of published.left) expected.delete(g);
      expected.set(h, await expectedAt(follower, chain, addon!));
      await follower.settled();
      const report = follower.window();
      // One copy of each block stays in memory. The bytes are those of the copies, as the add-on gives each.
      const sizes = copies();
      expect(report.copies).toBe(sizes.length);
      expect(report.copyBytes).toBe(sizes.reduce((sum, bytes) => sum + bytes, 0));
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(LEAST_COPY_BYTES);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(MOST_COPY_BYTES);
      expect(report.copies).toBeGreaterThan(0);
      expect(report.copies).toBeLessThanOrEqual(follower.names.reduce((n, name) => n + follower.view(name).tables * (follower.view(name).cols / p.ring), 0));
      for (let g = follower.oldest; g <= h; g++) {
        for (const e of expected.get(g)!) {
          const at = `${e.name} table ${e.table} at ${g}, seen at ${h}`;
          const answers = await follower.answer({ name: e.name, table: e.table, height: g }, e.call);
          expect(Buffer.from(answers).equals(Buffer.from(e.answers)), `${at}: answers`).toBe(true);
          // A request's state is freed by its decode: decoded once, at its own height; later, the same bytes.
          if (g === h) e.reads?.decode(answers);
          for (let b = 0; b < e.masks.length; b++) {
            expect(Buffer.from(await follower.masks({ name: e.name, table: e.table, block: b, height: g })).equals(Buffer.from(e.masks[b]!)), `${at} block ${b}: masks`).toBe(true);
          }
        }
      }
      if (follower.oldest > 1000) {
        const e = expected.get(follower.oldest)![0]!;
        await expect(follower.answer({ name: e.name, table: 0, height: follower.oldest - 1 }, e.call)).rejects.toBeInstanceOf(HeightLeft);
      }
    }
    expect(follower.window().copiesMade).toBeGreaterThan(3);
    expect(follower.window().copiesMadeMs).toBeGreaterThan(0);
    expect(follower.window().copiesRefused).toBe(0);
    expect(addon!.pastCount()).toBeGreaterThan(pasts);
    follower.close();
    expect(addon!.pastCount()).toBe(pasts);
    expect(addon!.tableCount()).toBe(tables);
  }, 600_000);

  it("makes the copies of a table's earlier shape again, after the table was built again with another", async () => {
    // A chunk of 410 groups: the table that holds 1,640 is followed by one with room for 2,050.
    const pasts = addon!.pastCount();
    const chain = new TestChain("addon/shape", [{ name: "paths", layout: "groups", recordBytes: 8192, initial: 1625 * 256, appended: [1200, 1500] }], 1000).grow(5);
    const follower = await startFollower(chain, addon!, p, { sizing: { paths: { chunk: 410 } }, window: { heights: 6, loadedHeights: 1, recentCopies: 0 } });
    onTestFinished(() => follower.close());
    const expected = new Map<number, Expected[]>([[1000, await expectedAt(follower, chain, addon!)]]);
    const switched: number[] = [];
    for (let h = 1001; h <= 1005; h++) {
      if ((await follow(follower, chain, h)).names[0]!.switched) switched.push(h);
      expected.set(h, await expectedAt(follower, chain, addon!));
      await follower.settled();
    }
    expect(switched).toHaveLength(1);
    const [first] = switched as [number];
    expect(first).toBeGreaterThan(1002);
    expect(follower.view("paths", first).capacity).toBeGreaterThan(follower.view("paths", first - 1).capacity);
    for (const [g, calls] of expected) {
      const made = follower.window().copiesMade;
      for (const e of calls) {
        const answers = await follower.answer({ name: e.name, table: e.table, height: g }, e.call);
        expect(Buffer.from(answers).equals(Buffer.from(e.answers)), `${e.name} at ${g}`).toBe(true);
      }
      // The last height of each shape needs no copy; every other one makes its own.
      expect(follower.window().copiesMade > made, `made at ${g}`).toBe(g !== first - 1 && g !== 1005);
    }
    follower.close();
    expect(addon!.pastCount()).toBe(pasts);
  }, 600_000);

  for (const backend of backends) {
    it(`answers a height since which a table did not change with the bytes of the answer at an earlier height, on the ${backend} backend`, async () => {
      // Per chain block: records appended and one rewritten, nothing twice, the same again, nothing.
      const chain = new TestChain(`addon/unchanged/${backend}`, [{ name: "first-coins", layout: "records", recordBytes: 64, initial: 4000, appended: [0, 0] }], 1000);
      const change = (n: number) => ({ "first-coins": { appended: [new Uint8Array(64).fill(n)], rewritten: [{ key: n, offset: 60, bytes: Uint8Array.of(n, 1, 2, 3) }] } });
      for (const changes of [change(1), {}, {}, change(2), {}]) chain.push(changes);
      const by: { readonly answered: string; readonly generation: number }[] = [];
      let past = 0;
      // The process's backend is taken by naming none; another is named at each build.
      const engine: TableEngine = {
        build: async (input) => {
          const built = await addon!.build(backend === picked ? input : { ...input, backend });
          const table = built.table;
          const [now, then] = [table.answer.bind(table), table.answerPast.bind(table)];
          table.answer = async (call) => {
            const answers = await now(call);
            by.push({ answered: answers.backend, generation: answers.generation });
            return answers;
          };
          table.answerPast = (call, at) => {
            past++;
            return then(call, at);
          };
          return built;
        },
      };
      const follower = await startFollower(chain, engine, p, { window: { heights: 6 } });
      const table = follower.name("first-coins").table(0)!.table as IpirSpTable;
      const { rows } = follower.view("first-coins");
      const call = pseudoRandomCall(rows, table.info().setupId, `unchanged/${backend}`, 3);
      const nothing = { states: [], rows: new Uint32Array(), cols: new Uint32Array(), before: new Uint16Array() };
      const ask = (height: number) => follower.answer({ name: "first-coins", table: 0, height }, call);
      /** The add-on's answer at an earlier height, for each height, taken while it was the latest. */
      const expected = new Map<number, Uint8Array>();
      const take = async (height: number): Promise<void> => {
        expected.set(height, (await table.answerPast(call, { blocks: table.info().blocks, ...nothing })).answers);
      };
      await take(1000);
      for (let h = 1001; h <= chain.height; h++) {
        const prepared = await follower.prepare(h, chain.changesAt(h));
        // Calls at every height so far, made before the next is served and answered after.
        const running = [...expected].map(([g, answers]) => ({ g, answers, given: ask(g) }));
        follower.publish(prepared);
        for (const { g, answers, given } of running) expect(Buffer.from(await given).equals(Buffer.from(answers)), `at ${g}, ${h} served meanwhile`).toBe(true);
        await take(h);
        // The last height that changed the table: from it on, a device answers. The CPU makes every earlier height's answer
        // as one.
        const changed = follower.view("first-coins").changed[0]![0]!;
        for (const [g, answers] of expected) {
          const [now, then] = [by.length, past];
          expect(Buffer.from(await ask(g)).equals(Buffer.from(answers)), `at ${g}, seen at ${h}`).toBe(true);
          const asNow = g === h || (g >= changed && backend !== "cpu");
          expect([by.length - now, past - then], `at ${g}, seen at ${h}`).toEqual(asNow ? [1, 0] : [0, 1]);
        }
      }
      expect(follower.view("first-coins").changed[0]![0]).toBe(1004);
      expect(new Set(by.map((a) => a.answered))).toEqual(new Set([backend]));
      follower.close();
    }, 300_000);
  }
});
