import { describe, expect, it } from "vitest";

import type { BlockChanges } from "../../../../src/private-sync/tables/follow/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { deferred, expectFollowedEqualsWhole, follow, SHIELDED_NAMES, startFollower } from "./harness.js";
import { StandInEngine, type StandInTable } from "./stand-in-engine.js";

/**
 * A height is prepared, then published or discarded, one at a time: a second preparation waits for neither, and a
 * preparation is served only on the state it was planned on. A preparation that fails is told once every name's
 * placement has ended, and serves nothing of it: a layout built for its block is released, one built in the background
 * is kept when it is the one the block needs, or when the block needs none. Closing releases what a preparation holds. Every table is compared with one built from the
 * layout rules alone.
 */

const p = SMALL;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const records = (n: number, v: number, size = 98): Uint8Array[] => Array.from({ length: n }, (_, i) => new Uint8Array(size).fill((v + i) & 0xff));
const commitments = (initial: number): NameSpec => ({ name: "commitments", layout: "records", recordBytes: 98, initial, appended: [0, 0] });
const firstCoins = (initial: number): NameSpec => ({ name: "first-coins", layout: "records", recordBytes: 64, initial, appended: [0, 0] });
const leaf = (v: number): Uint8Array => new Uint8Array(32).fill(v);

/** Whether a promise has settled, read without waiting for it. */
function watch(promise: Promise<unknown>): { readonly settled: () => boolean } {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  return { settled: () => done };
}

/** A stand-in engine whose builds on `pool` are held while `holding()` says so; `reached` resolves at the first held. */
function heldBuilds(pool: "main" | "build") {
  const hold = deferred();
  const reached = deferred();
  let holding = false;
  const engine = new StandInEngine({
    profile: p,
    buildHook: (at) => {
      if (!holding || at.pool !== pool) return undefined;
      reached.resolve();
      return hold.promise;
    },
  });
  return {
    engine,
    hold: (on: boolean): void => void (holding = on),
    release: (): void => hold.resolve(),
    reached: reached.promise,
  };
}

describe("one prepared height at a time", () => {
  it("refuses a second preparation while a height prepared waits, and prepares the next once it is published", async () => {
    const chain = new TestChain("one-at-a-time", [{ ...commitments(100), appended: [3, 3] }], 1).grow(3);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const two = await follower.prepare(2, chain.changesAt(2));
    await expect(follower.prepare(3, chain.changesAt(3))).rejects.toMatchObject({ kind: "pending" });
    expect(follower.height).toBe(1);
    follower.publish(two);
    await expectFollowedEqualsWhole(follower, chain, p);
    for (let h = 3; h <= chain.height; h++) {
      await follow(follower, chain, h);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    follower.close();
  });

  it("refuses a second preparation while one runs, and a preparation after one is discarded is accepted", async () => {
    const chain = new TestChain("running", [{ ...commitments(100), appended: [3, 3] }], 1).grow(2);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const first = follower.prepare(2, chain.changesAt(2));
    await expect(follower.prepare(2, chain.changesAt(2))).rejects.toMatchObject({ kind: "pending" });
    follower.discard(await first);
    follower.publish(await follower.prepare(2, chain.changesAt(2)));
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });

  it("serves a group table's append and a later rewrite of another of its blocks in order, equal to the chain", async () => {
    const chain = new TestChain("groups-in-order", [{ name: "paths", layout: "groups", recordBytes: 8192, initial: 600, appended: [0, 0] }], 1);
    chain.push({ paths: { appended: [leaf(1), leaf(2), leaf(3)] } });
    chain.push({ paths: { rewritten: [{ key: 5, offset: 0, bytes: leaf(9) }] } });
    chain.push({ paths: { appended: [leaf(4)] } });
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const two = await follower.prepare(2, chain.changesAt(2));
    await expect(follower.prepare(3, chain.changesAt(3))).rejects.toMatchObject({ kind: "pending" });
    follower.publish(two);
    for (let h = 3; h <= chain.height; h++) {
      await follow(follower, chain, h);
      expect(follower.view("paths").count).toBe(chain.count("paths", h));
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    follower.close();
  });

  it("plans a switch only once the height before it is published, so the switch keeps that height's records", async () => {
    const chain = new TestChain("switch-after", [commitments(3000)], 1);
    // The step ends at 4,000 records, reached at 4.
    chain.push({ commitments: { appended: records(990, 1) } });
    chain.push({ commitments: { appended: records(5, 2) } });
    chain.push({ commitments: { appended: records(5, 3) } });
    const held = heldBuilds("build");
    const follower = await startFollower(chain, held.engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    held.hold(true);
    await follow(follower, chain, 2);
    expect(follower.name("commitments").building).toBe("running");
    const three = await follower.prepare(3, chain.changesAt(3));
    held.release();
    await follower.settled();
    expect(follower.name("commitments").building).toBe("ready");
    await expect(follower.prepare(4, chain.changesAt(4))).rejects.toMatchObject({ kind: "pending" });
    expect(follower.publish(three).names[0]!.switched).toBe(false);
    await expectFollowedEqualsWhole(follower, chain, p);
    expect((await follow(follower, chain, 4)).names[0]!.switched).toBe(true);
    expect(follower.view("commitments").count).toBe(chain.count("commitments", 4));
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(held.engine.tableCount()).toBe(0);
  });

  it("refuses to publish a height discarded, published or prepared by another follower, and goes on", async () => {
    const chain = new TestChain("not-waiting", [{ ...commitments(100), appended: [3, 3] }], 1).grow(3);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const other = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const discarded = await follower.prepare(2, chain.changesAt(2));
    follower.discard(discarded);
    expect(() => follower.publish(discarded)).toThrow(expect.objectContaining({ kind: "stale" }));
    const elsewhere = await other.prepare(2, chain.changesAt(2));
    const mine = await follower.prepare(2, chain.changesAt(2));
    expect(() => follower.publish(elsewhere)).toThrow(expect.objectContaining({ kind: "stale" }));
    follower.publish(mine);
    other.publish(elsewhere);
    expect(() => follower.publish(mine)).toThrow(RangeError);
    await follow(follower, chain, 3);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    other.close();
  });

  it("checks every name before serving any table: a name moved on behind its back makes the height stale, nothing served", async () => {
    const chain = new TestChain("check-first", SHIELDED_NAMES, 20).grow(1);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p);
    const before = { masks: follower.name("commitments").masks(0, 0), view: follower.view("commitments") };
    const prepared = await follower.prepare(21, chain.changesAt(21));
    const paths = follower.name("paths");
    paths.serve(await paths.prepare(21, chain.changesAt(21).paths!));
    expect(() => follower.publish(prepared)).toThrow(expect.objectContaining({ kind: "stale" }));
    expect(follower.height).toBe(20);
    expect(follower.view("commitments")).toEqual(before.view);
    expect(follower.name("commitments").masks(0, 0)).toBe(before.masks);
    for (const name of ["commitments", "nullifiers"]) expect((follower.name(name).table(0)!.table as StandInTable).prepared, name).toBe(0);
    // Not a failure while serving: the follower still answers.
    await expect(follower.masks({ name: "commitments", table: 0, block: 0, height: 20 })).resolves.toBe(before.masks);
    follower.close();
  });

  it("a name releases the layout built for a block when its tables moved on while it was built", async () => {
    const chain = new TestChain("name-moved", [commitments(1200)], 1);
    chain.push({ commitments: { appended: records(3000, 1) } });
    const held = heldBuilds("main");
    const follower = await startFollower(chain, held.engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } } });
    const name = follower.name("commitments");
    held.hold(true);
    const big = name.prepare(2, chain.changesAt(2).commitments!);
    await held.reached;
    // Behind the follower's back, the name serves another block at height 2 meanwhile.
    name.serve(await name.prepare(2, { appended: records(2, 9) }));
    held.release();
    await expect(big).rejects.toMatchObject({ kind: "stale" });
    expect(held.engine.tableCount()).toBe(1);
    expect(name.view()).toMatchObject({ height: 2, count: 1202 });
    follower.close();
  });

  it("a name refuses to serve a block planned on a height it no longer serves", async () => {
    const chain = new TestChain("name-stale", [{ ...commitments(100), appended: [3, 3] }], 1).grow(2);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const name = follower.name("commitments");
    const two = await name.prepare(2, chain.changesAt(2).commitments!);
    const three = await name.prepare(3, chain.changesAt(3).commitments!);
    name.serve(two);
    expect(() => name.serve(three)).toThrow(expect.objectContaining({ kind: "stale" }));
    expect(() => name.serve(two)).toThrow(expect.objectContaining({ kind: "stale" }));
    expect(name.view()).toMatchObject({ height: 2, count: chain.count("commitments", 2) });
    name.discard(three);
    name.serve(await name.prepare(3, chain.changesAt(3).commitments!));
    expect(name.view()).toMatchObject({ height: 3, count: chain.count("commitments", 3) });
    follower.close();
  });

  it("a name prepares only a height after the one it serves, and prepares and serves none once closed", async () => {
    const chain = new TestChain("name-closed", [{ ...commitments(100), appended: [3, 3] }], 1).grow(2);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p);
    const name = follower.name("commitments");
    await expect(name.prepare(1, {})).rejects.toThrow("commitments: height 1 is not after 1");
    const two = await name.prepare(2, chain.changesAt(2).commitments!);
    follower.close();
    expect(() => name.serve(two)).toThrow(expect.objectContaining({ kind: "closed" }));
    await expect(name.prepare(2, chain.changesAt(2).commitments!)).rejects.toMatchObject({ kind: "closed" });
    name.discard(two);
    expect(engine.tableCount()).toBe(0);
  });
});

describe("a preparation that fails", () => {
  const good: Readonly<Record<string, BlockChanges>> = { commitments: { appended: records(3000, 1) } };
  const bad: Readonly<Record<string, BlockChanges>> = { ...good, "first-coins": { appended: [new Uint8Array(63)] } };

  it("is told once every name's placement has ended, and releases the layout built for the block", async () => {
    const chain = new TestChain("fails-after-build", [commitments(1200), firstCoins(10)], 1);
    chain.push(good);
    chain.push({ commitments: { appended: records(2, 7) } });
    const held = heldBuilds("main");
    const sizing = { commitments: { chunk: 100, margin: 1 }, "first-coins": { chunk: 100, margin: 1 } };
    const follower = await startFollower(chain, held.engine, p, { sizing });
    const builds = held.engine.builds.length;
    held.hold(true);
    const failing = follower.prepare(2, bad);
    const failed = watch(failing);
    await held.reached;
    await tick();
    // The other name's placement failed at once; the preparation waits for the build its block needs.
    expect(failed.settled()).toBe(false);
    await expect(follower.prepare(2, good)).rejects.toMatchObject({ kind: "pending" });
    expect(held.engine.builds.length - builds).toBe(1);
    held.release();
    await expect(failing).rejects.toThrow(/a record is 64 bytes, got 63/);
    held.hold(false);
    expect(follower.name("commitments").building).toBe("no");
    expect(held.engine.tableCount()).toBe(2);
    expect(follower.height).toBe(1);
    // The block given again builds its own layout and switches to it; the next block keeps every record.
    expect((await follow(follower, chain, 2)).names[0]).toMatchObject({ switched: true, build: { pool: "main" } });
    await expectFollowedEqualsWhole(follower, chain, p);
    await follow(follower, chain, 3);
    expect(follower.view("commitments").count).toBe(chain.count("commitments", 3));
    await expectFollowedEqualsWhole(follower, chain, p);
    expect(held.engine.tableCount()).toBe(2);
    follower.close();
    expect(held.engine.tableCount()).toBe(0);
  });

  it("keeps a layout being built in the background, and switches to it after", async () => {
    const chain = new TestChain("fails-beside-build", [commitments(3000), firstCoins(10)], 1);
    // The step ends at 4,000 records, reached at 4.
    chain.push({ commitments: { appended: records(990, 1) } });
    chain.push({ commitments: { appended: records(5, 2) } });
    chain.push({ commitments: { appended: records(5, 3) } });
    const held = heldBuilds("build");
    const follower = await startFollower(chain, held.engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    held.hold(true);
    await follow(follower, chain, 2);
    expect(follower.name("commitments").building).toBe("running");
    await expect(follower.prepare(3, { ...chain.changesAt(3), "first-coins": { appended: [new Uint8Array(63)] } })).rejects.toThrow(/64 bytes/);
    expect(follower.name("commitments").building).toBe("running");
    await follow(follower, chain, 3);
    await expectFollowedEqualsWhole(follower, chain, p);
    held.release();
    await follower.settled();
    expect(follower.name("commitments").building).toBe("ready");
    expect((await follow(follower, chain, 4)).names[0]!.switched).toBe(true);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(held.engine.tableCount()).toBe(0);
  });

  for (const how of ["fails", "is discarded"] as const) {
    it(`keeps the layout built in the background that the block switches to when the preparation ${how}, and switches to it after`, async () => {
      const chain = new TestChain(`needed/${how}`, [commitments(3000), firstCoins(10)], 1);
      // The step ends at 4,000 records, reached at 3.
      chain.push({ commitments: { appended: records(900, 1) } });
      chain.push({ commitments: { appended: records(150, 2) } });
      const engine = new StandInEngine({ profile: p });
      const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
      await follow(follower, chain, 2);
      await follower.settled();
      const [builds, tables] = [engine.builds.length, engine.tableCount()];
      expect([builds, tables]).toEqual([3, 3]);
      for (let tries = 0; tries < 2; tries++) {
        if (how === "fails") await expect(follower.prepare(3, { ...chain.changesAt(3), "first-coins": { appended: [new Uint8Array(63)] } })).rejects.toThrow(/64 bytes/);
        else follower.discard(await follower.prepare(3, chain.changesAt(3)));
        expect(follower.name("commitments").building).toBe("ready");
        expect(engine.tableCount()).toBe(tables);
      }
      expect((await follow(follower, chain, 3)).names[0]).toMatchObject({ switched: true });
      expect(engine.builds.length).toBe(builds);
      await expectFollowedEqualsWhole(follower, chain, p);
      follower.close();
      expect(engine.tableCount()).toBe(0);
    });
  }

  it("releases a layout built in the background when the block goes past its step and needs another, and that one too", async () => {
    const chain = new TestChain("fails-ready", [commitments(3000), firstCoins(10)], 1);
    // 3,900 records: the layout of the step from 4,000 is ready; 3 reaches 6,900, in the step after that one.
    chain.push({ commitments: { appended: records(900, 1) } });
    chain.push({ commitments: { appended: records(3000, 2) } });
    chain.push({ commitments: { appended: records(4, 3) } });
    const held = heldBuilds("main");
    const follower = await startFollower(chain, held.engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    await follow(follower, chain, 2);
    await follower.settled();
    expect(follower.name("commitments").building).toBe("ready");
    expect(held.engine.tableCount()).toBe(3);
    held.hold(true);
    const failing = follower.prepare(3, { ...chain.changesAt(3), "first-coins": { appended: [new Uint8Array(63)] } });
    await held.reached;
    // The one ready is released before the block's own is built.
    expect(follower.name("commitments").building).toBe("no");
    expect(held.engine.tableCount()).toBe(2);
    held.release();
    await expect(failing).rejects.toThrow(/64 bytes/);
    held.hold(false);
    expect(follower.name("commitments").building).toBe("no");
    expect(held.engine.tableCount()).toBe(2);
    expect(follower.view("commitments")).toMatchObject({ height: 2, count: 3900 });
    await expectFollowedEqualsWhole(follower, chain, p);
    expect((await follow(follower, chain, 3)).names[0]).toMatchObject({ switched: true, build: { pool: "main" } });
    expect(held.engine.tableCount()).toBe(2);
    await expectFollowedEqualsWhole(follower, chain, p);
    await follow(follower, chain, 4);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(held.engine.tableCount()).toBe(0);
  });
});

describe("closing while a height is prepared", () => {
  it("releases the layout a height waits for on the main pool when the build ends after the close", async () => {
    const chain = new TestChain("close-during-build", [commitments(1200)], 1);
    chain.push({ commitments: { appended: records(3000, 1) } });
    const held = heldBuilds("main");
    const follower = await startFollower(chain, held.engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } } });
    held.hold(true);
    const preparing = follower.prepare(2, chain.changesAt(2));
    await held.reached;
    follower.close();
    expect(held.engine.tableCount()).toBe(0);
    held.release();
    await expect(preparing).rejects.toMatchObject({ kind: "closed" });
    expect(held.engine.tableCount()).toBe(0);
  });

  it("refuses a height that waits for the layout built in the background, and releases that one when its build ends", async () => {
    const chain = new TestChain("close-during-wait", [commitments(3000)], 1);
    chain.push({ commitments: { appended: records(990, 1) } });
    chain.push({ commitments: { appended: records(20, 2) } });
    const held = heldBuilds("build");
    const follower = await startFollower(chain, held.engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    held.hold(true);
    await follow(follower, chain, 2);
    const preparing = follower.prepare(3, chain.changesAt(3));
    const waiting = watch(preparing);
    await held.reached;
    await tick();
    expect(waiting.settled()).toBe(false);
    follower.close();
    expect(held.engine.tableCount()).toBe(0);
    held.release();
    await expect(preparing).rejects.toMatchObject({ kind: "closed" });
    // The start's build and the one waited for: none was made for the height.
    expect(held.engine.builds.map((b) => b.pool)).toEqual(["main", "build"]);
    expect(held.engine.tableCount()).toBe(0);
  });

  it("refuses a height whose blocks compiled across the close, and leaves nothing", async () => {
    const chain = new TestChain("close-during-compile", [{ ...commitments(1200), appended: [3, 3] }], 1).grow(1);
    const hold = deferred();
    const reached = deferred();
    let holding = false;
    const engine = new StandInEngine({
      profile: p,
      compileHook: () => {
        if (!holding) return undefined;
        reached.resolve();
        return hold.promise;
      },
    });
    const follower = await startFollower(chain, engine, p);
    holding = true;
    const preparing = follower.prepare(2, chain.changesAt(2));
    await reached.promise;
    follower.close();
    hold.resolve();
    await expect(preparing).rejects.toMatchObject({ kind: "closed" });
    expect(engine.tableCount()).toBe(0);
  });

  it("releases the layout built for a height prepared and not published", async () => {
    const chain = new TestChain("close-waiting", [commitments(1200)], 1);
    chain.push({ commitments: { appended: records(3000, 1) } });
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } } });
    const prepared = await follower.prepare(2, chain.changesAt(2));
    expect(prepared.names[0]).toMatchObject({ switched: true });
    expect(engine.tableCount()).toBe(2);
    follower.close();
    expect(engine.tableCount()).toBe(0);
    expect(() => follower.publish(prepared)).toThrow(expect.objectContaining({ kind: "closed" }));
  });
});
