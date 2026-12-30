import { describe, expect, it, vi } from "vitest";

import { type BlockChanges, type EngineBuildInput, type EngineBuilt, groupsOfLeaves } from "../../../../src/private-sync/tables/follow/index.js";
import type { Profile } from "../../../../src/private-sync/tables/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { deferred, expectFollowedEqualsWhole, follow, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * A capacity step and a split: a name changes layout at the chain block whose records reach a step with another
 * allocation, and at no other. The next layout is built before that, on the build pool, from the source while the chain
 * goes on; the changes published meanwhile are written to it, it waits for its block, and it is served at one height
 * for every table of the name. A block that switches waits for that build, or for one made for it on the main pool: one
 * build of a name runs at a time, and two layouts are held at most. The nullifier name grows as any name of records.
 */

const p = SMALL;
/** `SMALL` with a table of at most 2^18 cells: a name of 98-byte records splits past 5,120 records a table. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });

const commitments = (initial: number, appended: readonly [number, number]): NameSpec => ({ name: "commitments", layout: "records", recordBytes: 98, initial, appended });
/** `n` records of 98 bytes. */
const bytes = (n: number): Uint8Array[] => Array.from({ length: n }, (_, i) => new Uint8Array(98).fill(i & 0xff));

/** A stand-in engine with room for `room` tables, those being built included; `most` is the most builds run at once. */
class SmallEngine extends StandInEngine {
  most = 0;
  #running = 0;
  readonly room: number;

  constructor(room: number, options: Omit<ConstructorParameters<typeof StandInEngine>[0], "profile"> = {}) {
    super({ profile: p, ...options });
    this.room = room;
  }

  override async build(input: EngineBuildInput): Promise<EngineBuilt> {
    this.most = Math.max(this.most, ++this.#running);
    try {
      if (this.tableCount() + this.#running > this.room) throw new Error(`room for ${this.room} tables, ${this.tableCount()} held and ${this.#running} being built`);
      return await super.build(input);
    } finally {
      this.#running--;
    }
  }
}

/** Whether chain block `height` takes `spec`'s records (groups for a group table) into another step of `chunk`. */
function entersStep(chain: TestChain, spec: Pick<NameSpec, "name" | "layout">, chunk: number, height: number): boolean {
  const step = (h: number): number => {
    const count = chain.count(spec.name, h);
    return Math.floor((spec.layout === "groups" ? groupsOfLeaves(count) : count) / chunk);
  };
  return step(height) !== step(height - 1);
}

describe("a capacity step in the background", () => {
  it("builds the next layout on the build pool, follows the chain meanwhile, and switches at one height", async () => {
    const chain = new TestChain("step", [commitments(3000, [90, 110])], 1).grow(40);
    const release = deferred();
    const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" ? release.promise : undefined) });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 1500, margin: 700 } } });
    const name = follower.name("commitments");
    const first = follower.view("commitments");
    // 3,000 records, in the step up to 4,500: 4 blocks of 1,280 at 256 rows.
    expect(first).toMatchObject({ tables: 1, rows: 256, capacity: 4 });
    let h = 2;
    while (name.building === "no") {
      await follow(follower, chain, h++);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    const started = h - 1;
    expect(engine.builds.at(-1)).toMatchObject({ pool: "build" });
    for (const stop = h + 4; h < stop; h++) {
      await follow(follower, chain, h);
      expect(name.building).toBe("running");
      expect(follower.view("commitments").capacity).toBe(4);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    release.resolve();
    await follower.settled();
    expect(name.building).toBe("ready");
    expect(engine.tableCount()).toBe(2);
    expect(follower.memory().names.commitments!.building).toHaveLength(1);
    // The layout is ready and waits for its block: the heights before it stay on the tables they had.
    let waited = 0;
    for (; !entersStep(chain, commitments(0, [0, 0]), 1500, h); h++, waited++) {
      expect((await follow(follower, chain, h)).names[0]!.switched).toBe(false);
      expect(name.building).toBe("ready");
      expect(follower.view("commitments")).toMatchObject({ rows: 256, capacity: 4 });
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    expect(waited).toBeGreaterThanOrEqual(2);
    expect(engine.tableCount()).toBe(2);
    const switched = await follow(follower, chain, h);
    expect(switched.names[0]!).toMatchObject({ switched: true, waitMs: 0 });
    expect(switched.names[0]!.build).toBeUndefined();
    const after = follower.view("commitments");
    expect(after).toMatchObject({ rows: 256, capacity: 5 });
    expect(after.changed).toEqual([new Array(after.cols / p.ring).fill(h)]);
    expect(name.building).toBe("no");
    expect(engine.tableCount()).toBe(1);
    expect(h - started).toBeGreaterThan(4);
    await expectFollowedEqualsWhole(follower, chain, p);
    for (h++; h <= chain.height; h++) {
      await follow(follower, chain, h);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("makes a height that switches wait for the build under way, the heights before it answered, then serves it correct", async () => {
    const chain = new TestChain("wait", [commitments(3000, [0, 0])], 1);
    const release = deferred();
    const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" ? release.promise : undefined) });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 1500, margin: 700 } } });
    // The step ends at 4,500 records: 1,000 more leave 500, under the margin; the next 1,000 go past it.
    chain.push({ commitments: { appended: bytes(1000) } });
    await follow(follower, chain, 2);
    expect(follower.name("commitments").building).toBe("running");
    chain.push({ commitments: { appended: bytes(1000) } });
    let done = false;
    const preparing = follower.prepare(3, chain.changesAt(3)).finally(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The build is held: the height waits for it, and a call made meanwhile is answered at the height served.
    expect(done).toBe(false);
    await follower.answer({ name: "commitments", table: 0, height: 2 }, requestsFor(p, follower.view("commitments").rows));
    expect(done).toBe(false);
    release.resolve();
    const published = follower.publish(await preparing);
    expect(published.names[0]).toMatchObject({ switched: true });
    expect(published.names[0]!.waitMs).toBeGreaterThan(0);
    expect(published.names[0]!.build).toBeUndefined();
    expect(follower.view("commitments")).toMatchObject({ count: 5000, capacity: 5 });
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("builds the layout of a block that switches when none is under way, on the main pool", async () => {
    const chain = new TestChain("forced", [commitments(1200, [0, 0])], 1);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } } });
    expect(follower.view("commitments").capacity).toBe(2);
    chain.push({ commitments: { appended: bytes(3000) } });
    const published = await follow(follower, chain, 2);
    expect(published.names[0]).toMatchObject({ switched: true, build: { pool: "main", height: 1 } });
    expect(engine.builds.at(-1)).toMatchObject({ pool: "main" });
    expect(follower.view("commitments")).toMatchObject({ count: 4200, changed: [[2, 2, 2, 2]] });
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  /**
   * A follower of `commitments` whose background builds fail while `failing()` says so: 4,800 records, 30 a block, a
   * chunk of 3,000 and a margin of 1,050, so the next layout is first tried at height 6 and its step is reached at
   * height 41. Returns the heights whose publication tried a build.
   */
  async function failingBuilds(stream: string, failing: () => boolean, onBuildError?: (name: string, error: unknown) => void) {
    const chain = new TestChain(stream, [commitments(4800, [30, 30])], 1).grow(40);
    const engine = new StandInEngine({
      profile: p,
      buildHook: ({ pool }) => {
        if (pool === "build" && failing()) throw new Error("a background build made to fail");
      },
    });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 3000, margin: 1050 } }, ...(onBuildError === undefined ? {} : { onBuildError }) });
    const tried: number[] = [];
    const follow1 = async (h: number): Promise<void> => {
      const builds = engine.builds.filter((b) => b.pool === "build").length;
      await follow(follower, chain, h);
      await follower.settled();
      if (engine.builds.filter((b) => b.pool === "build").length > builds) tried.push(h);
    };
    return { chain, engine, follower, tried, follow1 };
  }

  it("tries a failed background build again after 2, 4, 8, 16 heights, reports each failure, and switches once one is built", async () => {
    const errors: string[] = [];
    let failing = true;
    const run = await failingBuilds("retry", () => failing, (name, e) => void errors.push(`${name}: ${(e as Error).message}`));
    const { follower, tried, follow1 } = run;
    let h = 2;
    for (; tried.length < 4; h++) await follow1(h);
    expect(tried).toEqual([6, 8, 12, 20]);
    expect(errors).toEqual(new Array(4).fill("commitments: a background build made to fail"));
    expect(follower.name("commitments").lastBuildError).toMatchObject({ height: 20, failures: 4, retryAt: 36 });
    expect(follower.name("commitments").building).toBe("no");
    failing = false;
    for (; h <= 36; h++) await follow1(h);
    expect(tried).toEqual([6, 8, 12, 20, 36]);
    expect(follower.name("commitments").building).toBe("ready");
    expect(follower.name("commitments").lastBuildError).toBeUndefined();
    for (; h <= 40; h++) expect((await follow(follower, run.chain, h)).names[0]!.switched).toBe(false);
    expect((await follow(follower, run.chain, 41)).names[0]).toMatchObject({ switched: true, waitMs: 0 });
    const view = follower.view("commitments");
    expect(view.capacity * view.rows).toBeGreaterThan(5 * 256);
    await expectFollowedEqualsWhole(follower, run.chain, p);
    expect(errors).toHaveLength(4);
    follower.close();
  });

  it("writes the first failure of a run with console.warn when the module gives no handler", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { follower, tried, follow1 } = await failingBuilds("retry-unheard", () => true);
      for (let h = 2; tried.length < 3; h++) await follow1(h);
      expect(tried).toEqual([6, 8, 12]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/commitments: a background build failed at height 6 \(tried again from 8; .*\): a background build made to fail/);
      follower.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a failure a report when the module's handler throws: no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const { follower, tried, follow1 } = await failingBuilds("retry-throws", () => true, () => {
        throw new Error("the handler threw");
      });
      for (let h = 2; tried.length < 3; h++) await follow1(h);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(follower.name("commitments").lastBuildError).toMatchObject({ failures: 3 });
      follower.close();
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("releases a layout being built when the follower closes", async () => {
    const chain = new TestChain("close", [commitments(3000, [300, 300])], 1).grow(6);
    const release = deferred();
    const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" ? release.promise : undefined) });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    for (let h = 2; follower.name("commitments").building === "no"; h++) await follow(follower, chain, h);
    expect(follower.name("commitments").building).toBe("running");
    follower.close();
    release.resolve();
    await follower.settled();
    expect(engine.tableCount()).toBe(0);
  });
});

describe("a split in the background", () => {
  it("makes one table two, every record at key mod 2, switched at one height", async () => {
    const chain = new TestChain("split", [commitments(3000, [90, 110])], 1).grow(30);
    const engine = new StandInEngine({ profile: SPLIT });
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { commitments: { chunk: 1500, margin: 700 } } });
    expect(follower.view("commitments").tables).toBe(1);
    let split = 0;
    for (let h = 2; h <= chain.height; h++) {
      const published = await follow(follower, chain, h);
      if (published.names[0]!.switched) {
        split = h;
        // Every table of the name at once, every block new at this height.
        expect(entersStep(chain, commitments(0, [0, 0]), 1500, h)).toBe(true);
        const { cols, changed } = follower.view("commitments");
        expect(changed).toEqual([0, 1].map(() => new Array(cols / p.ring).fill(h)));
      }
      await expectFollowedEqualsWhole(follower, chain, SPLIT);
      await follower.settled();
    }
    expect(split).toBeGreaterThan(2);
    expect(follower.view("commitments").tables).toBe(2);
    expect(engine.tableCount()).toBe(2);
    follower.close();
  });

  it("splits a group table past 256 groups under the small profile, both halves of every group moving together", async () => {
    const leaves: NameSpec = { name: "paths", layout: "groups", recordBytes: 8192, initial: 240 * 256, appended: [250, 350] };
    const chain = new TestChain("split-groups", [leaves], 1).grow(14);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { paths: { chunk: 10, margin: 5 } } });
    expect(follower.view("paths")).toMatchObject({ tables: 1, capacity: 16 });
    for (let h = 2; h <= chain.height; h++) {
      await follow(follower, chain, h);
      await follower.settled();
    }
    expect(follower.view("paths").tables).toBe(2);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });
});

describe("the height of a switch", () => {
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it("is not every multiple of the chunk: a step with the allocation of the one before builds nothing and switches nothing", async () => {
    // 1,280 records a block: capacities 1,500, 2,000 and 2,500 are two blocks, 3,000 is three. The records reach 1,500
    // at height 2, 2,000 at 7 and 2,500 at 12.
    const chain = new TestChain("equal-steps", [commitments(1400, [100, 100])], 1).grow(14);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 500, margin: 200 } } });
    for (let h = 2; h <= chain.height; h++) {
      const published = await follow(follower, chain, h);
      await follower.settled();
      expect(published.names[0]!.switched, `height ${h}`).toBe(h === 12);
      expect(follower.view("commitments").capacity, `height ${h}`).toBe(h < 12 ? 2 : 3);
      // The one layout built starts at 2,300 records, 200 from the step that has another.
      expect(engine.builds.map((b) => b.pool), `height ${h}`).toEqual(h < 10 ? ["main"] : ["main", "build"]);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    follower.close();
  });

  for (const state of ["ready", "still being built"] as const) {
    it(`takes the layout of the records after the block when it goes past a step: the one for the step between, ${state}, is released first`, async () => {
      const chain = new TestChain(`past-a-step/${state}`, [commitments(3000, [0, 0])], 1);
      // Steps of 2,000: 3,900 records start the layout of the next step (5 blocks); 6,900 are in the one after it.
      chain.push({ commitments: { appended: bytes(900) } });
      chain.push({ commitments: { appended: bytes(3000) } });
      chain.push({ commitments: { appended: bytes(5) } });
      const hold = deferred();
      // Room for two layouts only: the tables served and one more.
      const engine = new SmallEngine(2, { buildHook: ({ pool }) => (pool === "build" && state !== "ready" ? hold.promise : undefined) });
      const errors: unknown[] = [];
      const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } }, onBuildError: (_, error) => void errors.push(error) });
      const name = follower.name("commitments");
      await follow(follower, chain, 2);
      if (state === "ready") await follower.settled();
      expect(name.building).toBe(state === "ready" ? "ready" : "running");
      expect(engine.tableCount()).toBe(state === "ready" ? 2 : 1);
      const preparing = follower.prepare(3, chain.changesAt(3));
      for (let i = 0; i < 20; i++) await tick();
      // A build still running ends before the block's own starts.
      expect(engine.builds.map((b) => b.pool)).toEqual(state === "ready" ? ["main", "build", "main"] : ["main", "build"]);
      hold.resolve();
      const published = follower.publish(await preparing);
      expect(published.names[0]).toMatchObject({ switched: true, build: { pool: "main", height: 2 } });
      expect(engine.builds.map((b) => b.pool)).toEqual(["main", "build", "main"]);
      expect(engine.most, "builds at once").toBe(1);
      expect(errors).toEqual([]);
      expect(follower.view("commitments")).toMatchObject({ count: 6900, tables: 1, rows: 512, capacity: 4 });
      expect(name.building).toBe("no");
      expect(engine.tableCount()).toBe(1);
      await expectFollowedEqualsWhole(follower, chain, p);
      expect((await follow(follower, chain, 4)).names[0]!.switched).toBe(false);
      await expectFollowedEqualsWhole(follower, chain, p);
      follower.close();
      expect(engine.tableCount()).toBe(0);
    });
  }

  for (const when of ["before the block", "while the block waits for it"] as const) {
    it(`is the same when the background build fails ${when}: the block has its layout built on the main pool`, async () => {
      const chain = new TestChain(`failed-build/${when}`, [commitments(3000, [0, 0])], 1);
      chain.push({ commitments: { appended: bytes(900) } });
      chain.push({ commitments: { appended: bytes(100) } });
      const hold = deferred();
      const reached = deferred();
      const engine = new StandInEngine({
        profile: p,
        buildHook: ({ pool }) => {
          if (pool !== "build") return undefined;
          reached.resolve();
          if (when === "while the block waits for it") return hold.promise;
          throw new Error("a background build made to fail");
        },
      });
      const errors: string[] = [];
      const follower = await startFollower(chain, engine, p, {
        sizing: { commitments: { chunk: 2000, margin: 1000 } },
        onBuildError: (_, error) => void errors.push((error as Error).message),
      });
      await follow(follower, chain, 2);
      const preparing = follower.prepare(3, chain.changesAt(3));
      await reached.promise;
      await tick();
      if (when === "while the block waits for it") hold.reject(new Error("a background build made to fail"));
      const published = follower.publish(await preparing);
      expect(published.names[0]).toMatchObject({ switched: true, build: { pool: "main", height: 2 } });
      expect(errors).toEqual(["a background build made to fail"]);
      expect(follower.view("commitments")).toMatchObject({ count: 4000, rows: 256, capacity: 5 });
      expect(follower.name("commitments").lastBuildError).toBeUndefined();
      expect(engine.tableCount()).toBe(1);
      await expectFollowedEqualsWhole(follower, chain, p);
      follower.close();
      expect(engine.tableCount()).toBe(0);
    });
  }

  it("is not published when its layout cannot be built: nothing served changes, nothing is left, and the block may be prepared again", async () => {
    const chain = new TestChain("failed-main-build", [commitments(3000, [0, 0])], 1);
    chain.push({ commitments: { appended: bytes(900) } });
    chain.push({ commitments: { appended: bytes(3000) } });
    let failing = true;
    const engine = new StandInEngine({
      profile: p,
      buildHook: ({ pool, table }) => {
        if (pool === "main" && table > 1 && failing) throw new Error("a build made to fail");
      },
    });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    await follow(follower, chain, 2);
    await follower.settled();
    const before = follower.view("commitments");
    expect(follower.name("commitments").building).toBe("ready");
    for (let tries = 0; tries < 2; tries++) {
      await expect(follower.prepare(3, chain.changesAt(3))).rejects.toThrow(/a build made to fail/);
      expect(follower.height).toBe(2);
      expect(follower.view("commitments")).toEqual(before);
      // The tables served, and nothing else: the layout built in the background was for the step between.
      expect(follower.name("commitments").building).toBe("no");
      expect(engine.tableCount()).toBe(1);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    failing = false;
    expect((await follow(follower, chain, 3)).names[0]).toMatchObject({ switched: true, build: { pool: "main" } });
    expect(follower.view("commitments")).toMatchObject({ count: 6900, rows: 512, capacity: 4 });
    expect(engine.tableCount()).toBe(1);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("releases the layout built for a block when the block's changes are refused", async () => {
    const chain = new TestChain("refused-changes", [commitments(1200, [0, 0])], 1);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } } });
    await expect(follower.prepare(2, { commitments: { appended: [...bytes(3000), new Uint8Array(97)] } })).rejects.toThrow(/a record is 98 bytes, got 97/);
    expect(engine.builds).toHaveLength(2);
    expect(engine.tableCount()).toBe(1);
    expect(follower.view("commitments")).toMatchObject({ height: 1, count: 1200 });
    follower.close();
  });

  it("is the next block after a start one record before a multiple, and past for a start at the multiple", async () => {
    const chain = new TestChain("start-before", [commitments(1499, [0, 0])], 1);
    chain.push({ commitments: { appended: bytes(1) } });
    const engine = new StandInEngine({ profile: p });
    const sizing = { commitments: { chunk: 1500, margin: 700 } };
    const before = await startFollower(chain, engine, p, { sizing });
    expect(before.view("commitments")).toMatchObject({ count: 1499, rows: 256, capacity: 2 });
    expect((await follow(before, chain, 2)).names[0]).toMatchObject({ switched: true, build: { pool: "main", height: 1 } });
    const at = await startFollower(chain, engine, p, { sizing, at: 2 });
    for (const follower of [before, at]) {
      expect(follower.view("commitments")).toMatchObject({ count: 1500, rows: 256, capacity: 3 });
      await expectFollowedEqualsWhole(follower, chain, p);
      follower.close();
    }
  });

  it("writes to the new layout the blocks that changed the name meanwhile, and keeps none that changed nothing in it", async () => {
    const chain = new TestChain("empty-changes", [commitments(3000, [0, 0])], 1);
    /** A block's changes that count how often they are read. */
    const counted = (appended: Uint8Array[]): { readonly changes: BlockChanges; reads: number } => {
      const one = {
        reads: 0,
        changes: {
          get appended() {
            one.reads++;
            return appended;
          },
          rewritten: [],
        },
      };
      return one;
    };
    const hold = deferred();
    const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" ? hold.promise : undefined) });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    chain.push({ commitments: { appended: bytes(900) } });
    await follow(follower, chain, 2);
    expect(follower.name("commitments").building).toBe("running");
    const blocks = [counted([]), counted(bytes(10)), counted([]), counted([])];
    for (const block of blocks) {
      const height = chain.push({ commitments: { appended: [...(block.changes.appended ?? [])] } });
      follower.publish(await follower.prepare(height, { commitments: block.changes }));
      block.reads = 0;
    }
    hold.resolve();
    await follower.settled();
    const height = chain.push({ commitments: { appended: bytes(100) } });
    expect((await follow(follower, chain, height)).names[0]!.switched).toBe(true);
    // Only the block with records is read again for the new layout.
    expect(blocks.map((block) => block.reads > 0)).toEqual([false, true, false, false]);
    expect(follower.view("commitments").count).toBe(4010);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });
});

describe("the catch-up of a layout built in the background", () => {
  /**
   * Follows `name` until a next layout starts building, holds that build while up to `heldHeights` heights of the same
   * step are published on the old tables (at least two), lets it go, follows the rest of the step on the old tables, and
   * switches at the block that reaches the next: a capacity step (`same tables`) or a split (`more tables`). Every
   * height equals tables built from the layout rules alone. Returns the changes the switch caught up with.
   */
  async function throughHeldBuild(
    stream: string,
    profile: Profile,
    spec: NameSpec,
    sizing: { chunk: number; margin: number },
    heldHeights: number,
    expected: "same tables" | "more tables",
  ): Promise<{ appended: number; rewritten: number }> {
    const chain = new TestChain(stream, [spec], 1).grow(80);
    const hold = deferred();
    const engine = new StandInEngine({ profile, buildHook: ({ pool }) => (pool === "build" ? hold.promise : undefined) });
    const follower = await startFollower(chain, engine, profile, { sizing: { [spec.name]: sizing } });
    const name = follower.name(spec.name);
    const before = follower.view(spec.name);
    let h = 2;
    while (name.building === "no") {
      expect((await follow(follower, chain, h++)).names[0]!.switched).toBe(false);
      await expectFollowedEqualsWhole(follower, chain, profile);
      expect(h, "a build starts within the chain").toBeLessThan(chain.height - heldHeights);
    }
    const caught = { appended: 0, rewritten: 0 };
    const followOnOld = async (building: "running" | "ready"): Promise<void> => {
      const published = await follow(follower, chain, h);
      expect(published.names[0]!.switched).toBe(false);
      expect(name.building).toBe(building);
      const changes = chain.changesAt(h++)[spec.name]!;
      caught.appended += (changes.appended ?? []).length;
      caught.rewritten += (changes.rewritten ?? []).length;
      await expectFollowedEqualsWhole(follower, chain, profile);
    };
    let held = 0;
    for (; held < heldHeights && !entersStep(chain, spec, sizing.chunk, h); held++) await followOnOld("running");
    expect(held, "heights published while the build was held").toBeGreaterThanOrEqual(2);
    hold.resolve();
    await follower.settled();
    expect(name.building).toBe("ready");
    while (!entersStep(chain, spec, sizing.chunk, h)) await followOnOld("ready");
    const switched = await follow(follower, chain, h);
    expect(switched.names[0]!.switched).toBe(true);
    const after = follower.view(spec.name);
    if (expected === "same tables") expect(after.tables).toBe(before.tables);
    else expect(after.tables).toBeGreaterThan(before.tables);
    expect(after.tables * after.rows * after.capacity).toBeGreaterThan(before.tables * before.rows * before.capacity);
    await expectFollowedEqualsWhole(follower, chain, profile);
    for (const stop = h + 3; ++h <= stop; ) {
      await follow(follower, chain, h);
      await expectFollowedEqualsWhole(follower, chain, profile);
    }
    follower.close();
    expect(engine.tableCount()).toBe(0);
    return caught;
  }

  const firstCoins: NameSpec = {
    name: "first-coins",
    layout: "records",
    recordBytes: 64,
    initial: 3000,
    appended: [40, 80],
    rewrites: { count: [1, 4], offset: 60, length: 4 },
  };
  const generationLeaves: NameSpec = {
    name: "generation-paths",
    layout: "groups",
    recordBytes: 8192,
    initial: 245 * 256,
    appended: [100, 300],
    rewrites: { count: [1, 4], offset: 0, length: 32 },
  };

  it("writes the records appended and rewritten in place meanwhile to a larger layout of first coins", async () => {
    const caught = await throughHeldBuild("catch-up/first-coins/step", p, firstCoins, { chunk: 1000, margin: 600 }, 5, "same tables");
    expect(caught.appended).toBeGreaterThan(0);
    expect(caught.rewritten).toBeGreaterThanOrEqual(5);
  });

  it("writes the records appended and rewritten in place meanwhile to first coins split in two", async () => {
    const caught = await throughHeldBuild("catch-up/first-coins/split", SPLIT, { ...firstCoins, initial: 7000, appended: [40, 120] }, { chunk: 900, margin: 800 }, 5, "more tables");
    expect(caught.rewritten).toBeGreaterThanOrEqual(5);
  });

  it("writes the leaves appended and rewritten in place meanwhile to generation leaves split in two", async () => {
    const caught = await throughHeldBuild("catch-up/generation-paths/split", p, generationLeaves, { chunk: 10, margin: 5 }, 4, "more tables");
    expect(caught.appended).toBeGreaterThan(0);
    expect(caught.rewritten).toBeGreaterThanOrEqual(4);
  });

  for (const state of ["being built", "ready"] as const) {
    for (const [spec, sizing, appended, rewrites, after] of [
      // 4,000 first coins take two blocks of 256 rows, 8,000 four: the step ends at 4,000, reached at 6.
      [{ ...firstCoins, initial: 3900 }, { chunk: 4000, margin: 200 }, 50, [7, 3949], { tables: 1, capacity: 4 }],
      // 256 groups a table: the step ends at 250 groups, reached at 6, and the next one takes two tables.
      [{ ...generationLeaves, initial: 247 * 256 }, { chunk: 10, margin: 5 }, 256, [3, 247 * 256 + 9], { tables: 2 }],
    ] as const) {
      it(`writes the items of blocks that only rewrite, to a layout ${state}: ${spec.name}`, async () => {
        const chain = new TestChain(`catch-up/only-rewrites/${spec.name}`, [spec], 1);
        const item = spec.layout === "groups" ? 32 : spec.recordBytes;
        const more = (n: number, v: number): Uint8Array[] => Array.from({ length: n }, (_, i) => new Uint8Array(item).fill((v + i) & 0xff));
        const rewritten = (key: number, v: number) => ({ key, offset: spec.rewrites!.offset, bytes: new Uint8Array(spec.rewrites!.length).fill(v) });
        chain.push({ [spec.name]: { appended: more(appended, 1) } });
        chain.push({ [spec.name]: { rewritten: [rewritten(rewrites[0], 201)] } });
        chain.push({});
        chain.push({ [spec.name]: { rewritten: [rewritten(rewrites[1], 202), rewritten(rewrites[0] + 1, 203)] } });
        chain.push({ [spec.name]: { appended: more(3 * appended, 9) } });
        const hold = deferred();
        const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" && state === "being built" ? hold.promise : undefined) });
        const follower = await startFollower(chain, engine, p, { sizing: { [spec.name]: sizing } });
        const name = follower.name(spec.name);
        for (let h = 2; h <= 5; h++) {
          expect((await follow(follower, chain, h)).names[0]!.switched).toBe(false);
          if (state === "ready") await follower.settled();
          expect(name.building, `after ${h}`).toBe(state === "ready" ? "ready" : "running");
          await expectFollowedEqualsWhole(follower, chain, p);
        }
        hold.resolve();
        await follower.settled();
        const switched = (await follow(follower, chain, 6)).names[0]!;
        expect(switched).toMatchObject({ switched: true, waitMs: 0 });
        expect(switched.build).toBeUndefined();
        expect(follower.view(spec.name)).toMatchObject(after);
        await expectFollowedEqualsWhole(follower, chain, p);
        follower.close();
        expect(engine.tableCount()).toBe(0);
      });
    }
  }

  /** Nullifier records, appended in chain order: record i is entry i's. */
  const nullifierRecords: NameSpec = { name: "nullifiers", layout: "records", recordBytes: 33, nullifiers: true, initial: 3000, appended: [40, 80] };

  it("writes the nullifier records that came meanwhile at their entries' positions in a larger layout", async () => {
    const caught = await throughHeldBuild("catch-up/nullifiers/step", p, { ...nullifierRecords, initial: 6300 }, { chunk: 1500, margin: 900 }, 4, "same tables");
    expect(caught.appended).toBeGreaterThan(0);
  });

  it("writes the nullifier records that came meanwhile at their entries' positions in a nullifier table split in two", async () => {
    const caught = await throughHeldBuild("catch-up/nullifiers/split", SPLIT, { ...nullifierRecords, initial: 14_000 }, { chunk: 1200, margin: 700 }, 4, "more tables");
    expect(caught.appended).toBeGreaterThan(0);
  });
});
