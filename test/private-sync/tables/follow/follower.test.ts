import { describe, expect, it, vi } from "vitest";

import { FollowError, isBusy, isFollowError, isRefused, ModuleFollower } from "../../../../src/private-sync/tables/follow/index.js";
import { BadRequest, changesSince, HeightLeft, type Manifest, masksToDownload, requestBytes, ServerBusy } from "../../../../src/private-sync/tables/index.js";
import { SMALL, TestChain } from "./chain.js";
import { DUST_NAMES, expectFollowedEqualsWhole, follow, manifestOf, requestsFor, SHIELDED_NAMES, startFollower } from "./harness.js";
import { StandInEngine, StandInError, type StandInTable } from "./stand-in-engine.js";

/**
 * A sync module's names followed block by block over the stand-in engine (`./stand-in-engine.ts`, which keeps every
 * cell), on test chains under the small profile `SMALL`: at every height every table equals one built whole from the
 * chain at that height; untouched blocks are not compiled and keep their masks; the blocks that change agree with what
 * the manifest tells a returning wallet to read again; failures serve nothing.
 */

const p = SMALL;

describe("a followed name, started and changed block by block", () => {
  it("builds every name at the start on the main pool, at the allocation of its records", async () => {
    const chain = new TestChain("start", SHIELDED_NAMES, 100);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p);
    expect(follower.height).toBe(100);
    expect(engine.builds.every((b) => b.pool === "main")).toBe(true);
    // 1,200 records, in the step up to 2,000: 256 rows, 5 records a row, 1,280 a block: 2 blocks allocated, 1 served.
    expect(follower.view("commitments")).toMatchObject({ tables: 1, rows: 256, cols: 256, count: 1200, capacity: 2, changed: [[100]] });
    expect(follower.view("paths")).toMatchObject({ rows: 256, count: 1200, capacity: 16, cols: 16 * 256 });
    expect(follower.view("nullifiers")).toMatchObject({ rows: 256, count: 1100 });
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  for (const [module, names] of [
    ["mod-shielded", SHIELDED_NAMES],
    ["mod-dust", DUST_NAMES],
  ] as const) {
    it(`equals tables built whole at every height of 120: ${module}`, async () => {
      const chain = new TestChain(`whole/${module}`, names, 10).grow(120);
      const engine = new StandInEngine({ profile: p });
      const follower = await startFollower(chain, engine, p);
      const opened = new Set<string>();
      for (let h = 11; h <= chain.height; h++) {
        const published = await follow(follower, chain, h);
        for (const n of published.names) for (const b of n.blocks) opened.add(`${n.name}/${b.block}`);
        await expectFollowedEqualsWhole(follower, chain, p);
      }
      // The chain fills blocks and starts the next: blocks past the first were compiled.
      expect([...opened].some((k) => !k.endsWith("/0"))).toBe(true);
      follower.close();
      expect(engine.tableCount()).toBe(0);
    }, 180_000);
  }

  it("compiles nothing for a table that received nothing, and keeps its masks and changed heights", async () => {
    const chain = new TestChain("nothing", SHIELDED_NAMES, 5);
    chain.push({ commitments: { appended: [new Uint8Array(98).fill(1)] }, paths: { appended: [new Uint8Array(32).fill(2)] } });
    chain.push({});
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p);
    const before = { masks: follower.name("nullifiers").masks(0, 0), changed: follower.view("nullifiers").changed };
    const compiled = engine.compiles.length;
    const first = await follow(follower, chain, 6);
    expect(first.names.find((n) => n.name === "nullifiers")!.blocks).toEqual([]);
    expect(first.names.find((n) => n.name === "commitments")!.blocks.map((b) => b.block)).toEqual([0]);
    expect(follower.name("nullifiers").masks(0, 0)).toBe(before.masks);
    expect(follower.view("nullifiers").changed).toEqual(before.changed);
    expect(follower.view("commitments").changed).toEqual([[6]]);
    const second = await follow(follower, chain, 7);
    expect(second.names.flatMap((n) => n.blocks)).toEqual([]);
    expect(engine.compiles.length - compiled).toBe(2);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });

  it("starts a table with no record, then writes its first", async () => {
    const chain = new TestChain("empty", [{ name: "first-coins", layout: "records", recordBytes: 64, initial: 0, appended: [0, 0] }], 1);
    chain.push({ "first-coins": { appended: [new Uint8Array(64).fill(7)] } });
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    expect(follower.view("first-coins")).toMatchObject({ count: 0, cols: 256 });
    await expectFollowedEqualsWhole(follower, chain, p);
    await follow(follower, chain, 2);
    expect(follower.view("first-coins")).toMatchObject({ count: 1, changed: [[2]] });
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });

  it("leaves every untouched block's masks the same bytes, and asks the engine for no compile of it", async () => {
    const chain = new TestChain("untouched", DUST_NAMES, 1).grow(30);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p);
    for (let h = 2; h <= chain.height; h++) {
      const masks = new Map<string, Uint8Array>();
      for (const name of follower.names) {
        const view = follower.view(name);
        for (let k = 0; k < view.tables; k++) for (let b = 0; b < view.cols / p.ring; b++) masks.set(`${name}/${k}/${b}`, follower.name(name).masks(k, b)!);
      }
      const compiles = engine.compiles.length;
      const published = await follow(follower, chain, h);
      const touched = new Set(published.names.flatMap((n) => n.blocks.map((b) => `${n.name}/${b.table}/${b.block}`)));
      expect(engine.compiles.length - compiles).toBe(touched.size);
      for (const [key, before] of masks) {
        const [name, k, b] = key.split("/");
        const after = follower.name(name!).masks(Number(k), Number(b));
        if (touched.has(key)) expect(after).not.toEqual(before);
        else expect(after).toBe(before);
      }
    }
    follower.close();
  });
});

describe("the blocks that change agree with the manifest's rules", () => {
  for (const [module, names] of [
    ["mod-shielded", SHIELDED_NAMES],
    ["mod-dust", DUST_NAMES],
  ] as const) {
    it(`between any two heights, a returning wallet reads again the blocks that changed: ${module}`, async () => {
      const chain = new TestChain(`manifest/${module}`, names, 50).grow(40);
      const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
      const manifests: Manifest[] = [manifestOf(module, p, follower, 50)];
      const masks: Map<string, Uint8Array>[] = [];
      const keep = (): void => {
        const m = new Map<string, Uint8Array>();
        for (const part of masksToDownload(manifests.at(-1)!)) m.set(`${part.name}/${part.table}/${part.block}`, follower.name(part.name).masks(part.table, part.block)!);
        masks.push(m);
      };
      keep();
      for (let h = 51; h <= chain.height; h++) {
        await follow(follower, chain, h);
        manifests.push(manifestOf(module, p, follower, 50));
        keep();
      }
      let pairs = 0;
      for (let i = 0; i < manifests.length; i += 3) {
        for (let j = i + 1; j < manifests.length; j += 4) {
          const [m0, m1] = [manifests[i]!, manifests[j]!];
          const listed = new Set(changesSince(m0, m1).names.flatMap((n) => n.masks.map((m) => `${m.name}/${m.table}/${m.block}`)));
          const differ = [...masks[j]!].filter(([key, bytes]) => {
            const before = masks[i]!.get(key);
            return before === undefined || !Buffer.from(before).equals(Buffer.from(bytes));
          });
          for (const [key] of differ) expect(listed.has(key), `${key} changed from ${m0.height} to ${m1.height}`).toBe(true);
          // What is listed and did not change is a block of a unit the copy held no record of: read whole.
          for (const key of listed) {
            if (differ.some(([k]) => k === key)) continue;
            expect(masks[i]!.has(key), `${key} listed from ${m0.height} to ${m1.height} though it did not change`).toBe(false);
          }
          pairs++;
        }
      }
      expect(pairs).toBeGreaterThan(20);
      follower.close();
    });
  }
});

describe("a failure while a height is prepared", () => {
  it("serves nothing, discards every prepared block, stays at the height before, and takes the same block again", async () => {
    const chain = new TestChain("failure", SHIELDED_NAMES, 20);
    chain.push({ commitments: { appended: [new Uint8Array(98).fill(1)] }, nullifiers: { appended: [new Uint8Array(33).fill(3)] }, paths: { appended: [new Uint8Array(32).fill(2)] } });
    let fail = false;
    const engine = new StandInEngine({
      profile: p,
      compileHook: async ({ table }) => {
        // The nullifier table's compile fails, after the other tables had time to finish theirs.
        await new Promise((resolve) => setImmediate(resolve));
        if (fail && table === 2) throw new StandInError("failed", "a compile made to fail");
      },
    });
    const follower = await startFollower(chain, engine, p);
    const masks = follower.name("commitments").masks(0, 0);
    fail = true;
    await expect(follower.prepare(21, chain.changesAt(21))).rejects.toThrow(/made to fail/);
    expect(follower.height).toBe(20);
    expect(follower.name("commitments").masks(0, 0)).toBe(masks);
    for (const name of follower.names) expect((follower.name(name).table(0)!.table as StandInTable).prepared, name).toBe(0);
    await expectFollowedEqualsWhole(follower, chain, p);
    fail = false;
    await follow(follower, chain, 21);
    expect(follower.height).toBe(21);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("refuses a height not after the one served, a name not followed, and a second preparation at once", async () => {
    const chain = new TestChain("refusals", SHIELDED_NAMES, 20).grow(2);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    await expect(follower.prepare(20)).rejects.toThrow(RangeError);
    await expect(follower.prepare(21, { spends: {} })).rejects.toThrow(/no name spends/);
    const first = follower.prepare(21, chain.changesAt(21));
    await expect(follower.prepare(22)).rejects.toMatchObject({ kind: "pending" });
    const prepared = await first;
    follower.discard(prepared);
    expect(follower.height).toBe(20);
    expect(() => follower.publish({ ...prepared, height: 20 })).toThrow(RangeError);
    follower.close();
    await expect(follower.prepare(21)).rejects.toMatchObject({ kind: "closed" });
  });

  it("stops the follower when a table refuses its serve after another was served", async () => {
    const chain = new TestChain("serve-refused", SHIELDED_NAMES, 20).grow(2);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const prepared = await follower.prepare(21, chain.changesAt(21));
    // A block of the paths table served behind the follower's back makes the follower's prepared block of it stale.
    const block = prepared.names.find((n) => n.name === "paths")!.blocks[0]!.block;
    const paths = follower.name("paths").table(0)!.table;
    paths.serve([await paths.prepareBlock(block)]);
    expect(() => follower.publish(prepared)).toThrow(/no prepared block|changed since/);
    await expect(follower.answer({ name: "commitments", table: 0, height: 20 }, requestsFor(p, 256))).rejects.toMatchObject({ kind: "stopped" });
    await expect(follower.masks({ name: "commitments", table: 0, block: 0, height: 20 })).rejects.toMatchObject({ kind: "stopped" });
    await expect(follower.prepare(22)).rejects.toMatchObject({ kind: "stopped" });
    follower.close();
  });
});

describe("the seams of the query and masks routes", () => {
  it("answer at the height served, refuse another as HeightLeft, a request of another setup as BadRequest", async () => {
    const chain = new TestChain("seams", SHIELDED_NAMES, 30).grow(1);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const call = requestsFor(p, 256);
    await expect(follower.answer({ name: "commitments", table: 0, height: 30 }, call)).resolves.toBeInstanceOf(Uint8Array);
    await expect(follower.answer({ name: "commitments", table: 0, height: 29 }, call)).rejects.toBeInstanceOf(HeightLeft);
    const bad = call.slice(0, requestBytes(p, 256));
    bad[0] = 0;
    await expect(follower.answer({ name: "commitments", table: 0, height: 30 }, bad)).rejects.toBeInstanceOf(BadRequest);
    await expect(follower.answer({ name: "commitments", table: 1, height: 30 }, call)).rejects.toThrow(/no table 1/);
    await expect(follower.answer({ name: "spends", table: 0, height: 30 }, call)).rejects.toThrow(/no table 0/);
    expect(await follower.masks({ name: "paths", table: 0, block: 3, height: 30 })).toBe(follower.name("paths").masks(0, 3));
    await expect(follower.masks({ name: "paths", table: 0, block: 3, height: 31 })).rejects.toBeInstanceOf(HeightLeft);
    await expect(follower.masks({ name: "paths", table: 0, block: 99, height: 30 })).rejects.toThrow(/serves no block 99/);
    await follow(follower, chain, 31);
    await expect(follower.answer({ name: "commitments", table: 0, height: 30 }, call)).rejects.toBeInstanceOf(HeightLeft);
    follower.close();
    await expect(follower.answer({ name: "commitments", table: 0, height: 31 }, call)).rejects.toMatchObject({ kind: "closed" });
  });

  it("gives the engine's bound of answers in flight as ServerBusy, and passes any other failure on", async () => {
    const chain = new TestChain("engine-failure", SHIELDED_NAMES, 30);
    let kind = "busy";
    const engine = new StandInEngine({
      profile: p,
      answerHook: () => {
        throw new StandInError(kind, "made to fail");
      },
    });
    const follower = await startFollower(chain, engine, p);
    const ask = (): Promise<unknown> => follower.answer({ name: "commitments", table: 0, height: 30 }, requestsFor(p, 256)).catch((e: unknown) => e);
    const busy = await ask();
    expect(busy).toBeInstanceOf(ServerBusy);
    expect(busy).toMatchObject({ cause: { kind: "busy" } });
    const { cause } = busy as Error;
    expect([isBusy(cause), isBusy(busy), isBusy(undefined), isBusy("busy"), isRefused(null)]).toEqual([true, false, false, false, false]);
    const stale = new FollowError("stale", "the tables changed");
    expect([isFollowError(stale, "stale"), isFollowError(stale, "pending"), isFollowError(stale), isFollowError(busy)]).toEqual([true, false, true, false]);
    kind = "failed";
    const failed = await ask();
    expect(failed).toBeInstanceOf(StandInError);
    expect(failed).not.toBeInstanceOf(BadRequest);
    expect(failed).not.toBeInstanceOf(ServerBusy);
    expect(failed).not.toBeInstanceOf(FollowError);
    follower.close();
  });

  it("reports a failure after a height is served, and the publication stands", async () => {
    const chain = new TestChain("after-publish", SHIELDED_NAMES, 30).grow(2);
    const told: string[] = [];
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p, { onBuildError: (name, e) => void told.push(`${name}: ${(e as Error).message}`) });
    const paths = follower.name("paths");
    paths.afterPublish = () => {
      throw new Error("made to fail after the serve");
    };
    expect((await follow(follower, chain, 31)).height).toBe(31);
    expect(follower.height).toBe(31);
    expect(told).toEqual(["paths: made to fail after the serve"]);
    follower.close();
    // With no handler, it is written with console.warn.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const unheard = await startFollower(chain, new StandInEngine({ profile: p }), p);
      unheard.name("paths").afterPublish = () => {
        throw new Error("made to fail after the serve");
      };
      await follow(unheard, chain, 31);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/paths: after height 31 was published: made to fail after the serve/);
      unheard.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("reports the bytes every table holds", async () => {
    const chain = new TestChain("memory", SHIELDED_NAMES, 30);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const memory = follower.memory();
    expect(Object.keys(memory.names)).toEqual(["commitments", "nullifiers", "paths"]);
    expect(memory.names.commitments!.tables).toEqual([256 * 256 * 2 * 2 + 1000]);
    expect(memory.names.commitments!.building).toEqual([]);
    expect(memory.total).toBe(Object.values(memory.names).reduce((n, m) => n + m.tables.reduce((a, b) => a + b, 0), 0));
    follower.close();
    const none = { tables: [], building: [], kept: [] };
    expect(follower.memory()).toEqual({ names: { commitments: none, nullifiers: none, paths: none }, total: 0 });
  });

  it("refuses names followed twice and options out of range", async () => {
    const chain = new TestChain("options", SHIELDED_NAMES, 30);
    const engine = new StandInEngine({ profile: p });
    const names = [...chain.specs.values()].map((s) => ({ name: s.name, layout: s.layout, recordBytes: s.recordBytes, chunk: 100, source: chain.source(s.name) }));
    await expect(ModuleFollower.start({ engine, profile: p, names: [names[0]!, names[0]!] }, 30)).rejects.toThrow(/twice/);
    await expect(ModuleFollower.start({ engine, profile: p, names: [{ ...names[0]!, chunk: 0 }] }, 30)).rejects.toThrow(/chunk/);
    await expect(ModuleFollower.start({ engine, profile: p, names: [{ ...names[0]!, margin: 1.5 }] }, 30)).rejects.toThrow(/margin/);
    await expect(ModuleFollower.start({ engine, profile: p, names }, -1)).rejects.toThrow(/height/);
  });

  it("releases the tables built when a start fails", async () => {
    const chain = new TestChain("start-fails", SHIELDED_NAMES, 30);
    const engine = new StandInEngine({
      profile: p,
      buildHook: ({ table }) => {
        if (table === 3) throw new StandInError("failed", "a build made to fail");
      },
    });
    await expect(startFollower(chain, engine, p)).rejects.toThrow(/made to fail/);
    expect(engine.tableCount()).toBe(0);
  });
});
