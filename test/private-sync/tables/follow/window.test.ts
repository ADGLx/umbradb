import { describe, expect, it } from "vitest";

import {
  Copies,
  DEFAULT_LOADED_HEIGHTS,
  DEFAULT_RECENT_COPIES,
  DEFAULT_WINDOW_HEIGHTS,
  type EnginePastBlock,
  type EngineTable,
  type ModuleFollower,
  type NameView,
  type ReplacedBlock,
  type TableEngine,
  windowOf,
} from "../../../../src/private-sync/tables/follow/index.js";
import { HeightBusy, HeightLeft, NoTable, type Profile } from "../../../../src/private-sync/tables/index.js";
import { seeded } from "../random.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { deferred, follow, requestsFor, startFollower, wholeTables } from "./harness.js";
import { StandInEngine, type StandInPastBlock, type StandInTable } from "./stand-in-engine.js";

/**
 * The window of past heights over the stand-in engine: at every height of a chain, every height of the window is
 * answered as tables built whole at that height answer, with that height's shape and masks, for records appended and
 * records rewritten in place, across a rebuild and a split; what leaves the window is released; the copies in memory are
 * those the latest heights need and the most recently used others, the rest made again when a call needs them; an answer
 * in flight finishes; a restart starts with a window of one height.
 */

const p = SMALL;
/** `SMALL` with a table of at most 2^18 cells: a name of 98-byte records splits past 5,120 records a table. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });

/** `mod-shielded`'s names near a block's edge: `commitments` crosses into its next block in a few heights. */
const SHIELDED: readonly NameSpec[] = [
  { name: "commitments", layout: "records", recordBytes: 98, initial: 1250, appended: [1, 12] },
  { name: "nullifiers", layout: "records", recordBytes: 33, nullifiers: true, initial: 1100, appended: [0, 12] },
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "commitments" },
];

/** `mod-dust`'s names: first coins near a block's edge, first coins and generation leaves rewritten in place. */
const DUST: readonly NameSpec[] = [
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 250, appended: [0, 12] },
  { name: "first-coins", layout: "records", recordBytes: 64, initial: 2030, appended: [0, 4], rewrites: { count: [0, 3], offset: 60, length: 4 } },
  { name: "generation-paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "first-coins", rewrites: { count: [0, 2], offset: 0, length: 32 } },
];

/** What tables built whole at a height give: the view, each served block's masks, the answers to the fixed requests. */
interface Reference {
  readonly view: NameView;
  readonly tables: readonly { readonly masks: readonly Uint8Array[]; readonly answers: Uint8Array }[];
}

/** The references of every name at the follower's height, from tables built whole at its views. */
async function referenceOf(follower: ModuleFollower, chain: TestChain, profile: Profile): Promise<Map<string, Reference>> {
  const engine = new StandInEngine({ profile });
  const out = new Map<string, Reference>();
  for (const name of follower.names) {
    const view = follower.view(name);
    const whole = await wholeTables(engine, profile, chain, name, view, follower.height);
    const tables = [];
    for (const t of whole) {
      const table = t as StandInTable;
      const masks = Array.from({ length: table.served }, (_, b) => table.masks(b).bytes);
      tables.push({ masks, answers: (await t.answer(requestsFor(profile, view.rows))).answers });
      t.release();
    }
    out.set(name, { view, tables });
  }
  return out;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/**
 * Every height of the window, as the follower serves it now, against its reference: the view, every table's answers
 * and every block's masks; the height before the window and the one after it are `HeightLeft`.
 */
async function expectWindow(follower: ModuleFollower, references: ReadonlyMap<number, ReadonlyMap<string, Reference>>, profile: Profile, first: number): Promise<void> {
  const { oldest, height: latest } = follower;
  for (let g = oldest; g <= latest; g++) {
    for (const [name, ref] of references.get(g)!) {
      const at = `${name} at ${g}, seen at ${latest}`;
      expect(follower.view(name, g), `${at}: view`).toEqual(ref.view);
      for (let k = 0; k < ref.view.tables; k++) {
        const answers = await follower.answer({ name, table: k, height: g }, requestsFor(profile, ref.view.rows));
        expect(same(answers, ref.tables[k]!.answers), `${at}, table ${k}: answers`).toBe(true);
        for (let b = 0; b < ref.tables[k]!.masks.length; b++) {
          expect(same(await follower.masks({ name, table: k, block: b, height: g }), ref.tables[k]!.masks[b]!), `${at}, table ${k} block ${b}: masks`).toBe(true);
        }
      }
    }
  }
  const name = follower.names[0]!;
  const rows = follower.view(name).rows;
  for (const g of [...(oldest > first ? [oldest - 1] : []), latest + 1]) {
    await expect(follower.answer({ name, table: 0, height: g }, requestsFor(profile, rows))).rejects.toBeInstanceOf(HeightLeft);
    await expect(follower.masks({ name, table: 0, block: 0, height: g })).rejects.toBeInstanceOf(HeightLeft);
    expect(() => follower.view(name, g)).toThrow(RangeError);
  }
}

describe("the window of past heights", () => {
  for (const [module, names, stream] of [
    ["mod-shielded", SHIELDED, "window/shielded"],
    ["mod-dust", DUST, "window/dust"],
  ] as const) {
    it(`answers every height of the window as tables built whole, at every height of 45: ${module}`, async () => {
      const chain = new TestChain(stream, names, 100).grow(45);
      if (module === "mod-dust") {
        // A first coin appended at one height and rewritten at the next; another rewritten at two heights in a row.
        const coin = new Uint8Array(64).fill(7);
        chain.push({ "first-coins": { appended: [coin] }, "generation-paths": { appended: [new Uint8Array(32).fill(8)] } });
        const key = chain.count("first-coins", chain.height) - 1;
        chain.push({ "first-coins": { rewritten: [{ key, offset: 60, bytes: Uint8Array.of(1, 2, 3, 4) }] } });
        chain.push({ "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(9, 9, 9, 9) }] } });
        chain.push({ "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(8, 8, 8, 8) }] } });
        chain.grow(2);
      }
      const engine = new StandInEngine({ profile: p });
      const follower = await startFollower(chain, engine, p, { window: {} });
      const references = new Map<number, Map<string, Reference>>([[chain.start, await referenceOf(follower, chain, p)]]);
      await expectWindow(follower, references, p, chain.start);
      let left = 0;
      let gained = false;
      const grown = module === "mod-shielded" ? "commitments" : "first-coins";
      for (let h = chain.start + 1; h <= chain.height; h++) {
        const published = await follow(follower, chain, h);
        expect(published.oldest).toBe(windowOf(chain.start, h, DEFAULT_WINDOW_HEIGHTS).oldest);
        expect(published.left).toEqual(h - chain.start >= DEFAULT_WINDOW_HEIGHTS ? [h - DEFAULT_WINDOW_HEIGHTS] : []);
        left += published.left.length;
        references.set(h, await referenceOf(follower, chain, p));
        for (const g of published.left) references.delete(g);
        await expectWindow(follower, references, p, chain.start);
        if (follower.view(grown).cols > follower.view(grown, follower.oldest).cols) gained = true;
        await follower.settled();
        // What the window keeps is bounded: what at most 19 heights changed.
        const report = follower.window();
        let replaced = 0;
        for (const n of Object.values(report.names)) {
          expect(n.heights).toBeLessThanOrEqual(DEFAULT_WINDOW_HEIGHTS - 1);
          for (const t of n.tables) replaced += t.replaced;
        }
        expect(engine.past.size).toBe(replaced);
        expect(report.copies).toBe([...engine.past].filter((b) => b.info().loaded).length);
        expect(report.copies).toBeLessThanOrEqual(replaced);
      }
      expect(left).toBe(45 + (module === "mod-dust" ? 6 : 0) - DEFAULT_WINDOW_HEIGHTS + 1);
      // The cases the chain was drawn for were answered: nothing changed since the height asked, blocks replaced with
      // cells taken back, and a table that gained a block since.
      expect(engine.pastAnswers.some((a) => a.states === 0 && a.cells === 0)).toBe(true);
      expect(engine.pastAnswers.some((a) => a.states > 0 && a.cells > 0)).toBe(true);
      expect(engine.pastAnswers.some((a) => a.states >= 2)).toBe(true);
      expect(engine.pastMade).toBeGreaterThan(0);
      expect(gained).toBe(true);
      follower.close();
      expect(engine.past.size).toBe(0);
      expect(engine.tableCount()).toBe(0);
    }, 120_000);
  }

  it.each([
    ["kept", {}],
    ["made again for each call", { loadedHeights: 1, recentCopies: 0 }],
  ])("keeps the old layout of a split for the heights it served, each with its own call size, then releases it: its copies %s", async (_how, settings) => {
    const chain = new TestChain("split", [{ name: "commitments", layout: "records", recordBytes: 98, initial: 3000, appended: [90, 110] }], 1).grow(30);
    const engine = new StandInEngine({ profile: SPLIT });
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { commitments: { chunk: 1500, margin: 700 } }, window: { heights: 6, ...settings } });
    const references = new Map<number, Map<string, Reference>>([[1, await referenceOf(follower, chain, SPLIT)]]);
    let split = 0;
    let madeForOld = 0;
    let old: StandInTable | undefined;
    for (let h = 2; h <= chain.height; h++) {
      const before = follower.name("commitments").table(0)!.table as StandInTable;
      const published = await follow(follower, chain, h);
      if (published.names[0]!.switched) {
        split = h;
        old = before;
      }
      references.set(h, await referenceOf(follower, chain, SPLIT));
      await expectWindow(follower, references, SPLIT, 1);
      const kept = follower.memory().names.commitments!.kept;
      if (split > 0 && h < split + 5) {
        // The old layout answers the heights before the switch: one table then, two now.
        expect(kept).toHaveLength(1);
        expect(engine.live.has(old!)).toBe(true);
        expect(follower.view("commitments", split - 1).tables).toBe(1);
        expect(follower.view("commitments", h).tables).toBe(2);
        if (split - 2 >= follower.oldest) {
          const made = engine.pastMade;
          await follower.answer({ name: "commitments", table: 0, height: split - 2 }, requestsFor(SPLIT, follower.view("commitments", split - 2).rows));
          madeForOld += engine.pastMade - made;
        }
      } else if (split > 0) {
        // Its last height left: released.
        expect(kept).toEqual([]);
        expect(engine.live.has(old!)).toBe(false);
      }
      await follower.settled();
    }
    expect(split).toBeGreaterThan(2);
    expect(split + 5).toBeLessThan(chain.height);
    // At each of the 4 heights after the switch whose window holds the height before the old layout's last.
    expect(madeForOld).toBe("recentCopies" in settings ? 4 : 0);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  }, 120_000);

  it("keeps the old layout of a capacity step built for a block that did not fit", async () => {
    const chain = new TestChain("forced", [{ name: "commitments", layout: "records", recordBytes: 98, initial: 1200, appended: [5, 5] }], 1);
    chain.grow(3);
    chain.push({ commitments: { appended: Array.from({ length: 3000 }, (_, i) => new Uint8Array(98).fill(i & 0xff)) } });
    chain.grow(3);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } }, window: { heights: 4 } });
    const references = new Map<number, Map<string, Reference>>([[1, await referenceOf(follower, chain, p)]]);
    for (let h = 2; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
      await expectWindow(follower, references, p, 1);
    }
    expect(follower.view("commitments", follower.oldest).capacity).toBeGreaterThan(2);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("answers the same bytes with every copy made again, and fails the calls whose copy cannot be made, which the next one makes", async () => {
    const chain = new TestChain("window/made", DUST, 100).grow(14);
    let broken = false;
    const engine = new StandInEngine({
      profile: p,
      makeHook: () => {
        if (broken) throw new Error("no memory for a copy");
      },
    });
    const told: string[] = [];
    const follower = await startFollower(chain, engine, p, { window: { heights: 6, loadedHeights: 1, recentCopies: 0 }, onBuildError: (name, error) => told.push(`${name}: ${String(error)}`) });
    const references = new Map<number, Map<string, Reference>>([[100, await referenceOf(follower, chain, p)]]);
    for (let h = 101; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
      await expectWindow(follower, references, p, 100);
      expect([...engine.past].filter((b) => b.info().loaded)).toEqual([]);
      expect(follower.window()).toMatchObject({ copies: 0, copyBytes: 0, copiesMade: engine.pastMade, copiesMadeMs: 2 * engine.pastMade, copiesRefused: 0 });
    }
    expect(engine.pastMade).toBeGreaterThan(20);
    expect(told).toEqual([]);
    // A copy that cannot be made: the calls that wait for it fail as the server's failure, never as another answer and
    // never as a height that left. It is told once, and nothing of it is kept: the next call makes it.
    const at = { name: "first-coins", table: 0, height: follower.oldest };
    const call = requestsFor(p, follower.view(at.name, at.height).rows);
    broken = true;
    const failures = await Promise.allSettled(Array.from({ length: 3 }, () => follower.answer(at, call)));
    for (const failure of failures) {
      expect(failure).toMatchObject({ status: "rejected", reason: { kind: "failed" } });
      expect((failure as PromiseRejectedResult).reason).not.toBeInstanceOf(HeightLeft);
    }
    expect(told.length).toBeGreaterThan(0);
    expect(new Set(told).size).toBe(1);
    expect(told.length).toBeLessThanOrEqual([...engine.past].filter((b) => b.info().failed > 0).length);
    expect(told[0]).toContain("no memory for a copy");
    broken = false;
    expect(same(await follower.answer(at, call), references.get(at.height)!.get(at.name)!.tables[0]!.answers)).toBe(true);
    follower.close();
  }, 120_000);

  it("keeps a copy made again for a call: the next calls at its height make none", async () => {
    const chain = new TestChain("window/kept", DUST, 100).grow(10);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { window: { heights: 10 } });
    for (let h = 101; h <= chain.height; h++) await follow(follower, chain, h);
    const at = { name: "first-coins", table: 0, height: follower.oldest };
    const call = requestsFor(p, follower.view(at.name, at.height).rows);
    // Calls at once share the making; the later ones find the copies in memory.
    const [first, ...others] = await Promise.all(Array.from({ length: 5 }, () => follower.answer(at, call)));
    const made = engine.pastMade;
    expect(made).toBeGreaterThan(0);
    for (const b of engine.past) expect(b.info().made).toBeLessThanOrEqual(1);
    for (let i = 0; i < 3; i++) others.push(await follower.answer(at, call));
    for (const answers of others) expect(same(answers, first!)).toBe(true);
    expect(engine.pastMade).toBe(made);
    expect(follower.window().copiesMade).toBe(made);
    follower.close();
  });

  it("keeps in memory the copies the latest heights need, and of the others the most recently used of each block", async () => {
    const chain = new TestChain("window/latest", DUST, 100).grow(28);
    for (const [loadedHeights, recentCopies] of [[undefined, undefined], [1, 0], [3, 0], [1, 3], [6, 2], [DEFAULT_WINDOW_HEIGHTS, 0]] as const) {
      const draw = seeded(0x144);
      const engine = new StandInEngine({ profile: p });
      const follower = await startFollower(chain, engine, p, {
        window: { ...(loadedHeights === undefined ? {} : { loadedHeights }), ...(recentCopies === undefined ? {} : { recentCopies }) },
      });
      const latest = loadedHeights ?? DEFAULT_LOADED_HEIGHTS;
      const recent = recentCopies ?? DEFAULT_RECENT_COPIES;
      expect(follower.window()).toMatchObject({ loadedHeights: latest, recentCopies: recent, copies: 0, copyBytes: 0, copiesMade: 0 });
      // The rule, kept here from the heights and the calls alone: each replaced block's last height, and for each block of
      // a table the others in memory, the least recently used first.
      const last = new Map<StandInPastBlock, number>();
      const others = new Map<string, StandInPastBlock[]>();
      const use = (b: StandInPastBlock): void => {
        const piece = `${b.table.number}/${b.block}`;
        const list = [...(others.get(piece) ?? []).filter((o) => o !== b), b];
        others.set(piece, list.slice(Math.max(0, list.length - recent)));
      };
      const check = (at: string): void => {
        const kept = [...engine.past].filter((b) => b.info().loaded);
        const expected = [...last].filter(([b, to]) => to > follower.height - latest || others.get(`${b.table.number}/${b.block}`)!.includes(b)).map(([b]) => b);
        expect(kept.map((b) => `${b.table.number}/${b.block} to ${last.get(b)}`).sort(), at).toEqual(expected.map((b) => `${b.table.number}/${b.block} to ${last.get(b)}`).sort());
        expect(follower.window()).toMatchObject({ copies: kept.length, copyBytes: kept.length * p.packingBytes, copiesMade: engine.pastMade });
      };
      for (let h = 101; h <= chain.height; h++) {
        await follow(follower, chain, h);
        for (const b of [...last.keys()]) {
          if (!b.released) continue;
          last.delete(b);
          const piece = `${b.table.number}/${b.block}`;
          others.set(piece, (others.get(piece) ?? []).filter((o) => o !== b));
        }
        for (const b of engine.past) if (!last.has(b)) last.set(b, h - 1);
        for (const [b, to] of last) if (to === h - latest) use(b);
        check(`published ${h}, ${latest} + ${recent}`);
        for (let i = 0; i < 3; i++) {
          const g = draw.int(follower.oldest, h);
          for (const name of follower.names) {
            const view = follower.view(name, g);
            await follower.answer({ name, table: 0, height: g }, requestsFor(p, view.rows));
            // Used: for each block served at g that changed since, the replaced block that was served at g.
            const table = follower.name(name).table(0)!.table;
            for (let block = 0; block < view.cols / p.ring; block++) {
              const [used] = [...last].filter(([b, to]) => b.table === table && b.block === block && to >= g).sort(([, a], [, b]) => a - b);
              if (used !== undefined && used[1] <= h - latest) use(used[0]);
            }
          }
          check(`answered at ${g} of ${h}, ${latest} + ${recent}`);
        }
      }
      // Copies were made again wherever one could be missing: none with every height of the window's in memory.
      if (latest === DEFAULT_WINDOW_HEIGHTS) expect(engine.pastMade).toBe(0);
      else expect(engine.pastMade).toBeGreaterThan(5);
      follower.close();
      expect(engine.past.size).toBe(0);
    }
  }, 60_000);

  it("refuses a call that needs another copy made while the engine makes as many as it does, and drops nothing for it", async () => {
    const chain = new TestChain("window/busy", DUST, 100);
    // The same first coin rewritten at every height: its block has a copy of each height.
    for (let i = 0; i < 6; i++) chain.push({ "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(i, 1, 2, 3) }] } });
    let hold: ReturnType<typeof deferred<void>> | undefined;
    const engine = new StandInEngine({ profile: p, pastPlaces: 1, makeHook: () => hold?.promise });
    const follower = await startFollower(chain, engine, p, { window: { heights: 7, loadedHeights: 1, recentCopies: 1 } });
    const references = new Map<number, Map<string, Reference>>([[100, await referenceOf(follower, chain, p)]]);
    for (let h = 101; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    const rows = follower.view("first-coins").rows;
    const ask = (height: number) => follower.answer({ name: "first-coins", table: 0, height }, requestsFor(p, rows));
    const expected = (height: number) => references.get(height)!.get("first-coins")!.tables[0]!.answers;
    const loaded = (): StandInPastBlock[] => [...engine.past].filter((b) => b.info().loaded);
    const before = loaded();
    expect(before).toHaveLength(1);
    hold = deferred();
    const making = ask(101);
    const busy = await ask(102).catch((error: unknown) => error);
    expect(busy).toBeInstanceOf(HeightBusy);
    expect((busy as Error).cause).toMatchObject({ kind: "past-busy" });
    expect(loaded()).toEqual(before);
    expect(follower.window()).toMatchObject({ copies: 1, copiesMade: 0, copiesRefused: 1 });
    // A call that needs the copy being made waits for it; one whose copy is in memory, and one at the latest height,
    // need no place.
    const joined = ask(101);
    expect(same(await ask(105), expected(105))).toBe(true);
    expect(same(await ask(106), expected(106))).toBe(true);
    hold.resolve();
    hold = undefined;
    expect(same(await making, expected(101))).toBe(true);
    expect(same(await joined, expected(101))).toBe(true);
    expect(engine.pastMade).toBe(1);
    expect(same(await ask(102), expected(102))).toBe(true);
    expect(follower.window()).toMatchObject({ copies: 1, copiesMade: 2, copiesRefused: 1 });
    follower.close();
  });

  it("answers a dropped name at the heights that published it, then releases it once the last of them leaves", async () => {
    const chain = new TestChain("window/dropped", SHIELDED, 10).grow(8);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { window: { heights: 3 } });
    const references = new Map<number, Map<string, Reference>>([[10, await referenceOf(follower, chain, p)]]);
    for (let h = 11; h <= 12; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    await follower.settled();
    const table = follower.name("nullifiers").table(0)!.table;
    expect([...engine.past].some((b) => b.table === table)).toBe(true);
    const tables = engine.tableCount();
    // Dropped after 12 was published: 12 is the last height that published it.
    follower.drop("nullifiers");
    follower.drop("nullifiers");
    expect(follower.names).toEqual(["commitments", "paths"]);
    const without = (h: number) => {
      const { nullifiers: _, ...rest } = chain.changesAt(h);
      return rest;
    };
    const rows = follower.view("nullifiers", 12).rows;
    const asked = (g: number) => follower.answer({ name: "nullifiers", table: 0, height: g }, requestsFor(p, rows));
    for (let h = 13; h <= 14; h++) {
      await expect(follower.prepare(h, chain.changesAt(h))).rejects.toThrow(/nullifiers was dropped/);
      follower.publish(await follower.prepare(h, without(h)));
      await follower.settled();
      references.set(h, await referenceOf(follower, chain, p));
      // The heights of the window that published it answer it as they did; a later one is a name with no table.
      for (let g = follower.oldest; g <= 12; g++) expect(same(await asked(g), references.get(g)!.get("nullifiers")!.tables[0]!.answers), `nullifiers at ${g}, seen at ${h}`).toBe(true);
      await expect(asked(h)).rejects.toBeInstanceOf(NoTable);
      await expect(follower.masks({ name: "nullifiers", table: 0, block: 0, height: h })).rejects.toBeInstanceOf(NoTable);
      expect(follower.memory().names.nullifiers!.tables.length).toBeGreaterThan(0);
    }
    expect(follower.oldest).toBe(12);
    // 12 leaves: its tables and its history are released.
    follower.publish(await follower.prepare(15, without(15)));
    await follower.settled();
    references.set(15, await referenceOf(follower, chain, p));
    expect(follower.memory().names.nullifiers).toBeUndefined();
    expect(follower.window().names.nullifiers).toBeUndefined();
    expect(engine.tableCount()).toBeLessThan(tables);
    expect([...engine.past].filter((b) => b.table === table)).toEqual([]);
    expect(() => follower.drop("nullifiers")).toThrow(RangeError);
    // The other names go on.
    await expectWindow(follower, new Map([...references].map(([g, r]) => [g, new Map([...r].filter(([n]) => n !== "nullifiers"))])), p, 10);
    follower.close();
  });

  it("refuses to drop a name while a height is prepared, and drops it at the next publication with a window of one height", async () => {
    const chain = new TestChain("window/dropped-one", SHIELDED, 10).grow(3);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p);
    const prepared = await follower.prepare(11, chain.changesAt(11));
    expect(() => follower.drop("nullifiers")).toThrow(expect.objectContaining({ kind: "pending" }));
    follower.publish(prepared);
    follower.drop("nullifiers");
    expect(follower.memory().names.nullifiers).toBeDefined();
    const { nullifiers: _, ...rest } = chain.changesAt(12);
    follower.publish(await follower.prepare(12, rest));
    expect(follower.memory().names.nullifiers).toBeUndefined();
    expect(follower.names).toEqual(["commitments", "paths"]);
    follower.close();
  });

  it("finishes an answer whose height leaves while it runs, and refuses a call processed after it left", async () => {
    const chain = new TestChain("window/in-flight", SHIELDED, 10).grow(8);
    let hold: ReturnType<typeof deferred<void>> | undefined;
    const engine = new StandInEngine({ profile: p, answerHook: () => hold?.promise });
    const follower = await startFollower(chain, engine, p, { window: { heights: 3 } });
    const references = new Map<number, Map<string, Reference>>([[10, await referenceOf(follower, chain, p)]]);
    for (let h = 11; h <= 13; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    expect(follower.oldest).toBe(11);
    const rows = follower.view("commitments", 11).rows;
    hold = deferred();
    // Called at 11, the oldest; 11 leaves while the answer runs.
    const running = follower.answer({ name: "commitments", table: 0, height: 11 }, requestsFor(p, rows));
    const current = follower.answer({ name: "commitments", table: 0, height: 13 }, requestsFor(p, rows));
    await follow(follower, chain, 14);
    expect(follower.oldest).toBe(12);
    hold.resolve();
    hold = undefined;
    expect(same(await running, references.get(11)!.get("commitments")!.tables[0]!.answers)).toBe(true);
    expect(same(await current, references.get(13)!.get("commitments")!.tables[0]!.answers)).toBe(true);
    // Made now, for 11: gone.
    await expect(follower.answer({ name: "commitments", table: 0, height: 11 }, requestsFor(p, rows))).rejects.toBeInstanceOf(HeightLeft);
    follower.close();
  });

  it("answers calls at heights of the window made beside 30 heights, and refuses exactly those whose height had left", async () => {
    const chain = new TestChain("window/beside", DUST, 40).grow(30);
    const draw = seeded(0x19f0110);
    let compiles = deferred<void>();
    let compiling = deferred<void>();
    const heldAnswers: (() => void)[] = [];
    const engine = new StandInEngine({
      profile: p,
      compileHook: () => {
        compiling.resolve();
        return compiles.promise;
      },
      answerHook: () => (draw.next() < 0.5 ? undefined : new Promise<void>((resolve) => heldAnswers.push(resolve))),
    });
    compiles.resolve();
    const follower = await startFollower(chain, engine, p, { window: { heights: 5, loadedHeights: 1, recentCopies: 1 } });
    const references = new Map<number, Map<string, Reference>>([[40, await referenceOf(follower, chain, p)]]);
    type Result = { height: number; name: string; answer?: Uint8Array; gone?: boolean; left: boolean };
    const results: Promise<Result>[] = [];
    const later: (() => void)[] = [];
    const answer = (name: string, height: number): Promise<Result> => {
      const left = height < follower.oldest || height > follower.height;
      const rows = references.get(Math.min(Math.max(height, 40), follower.height))!.get(name)!.view.rows;
      return follower.answer({ name, table: 0, height }, requestsFor(p, rows)).then(
        (bytes) => ({ height, name, answer: bytes, left }),
        (error: unknown) => {
          if (!(error instanceof HeightLeft)) throw error;
          return { height, name, gone: true, left };
        },
      );
    };
    const ask = (): void => {
      for (const name of follower.names) {
        for (let n = draw.int(0, 2); n > 0; n--) {
          // A height of the window, or the one just before it.
          const height = draw.int(Math.max(40, follower.oldest - 1), follower.height);
          if (draw.next() < 0.3) results.push(new Promise<Result>((resolve, reject) => later.push(() => void answer(name, height).then(resolve, reject))));
          else results.push(answer(name, height));
        }
      }
    };
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    for (let h = 41; h <= chain.height; h++) {
      ask();
      await tick();
      compiles = deferred<void>();
      compiling = deferred<void>();
      const preparing = follower.prepare(h, chain.changesAt(h));
      await compiling.promise;
      ask();
      compiles.resolve();
      follower.publish(await preparing);
      references.set(h, await referenceOf(follower, chain, p));
      for (const made of later.splice(0)) made();
      for (const release of heldAnswers.splice(0)) release();
      ask();
      await tick();
    }
    for (const made of later.splice(0)) made();
    for (let i = 0; i < 10 && heldAnswers.length > 0; i++) {
      for (const release of heldAnswers.splice(0)) release();
      await tick();
    }
    const settled = await Promise.all(results);
    expect(settled.filter((r) => r.answer !== undefined).length).toBeGreaterThan(100);
    expect(settled.filter((r) => r.gone === true).length).toBeGreaterThan(5);
    expect(engine.pastMade).toBeGreaterThan(5);
    for (const r of settled) {
      expect(r.gone === true, `${r.name} at ${r.height}`).toBe(r.left);
      if (r.answer !== undefined) expect(same(r.answer, references.get(r.height)!.get(r.name)!.tables[0]!.answers), `${r.name} at ${r.height}`).toBe(true);
    }
    follower.close();
  });

  it("starts again with a window of one height, the earlier heights gone", async () => {
    const chain = new TestChain("window/restart", SHIELDED, 10).grow(8);
    const engine = new StandInEngine({ profile: p });
    const first = await startFollower(chain, engine, p, { window: {} });
    for (let h = 11; h <= 15; h++) await follow(first, chain, h);
    await first.settled();
    expect(first.oldest).toBe(10);
    // The process dies: nothing is closed. A new follower starts over the same chain.
    const restarted = await startFollower(chain, engine, p, { window: {}, at: 15 });
    expect([restarted.oldest, restarted.height]).toEqual([15, 15]);
    const rows = restarted.view("commitments").rows;
    await expect(restarted.answer({ name: "commitments", table: 0, height: 14 }, requestsFor(p, rows))).rejects.toBeInstanceOf(HeightLeft);
    await follow(restarted, chain, 16);
    expect([restarted.oldest, restarted.height]).toEqual([15, 16]);
    first.close();
    restarted.close();
  });

  it("tells a wrong answer from the reference: a changed block packed with its state now, a cell left out of the take-back", async () => {
    const chain = new TestChain("window/negative", DUST, 100).grow(6);
    let spoil: "state" | "cell" | undefined;
    const inner = new StandInEngine({ profile: p });
    // An engine that drops a block's state, or a cell to take back, from what the follower gives it.
    const engine: TableEngine = {
      build: async (input) => {
        const built = await inner.build(input);
        const table = built.table;
        const spoiled: EngineTable = {
          rows: table.rows,
          capacity: table.capacity,
          prepareBlock: (block, edits) => table.prepareBlock(block, edits),
          serve: (prepared) => table.serve(prepared),
          discard: (prepared) => table.discard(prepared),
          answer: (call) => table.answer(call),
          answerPast: (call, past) =>
            table.answerPast(
              call,
              spoil === "state"
                ? { ...past, states: past.states.slice(1) }
                : spoil === "cell"
                  ? { ...past, rows: past.rows.subarray(1), cols: past.cols.subarray(1), before: past.before.subarray(1) }
                  : past,
            ),
          masks: (block) => table.masks(block),
          info: () => table.info(),
          release: () => table.release(),
        };
        return { ...built, table: spoiled };
      },
    };
    const follower = await startFollower(chain, engine, p, { window: { heights: 7 } });
    const references = new Map<number, Map<string, Reference>>([[100, await referenceOf(follower, chain, p)]]);
    for (let h = 101; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    await expectWindow(follower, references, p, 100);
    const ask = (g: number) => follower.answer({ name: "first-coins", table: 0, height: g }, requestsFor(p, follower.view("first-coins", g).rows));
    const g = 100;
    expect(same(await ask(g), references.get(g)!.get("first-coins")!.tables[0]!.answers)).toBe(true);
    spoil = "state";
    await expect(ask(g)).rejects.toMatchObject({ kind: "invalid" });
    spoil = "cell";
    expect(same(await ask(g), references.get(g)!.get("first-coins")!.tables[0]!.answers)).toBe(false);
    follower.close();
  });

  it("refuses a window of no height, and settings that are not whole numbers in range", async () => {
    const chain = new TestChain("window/options", SHIELDED, 10);
    const engine = new StandInEngine({ profile: p });
    await expect(startFollower(chain, engine, p, { window: { heights: 0 } })).rejects.toThrow(/whole number of 1 or more heights/);
    for (const loadedHeights of [0, 1.5]) {
      await expect(startFollower(chain, engine, p, { window: { loadedHeights } })).rejects.toThrow(/heights kept loaded are a whole number of 1 or more/);
    }
    for (const recentCopies of [-1, 1.5]) {
      await expect(startFollower(chain, engine, p, { window: { recentCopies } })).rejects.toThrow(/recent copies kept are a whole number of 0 or more/);
    }
    // A window of one height keeps nothing.
    const one = await startFollower(chain.grow(3), engine, p, { window: { heights: 1 } });
    for (let h = 11; h <= 13; h++) await follow(one, chain, h);
    expect(engine.past.size).toBe(0);
    expect(one.oldest).toBe(13);
    one.close();
  });
});

describe("a height since which a table a device answers did not change", () => {
  type Changes = Parameters<TestChain["push"]>[0];
  /** What a call at a height of the window finds of a table since. */
  type Since = "latest" | "unchanged" | "changed" | "grown" | "old layout";

  /** `engine`, each answer made with the blocks served now compared with the engine's answer at an earlier height for nothing changed since. */
  function bothWays(engine: StandInEngine, compared: { count: number }): TableEngine {
    return {
      build: async (input) => {
        const built = await engine.build(input);
        const table = built.table;
        const now = table.answer.bind(table);
        table.answer = async (call) => {
          const nothing = { blocks: table.info().blocks, states: [], rows: new Uint32Array(), cols: new Uint32Array(), before: new Uint16Array() };
          const [answered, past] = await Promise.all([now(call), table.answerPast(call, nothing)]);
          engine.pastAnswers.pop();
          expect(same(answered.answers, past.answers) && answered.generation === past.generation).toBe(true);
          compared.count++;
          return answered;
        };
        return built;
      },
    };
  }

  const RECORDS: NameSpec = { name: "commitments", layout: "records", recordBytes: 98, initial: 1250, appended: [0, 0] };
  const LEAVES: NameSpec = { name: "paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "commitments" };
  const COINS: NameSpec = { name: "first-coins", layout: "records", recordBytes: 64, initial: 2030, appended: [0, 0] };
  const records = (count: number, fill: number): { appended: Uint8Array[] } => ({ appended: Array.from({ length: count }, (_, i) => new Uint8Array(98).fill(fill + i)) });
  const leaves = (count: number, fill: number): { appended: Uint8Array[] } => ({ appended: Array.from({ length: count }, (_, i) => new Uint8Array(32).fill(fill + i)) });
  const outputs = (count: number, fill: number) => ({ commitments: records(count, fill), paths: leaves(count, fill) });

  it.each([
    ["one table that grows, then is built again", p, [RECORDS, LEAVES, COINS], { commitments: { chunk: 1330, margin: 1 } }, ["latest", "unchanged", "changed", "grown", "old layout"]],
    ["a table that splits", SPLIT, [{ ...RECORDS, initial: 4400 }], { commitments: { chunk: 1500, margin: 700 } }, ["latest", "unchanged", "changed", "old layout"]],
  ] as const)("is answered as the latest height, and every other height as before, with the same bytes: %s", async (what, profile, names, sizing, meets) => {
    // Chain blocks that change every table, some of them, one block of one, or nothing; two blocks of records in a row
    // take a new column block, then a new layout.
    const chain = new TestChain(`unchanged/${what}`, names, 1);
    const both = names.length > 1;
    const change = (count: number, fill: number): Changes => (both ? outputs(count, fill) : { commitments: records(count, fill) });
    const rewrite = (n: number): Changes => (both ? { "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(n, 1, 2, 3) }] } } : {});
    for (const n of [0, 1, 2, 3]) {
      for (const changes of [change(2, n), {}, rewrite(n), {}, {}, change(35, 40 * n)]) chain.push(changes);
    }
    const compared = { count: 0 };
    const engine = new StandInEngine({ profile, backend: "metal" });
    const follower = await startFollower(chain, bothWays(engine, compared), profile, { sizing, window: { heights: 8, loadedHeights: 1, recentCopies: 1 } });
    const references = new Map<number, Map<string, Reference>>([[1, await referenceOf(follower, chain, profile)]]);
    const met = new Map<Since, number>();
    for (let h = 2; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, profile));
      for (let g = follower.oldest; g <= h; g++) {
        for (const [name, then] of references.get(g)!) {
          const now = references.get(h)!.get(name)!;
          for (const [k, table] of then.tables.entries()) {
            // Told from the tables built whole at both heights, and the shapes: not from what the follower kept.
            const cells = now.tables[k]?.masks;
            const since: Since =
              g === h
                ? "latest"
                : then.view.capacity !== now.view.capacity || then.view.tables !== now.view.tables || then.view.rows !== now.view.rows
                  ? "old layout"
                  : table.masks.length !== cells!.length
                    ? "grown"
                    : table.masks.every((masks, b) => same(masks, cells![b]!))
                      ? "unchanged"
                      : "changed";
            met.set(since, (met.get(since) ?? 0) + 1);
            const at = `${name} table ${k} at ${g}, seen at ${h}: ${since}`;
            const [answers, past] = [engine.answers.length, engine.pastAnswers.length];
            const given = await follower.answer({ name, table: k, height: g }, requestsFor(profile, then.view.rows));
            expect(same(given, table.answers), at).toBe(true);
            // An old layout is answered as it was before: with its blocks at its last height, and as an earlier height below.
            const last = since === "old layout" && !(engine.pastAnswers.length > past);
            if (last) expect(references.get(g + 1)!.get(name)!.view.changed[0]![0], at).toBe(g + 1);
            const asNow = since === "latest" || since === "unchanged" || last;
            expect([engine.answers.length - answers, engine.pastAnswers.length - past], at).toEqual(asNow ? [1, 0] : [0, 1]);
          }
        }
      }
      await follower.settled();
    }
    expect([...met.keys()].sort()).toEqual([...meets].sort());
    expect(compared.count).toBeGreaterThan(20);
    follower.close();
    expect(engine.tableCount()).toBe(0);
    expect(engine.past.size).toBe(0);
  }, 60_000);

  it("gives a call its height's bytes when a block that changes the table lands while it is answered", async () => {
    const chain = new TestChain("unchanged/landing", [RECORDS, LEAVES, COINS], 10);
    for (const changes of [outputs(3, 1), {}, {}, outputs(3, 7), {}, outputs(40, 9), {}]) chain.push(changes);
    let held: ReturnType<typeof deferred<void>> | undefined;
    let compiling: ReturnType<typeof deferred<void>> | undefined;
    const engine = new StandInEngine({ profile: p, backend: "metal", answerHook: () => held?.promise, compileHook: () => compiling?.promise });
    const follower = await startFollower(chain, engine, p, { window: { heights: 5 } });
    const references = new Map<number, Map<string, Reference>>([[10, await referenceOf(follower, chain, p)]]);
    const rows = follower.view("commitments").rows;
    const ask = (height: number) => follower.answer({ name: "commitments", table: 0, height }, requestsFor(p, rows));
    let early = 0;
    for (let h = 11; h <= chain.height; h++) {
      const heights = Array.from({ length: h - follower.oldest }, (_, i) => follower.oldest + i);
      const from = engine.answers.length;
      held = deferred();
      // Asked before the next height's blocks compile, while they do, and once they are ready: all before it is served.
      const calls = heights.map((g) => ({ g, answer: ask(g) }));
      compiling = deferred();
      const preparing = follower.prepare(h, chain.changesAt(h));
      calls.push(...heights.map((g) => ({ g, answer: ask(g) })));
      compiling.resolve();
      const prepared = await preparing;
      calls.push(...heights.map((g) => ({ g, answer: ask(g) })));
      early += engine.answers.slice(from).length - 3;
      follower.publish(prepared);
      // And in the same turn as the publication, right after it.
      const after = follower.oldest <= h - 1 ? { g: h - 1, answer: ask(h - 1) } : undefined;
      held.resolve();
      held = undefined;
      compiling = undefined;
      for (const { g, answer } of [...calls, ...(after === undefined ? [] : [after])]) {
        expect(same(await answer, references.get(g)!.get("commitments")!.tables[0]!.answers), `asked at ${g}, ${h} served meanwhile`).toBe(true);
      }
      references.set(h, await referenceOf(follower, chain, p));
    }
    // Calls at an earlier height were among those answered with the blocks served then.
    expect(early).toBeGreaterThan(3);
    follower.close();
  });

  it("needs no copy and no place to make one, and is no use of a copy", async () => {
    const chain = new TestChain("unchanged/copies", [COINS], 100);
    // The same first coin rewritten at five heights, then two chain blocks that change nothing.
    for (let i = 0; i < 5; i++) chain.push({ "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(i, 1, 2, 3) }] } });
    chain.push({});
    chain.push({});
    let hold: ReturnType<typeof deferred<void>> | undefined;
    const engine = new StandInEngine({ profile: p, backend: "metal", pastPlaces: 1, makeHook: () => hold?.promise });
    const follower = await startFollower(chain, engine, p, { window: { heights: 8, loadedHeights: 1, recentCopies: 2 } });
    const references = new Map<number, Map<string, Reference>>([[100, await referenceOf(follower, chain, p)]]);
    for (let h = 101; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    const rows = follower.view("first-coins").rows;
    const ask = (height: number) => follower.answer({ name: "first-coins", table: 0, height }, requestsFor(p, rows));
    const expected = (height: number) => references.get(height)!.get("first-coins")!.tables[0]!.answers;
    const loaded = (): StandInPastBlock[] => [...engine.past].filter((b) => b.info().loaded);
    const kept = loaded();
    expect(kept).toHaveLength(2);
    // The one place is taken by a call at 101, so another height that needs a copy is refused.
    hold = deferred();
    const making = ask(101);
    await expect(ask(102)).rejects.toBeInstanceOf(HeightBusy);
    const before = follower.window();
    const past = engine.pastAnswers.length;
    for (const g of [105, 106, 107, 105]) expect(same(await ask(g), expected(g)), `at ${g}`).toBe(true);
    expect(engine.pastAnswers.length).toBe(past);
    expect(follower.window()).toEqual(before);
    expect(loaded()).toEqual(kept);
    hold.resolve();
    hold = undefined;
    expect(same(await making, expected(101))).toBe(true);
    // The copy made for 101 took the place of the least recently used, 103's: the calls above did not change the order.
    expect(loaded()).toHaveLength(2);
    expect(loaded()).toContain(kept[1]);
    expect(follower.window()).toMatchObject({ copies: 2, copiesMade: 1, copiesRefused: 1 });
    follower.close();
  });

  it("is answered as any earlier height once the CPU answers the table, and by the device again after", async () => {
    const chain = new TestChain("unchanged/backend", [COINS], 1);
    chain.push({ "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(1, 2, 3, 4) }] } });
    chain.push({});
    chain.push({});
    const options = { profile: p, backend: "metal" };
    const engine = new StandInEngine(options);
    const follower = await startFollower(chain, engine, p, { window: { heights: 8 } });
    for (let h = 2; h <= chain.height; h++) await follow(follower, chain, h);
    const expected = (await referenceOf(follower, chain, p)).get("first-coins")!.tables[0]!.answers;
    const rows = follower.view("first-coins").rows;
    // A device that fails leaves its tables to the CPU, and takes them again later.
    for (const [backend, ways] of [["metal", [1, 0]], ["cpu", [0, 1]], ["cuda", [1, 0]]] as const) {
      options.backend = backend;
      const [now, past] = [engine.answers.length, engine.pastAnswers.length];
      expect(same(await follower.answer({ name: "first-coins", table: 0, height: 2 }, requestsFor(p, rows)), expected), backend).toBe(true);
      expect([engine.answers.length - now, engine.pastAnswers.length - past], backend).toEqual(ways);
    }
    follower.close();
  });
});

describe("which copies stay in memory", () => {
  interface Fake {
    readonly block: ReplacedBlock;
    /** An answer has the copy made again, as the engine does; `failed`, it could not be. */
    readonly make: (failed?: boolean) => void;
  }

  /** A replaced block last served at `to`, its copy of 100 bytes in memory. */
  function replaced(to: number, at: { readonly block?: number; readonly table?: number; readonly layout?: number } = {}): Fake {
    let [loaded, released, made, failed] = [true, false, 0, 0];
    const live = (): void => {
      if (released) throw new Error("released");
    };
    const state: EnginePastBlock = {
      block: at.block ?? 0,
      masks: new Uint8Array(),
      letGo: () => {
        live();
        const was = loaded;
        loaded = false;
        return was;
      },
      info: () => {
        live();
        return { loaded, bytes: loaded ? 100 : 0, made, madeMs: 7 * made, failed };
      },
      release: () => {
        loaded = false;
        released = true;
      },
    };
    const block: ReplacedBlock = { name: "n", layout: at.layout ?? 0, table: at.table ?? 0, block: at.block ?? 0, from: to, to, masks: new Uint8Array(), state, left: false };
    const make = (fails = false): void => {
      if (fails) failed++;
      else [loaded, made] = [true, made + 1];
    };
    return { block, make };
  }

  const fail = (error: unknown): never => {
    throw error;
  };
  /** An answer that uses `f`'s copy, `made` while it runs, and that fails with `error`. */
  const answer = (copies: Copies, f: Fake, made?: () => void, error?: unknown): void => {
    copies.using([f.block]);
    made?.();
    copies.used([f.block], error);
  };
  const inMemory = (all: readonly Fake[]): number[] => all.filter((f) => !f.block.left && f.block.state.info().loaded).map((f) => f.block.to);

  it("keeps, of a block replaced at each of 25 heights, what the two settings say, and none of a height that left", () => {
    for (const [loadedHeights, recentCopies, most] of [
      [3, 3, 5],
      [3, 0, 2],
      [1, 0, 0],
      [1, 3, 3],
      [20, 0, 19],
      [20, 3, 19],
      [100, 100, 19],
      [3, 100, 19],
    ] as const) {
      const copies = new Copies(loadedHeights, recentCopies, fail);
      const all: Fake[] = [];
      for (let height = 1; height <= 25; height++) {
        // As a publication does: the heights that left, the block replaced, then the latest heights.
        for (const f of all) if (f.block.to < windowOf(0, height, 20).oldest) copies.leave(f.block);
        const made = replaced(height - 1);
        all.push(made);
        copies.keep(made.block);
        copies.published(height);
        // No call: the newest copies are the most recently used.
        const n = Math.min(height, most);
        expect(inMemory(all), `${loadedHeights} + ${recentCopies}, at ${height}`).toEqual(Array.from({ length: n }, (_, i) => height - n + i));
        expect(copies.report()).toEqual({ copies: n, copyBytes: 100 * n, copiesMade: 0, copiesMadeMs: 0, copiesRefused: 0 });
      }
    }
  });

  it("drops the least recently used of the others, a use being an answer's, and leaves the latest heights' alone", () => {
    const copies = new Copies(2, 2, fail);
    const all = [1, 2, 3, 4, 5].map((to) => replaced(to));
    for (const f of all) copies.keep(f.block);
    copies.published(6);
    // 5 is a latest height's; of 1 to 4, the 2 newest.
    expect(inMemory(all)).toEqual([3, 4, 5]);
    // 3 answers from memory: 4 is now the least recently used, and goes when 1 is made again.
    answer(copies, all[2]!);
    answer(copies, all[0]!, () => all[0]!.make());
    expect(inMemory(all)).toEqual([1, 3, 5]);
    // A latest height's copy used takes no place of the others, and a call that failed is no use.
    answer(copies, all[4]!);
    answer(copies, all[2]!, undefined, new Error("a request of another setup"));
    expect(inMemory(all)).toEqual([1, 3, 5]);
    // A publication makes 5 one of the others, the most recently used: 3 goes.
    const next = replaced(6);
    all.push(next);
    copies.keep(next.block);
    copies.published(7);
    expect(inMemory(all)).toEqual([1, 5, 6]);
    expect(copies.report()).toEqual({ copies: 3, copyBytes: 300, copiesMade: 1, copiesMadeMs: 7, copiesRefused: 0 });
  });

  it("counts the others of each block, table and layout by themselves", () => {
    const copies = new Copies(1, 1, fail);
    const all = [{ block: 0 }, { block: 1 }, { table: 1 }, { layout: 1 }].flatMap((at) => [replaced(1, at), replaced(2, at)]);
    for (const f of all) copies.keep(f.block);
    copies.published(3);
    expect(inMemory(all)).toEqual([2, 2, 2, 2]);
  });

  it("tells once of a copy that could not be made, however many answers waited for it, and counts the calls refused", () => {
    const told: unknown[] = [];
    const copies = new Copies(1, 1, (error) => told.push(error));
    const [old, newer] = [replaced(1), replaced(2)];
    for (const f of [old, newer]) copies.keep(f.block);
    copies.published(3);
    const failure = new Error("no memory");
    copies.using([old.block]);
    answer(copies, old, () => old.make(true), failure);
    copies.used([old.block], failure);
    expect(told).toEqual([failure]);
    expect(inMemory([old, newer])).toEqual([2]);
    copies.refused();
    copies.refused();
    // It fails again, then is made: told again, and in memory.
    answer(copies, old, () => old.make(true), failure);
    expect(told).toHaveLength(2);
    answer(copies, old, old.make);
    expect(inMemory([old, newer])).toEqual([1]);
    expect(copies.report()).toEqual({ copies: 1, copyBytes: 100, copiesMade: 1, copiesMadeMs: 7, copiesRefused: 2 });
  });

  it("releases a block that left while answers used it with the last of them, its making counted and its failure told", () => {
    const told: unknown[] = [];
    const copies = new Copies(1, 1, (error) => told.push(error));
    const [old, newer] = [replaced(1), replaced(2)];
    for (const f of [old, newer]) copies.keep(f.block);
    copies.published(3);
    copies.using([old.block]);
    copies.using([old.block]);
    copies.leave(old.block);
    copies.leave(old.block);
    old.make(true);
    const failure = new Error("no memory");
    copies.used([old.block], failure);
    expect(told).toEqual([failure]);
    old.make();
    copies.used([old.block]);
    expect(() => old.block.state.info()).toThrow("released");
    // It took no place of those in the window.
    expect(inMemory([old, newer])).toEqual([2]);
    copies.leave(newer.block);
    expect(() => newer.block.state.info()).toThrow("released");
    expect(copies.report()).toMatchObject({ copies: 0, copyBytes: 0, copiesMade: 1 });
  });
});
