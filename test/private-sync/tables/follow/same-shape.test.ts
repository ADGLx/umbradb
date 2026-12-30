import { describe, expect, it } from "vitest";

import { groupsOfLeaves, type ModuleFollower, type NameView } from "../../../../src/private-sync/tables/follow/index.js";
import { allocationFor, type Profile } from "../../../../src/private-sync/tables/index.js";
import { seeded } from "../random.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { deferred, follow, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * Two followers of one chain serve the same tables at every height, however often each was started, whatever margins
 * they have and however long their builds take: a name's shape is a function of its records and its chunk. The
 * followers run over the stand-in engine (`./stand-in-engine.ts`), whose masks and answers are drawn from every cell,
 * on profiles small enough that a name changes shape every few heights; `./addon.test.ts` runs two over the add-on.
 */

/** Names of records: one table up to 2^19 cells, of 256 or 512 rows. */
const RECORDS: Profile = Object.freeze({ ...SMALL, name: "small-records", maxCells: 2 ** 19 });
/** Names of groups: a table of 16, 32, 48 or 64 rows, one group a row, so a name splits past 64 groups. */
const GROUPS: Profile = Object.freeze({ ...SMALL, name: "small-groups", ring: 16, maxRows: 64, maxCells: 2 ** 18 });

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/** What the manifest says of a table's shape, and what a wallet's requests are made for. */
const shapeOf = ({ tables, rows, cols, count }: NameView) => ({ tables, rows, cols, count });

/**
 * Both followers serve the same at every height both hold: each name's tables, rows, columns and records, each block's
 * masks, and each table's answers to the same request bytes.
 */
async function expectSame(a: ModuleFollower, b: ModuleFollower, profile: Profile): Promise<void> {
  expect(b.height).toBe(a.height);
  for (let g = Math.max(a.oldest, b.oldest); g <= a.height; g++) {
    for (const name of a.names) {
      const at = `${name} at ${g}, seen at ${a.height}`;
      const view = a.view(name, g);
      expect(shapeOf(b.view(name, g)), at).toEqual(shapeOf(view));
      const call = requestsFor(profile, view.rows);
      for (let table = 0; table < view.tables; table++) {
        for (let block = 0; block < view.cols / profile.ring; block++) {
          const masks = { name, table, block, height: g };
          expect(same(await b.masks(masks), await a.masks(masks)), `${at}, table ${table} block ${block}: masks`).toBe(true);
        }
        expect(same(await b.answer({ name, table, height: g }, call), await a.answer({ name, table, height: g }, call)), `${at}, table ${table}: answers`).toBe(true);
      }
    }
  }
}

/** The records or groups a name's step counts. */
const entriesOf = (spec: NameSpec, count: number): number => (spec.layout === "groups" ? groupsOfLeaves(count) : count);

/** The tables the rule gives a name of the chain at a height. */
function ruleAt(chain: TestChain, profile: Profile, spec: NameSpec, chunk: number, height: number) {
  const { tables, rows, cols } = allocationFor(profile, spec.recordBytes, { entries: entriesOf(spec, chain.count(spec.name, height)), chunk });
  return { tables, rows, capacity: cols / profile.ring };
}

/** A window of six heights. */
const WINDOW = { heights: 6 };

const records = (name: string, recordBytes: number, initial: number, appended: readonly [number, number], more: Partial<NameSpec> = {}): NameSpec => ({
  name,
  layout: "records",
  recordBytes,
  initial,
  appended,
  ...more,
});
const groups = (name: string, initial: number, appended: readonly [number, number], more: Partial<NameSpec> = {}): NameSpec => ({
  ...records(name, 8192, initial, appended, more),
  layout: "groups",
});

describe("a follower started early and one started late in the same step", () => {
  for (const [what, profile, names, sizing] of [
    [
      "names of records",
      RECORDS,
      [records("commitments", 98, 100, [320, 320]), records("nullifiers", 33, 100, [1000, 1000]), records("first-coins", 64, 100, [500, 500])],
      { commitments: { chunk: 5000 }, nullifiers: { chunk: 16_000 }, "first-coins": { chunk: 8000 } },
    ],
    ["names of groups", GROUPS, [groups("paths", 100, [450, 450]), groups("generation-paths", 300, [400, 400])], { paths: { chunk: 20 }, "generation-paths": { chunk: 18 } }],
  ] as const) {
    it(`serve the same shapes, masks and answers: ${what}`, async () => {
      const chain = new TestChain(`same-shape/early-late/${what}`, names, 1).grow(10);
      const engine = new StandInEngine({ profile });
      const early = await startFollower(chain, engine, profile, { sizing });
      for (let h = 2; h <= 9; h++) await follow(early, chain, h);
      const late = await startFollower(chain, engine, profile, { sizing, at: 9 });
      await expectSame(early, late, profile);
      for (let h = 10; h <= chain.height; h++) {
        await follow(early, chain, h);
        await follow(late, chain, h);
        await expectSame(early, late, profile);
      }
      early.close();
      late.close();
      expect(engine.tableCount()).toBe(0);
    });
  }
});

/**
 * An engine whose builds in the background take a random number of heights: each is held until the follower has
 * published up to 12 heights more, or until a height waits for it.
 */
class SlowEngine {
  readonly engine: StandInEngine;
  #height = 0;
  #holding = true;
  #held: { readonly until: number; readonly release: () => void }[] = [];

  constructor(profile: Profile, random: ReturnType<typeof seeded>) {
    this.engine = new StandInEngine({
      profile,
      buildHook: ({ pool }) => {
        if (pool !== "build" || !this.#holding) return undefined;
        const { promise, resolve } = deferred();
        this.#held.push({ until: this.#height + random.int(1, 12), release: () => resolve() });
        return promise;
      },
    });
  }

  /** Lets go the builds held until `height` or before. */
  published(height: number): void {
    this.#height = height;
    const due = this.#held.filter((h) => h.until <= height);
    this.#held = this.#held.filter((h) => h.until > height);
    for (const { release } of due) release();
  }

  /** Lets every build go, the later ones too. */
  end(): void {
    this.#holding = false;
    for (const { release } of this.#held.splice(0)) release();
  }

  /** `prepared`, its builds let go when it does not settle without them. */
  async through<T>(prepared: Promise<T>): Promise<T> {
    let settled = false;
    const done = prepared.finally(() => (settled = true));
    done.catch(() => {});
    for (let turn = 1; !settled; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (turn % 50 === 0) for (const { release } of this.#held.splice(0)) release();
    }
    return done;
  }
}

interface History {
  readonly what: string;
  readonly profile: Profile;
  readonly names: readonly NameSpec[];
  /** The chunks, and the margins of the follower that runs through: the other has margins of its own. */
  readonly sizing: Readonly<Record<string, { readonly chunk: number; readonly margin: number }>>;
}

const HISTORIES: readonly History[] = [
  {
    what: "names of records",
    profile: RECORDS,
    names: [
      records("commitments", 98, 1000, [40, 160]),
      records("nullifiers", 33, 2000, [100, 400], { nullifiers: true }),
      records("first-coins", 64, 1000, [60, 240], { rewrites: { count: [0, 3], offset: 60, length: 4 } }),
    ],
    sizing: { commitments: { chunk: 2500, margin: 1000 }, nullifiers: { chunk: 7000, margin: 2500 }, "first-coins": { chunk: 4000, margin: 1500 } },
  },
  {
    what: "names of groups",
    profile: GROUPS,
    names: [groups("paths", 1000, [60, 240]), groups("generation-paths", 500, [60, 240], { rewrites: { count: [0, 3], offset: 0, length: 32 } })],
    sizing: { paths: { chunk: 8, margin: 4 }, "generation-paths": { chunk: 12, margin: 6 } },
  },
];

describe("a follower that runs through and one restarted 25 times", () => {
  for (const { what, profile, names, sizing } of HISTORIES) {
    for (const speed of ["at once", "after a random number of heights"] as const) {
      it(`serve the same at every height, and switch at the same ones: ${what}, background builds done ${speed}`, async () => {
        const chain = new TestChain(`same-shape/restarts/${what}`, names, 1).grow(120);
        const chunkOf = (name: string): number => sizing[name]!.chunk;
        const random = seeded(0x137);
        const [slowA, slowB] = [new SlowEngine(profile, seeded(0xa)), new SlowEngine(profile, seeded(0xb))];
        const [engineA, engineB] = speed === "at once" ? [new StandInEngine({ profile }), new StandInEngine({ profile })] : [slowA.engine, slowB.engine];
        const other = Object.fromEntries(names.map(({ name }) => [name, { chunk: chunkOf(name), margin: Math.floor(chunkOf(name) / 5) }]));
        const startB = (at: number) => startFollower(chain, engineB, profile, { sizing: other, window: WINDOW, at });

        const a = await startFollower(chain, engineA, profile, { sizing, window: WINDOW });
        let b: ModuleFollower | undefined = await startB(1);
        const switches = new Map(names.map((n) => [n.name, { heights: [] as number[], splits: 0 }]));
        let waited = 0;
        let switchedB = 0;
        let restarts = 0;
        // The height the other follower is closed after next, and the one it starts at then.
        let closesAt = 1 + random.int(1, 6);
        let startsAt = 0;
        for (let h = 2; h <= chain.height; h++) {
          const published = a.publish(await slowA.through(a.prepare(h, chain.changesAt(h))));
          slowA.published(h);
          if (speed === "at once") await a.settled();
          for (const spec of names) {
            // The rule's allocation at every height, and a switch exactly where it changes.
            const rule = ruleAt(chain, profile, spec, chunkOf(spec.name), h);
            const before = ruleAt(chain, profile, spec, chunkOf(spec.name), h - 1);
            const at = `${spec.name} at ${h}`;
            const { tables, rows, capacity } = a.view(spec.name);
            expect({ tables, rows, capacity }, at).toEqual(rule);
            const timing = published.names.find((n) => n.name === spec.name)!;
            expect(timing.switched, at).toBe(JSON.stringify(rule) !== JSON.stringify(before));
            if (timing.switched) {
              const s = switches.get(spec.name)!;
              s.heights.push(h);
              if (rule.tables > before.tables) s.splits++;
              if (timing.build === undefined && timing.waitMs > 0) waited++;
            }
          }
          if (b === undefined) {
            if (h < startsAt) continue;
            b = await startB(h);
          } else {
            const one = b.publish(await slowB.through(b.prepare(h, chain.changesAt(h))));
            slowB.published(h);
            switchedB += one.names.filter((n) => n.switched).length;
          }
          await expectSame(a, b, profile);
          if (h >= closesAt && restarts < 25) {
            b.close();
            b = undefined;
            restarts++;
            startsAt = h + random.int(1, 3);
            closesAt = startsAt + random.int(0, 5);
          }
        }
        expect(restarts).toBe(25);
        for (const [name, s] of switches) {
          expect(s.heights.length, `${name} switches at ${s.heights.join(", ")}`).toBeGreaterThanOrEqual(3);
          expect(s.splits, `${name} splits`).toBe(1);
        }
        expect(switchedB, "switches the restarted follower went through").toBeGreaterThanOrEqual(3);
        if (speed !== "at once") expect(waited, "switches that waited for a background build").toBeGreaterThanOrEqual(1);
        a.close();
        b?.close();
        // The builds still held end, and leave nothing.
        for (const slow of [slowA, slowB]) slow.end();
        for (let turn = 0; turn < 1000 && engineA.tableCount() + engineB.tableCount() > 0; turn++) await new Promise((resolve) => setImmediate(resolve));
        expect(engineA.tableCount() + engineB.tableCount()).toBe(0);
      }, 120_000);
    }
  }
});
