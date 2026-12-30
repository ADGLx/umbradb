import { describe, expect, it } from "vitest";

import { ModuleFollower } from "../../../../src/private-sync/tables/follow/index.js";
import { NoTable, type Profile } from "../../../../src/private-sync/tables/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { expectFollowedEqualsWhole, follow, namesOf, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * A name whose records no allowed layout holds: more tables than a call takes (8). When the next step has no layout,
 * that is reported and the name goes on to the end of its step; at the chain block whose records reach the next step, it
 * stops following, reported once, and the other names go on: at the same height whatever height the follower started
 * at. Nothing throws after a height is served.
 */

/** `SMALL` with a table of at most 2^18 cells: a table holds 5,120 records of 98 bytes. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });

const records = (n: number, v: number, size: number): Uint8Array[] => Array.from({ length: n }, (_, i) => new Uint8Array(size).fill((v * 7 + i) & 0xff));
const firstCoins: NameSpec = { name: "first-coins", layout: "records", recordBytes: 64, initial: 100, appended: [0, 0] };

/** Reports of build errors, by name, in order. */
function reports(): { readonly list: { name: string; kind: unknown; message: string }[]; readonly onBuildError: (name: string, error: unknown) => void } {
  const list: { name: string; kind: unknown; message: string }[] = [];
  return { list, onBuildError: (name, error) => void list.push({ name, kind: (error as { kind?: unknown }).kind, message: (error as Error).message }) };
}

describe("a name no allowed layout holds", () => {
  it("a name that would need nine tables stops following at the block that reaches that step; the others go on", async () => {
    const commitments: NameSpec = { name: "commitments", layout: "records", recordBytes: 98, initial: 39_000, appended: [0, 0] };
    const chain = new TestChain("nine-tables", [commitments, firstCoins], 1);
    const engine = new StandInEngine({ profile: SPLIT });
    const told = reports();
    const sizing = { commitments: { chunk: 1500, margin: 700 } };
    const follower = await startFollower(chain, engine, SPLIT, { sizing, onBuildError: told.onBuildError });
    // 39,000 records, in the step up to 40,500: 8 tables of 5,120.
    expect(follower.view("commitments")).toMatchObject({ tables: 8 });
    for (const [h, n] of [[2, 600], [3, 500], [4, 500], [5, 10]] as const) {
      chain.push({ commitments: { appended: records(n, h, 98) }, "first-coins": { appended: records(2, h, 64) } });
      await follow(follower, chain, h);
      await follower.settled();
      await expectFollowedEqualsWhole(follower, chain, SPLIT);
    }
    // At 40,100 records the next step's layout (42,000) needs 9 tables: reported, and the name goes on; 40,600 are in
    // that step, though 8 tables would hold them.
    expect(told.list.filter((r) => /next layout cannot be planned at height 3/.test(r.message))).toHaveLength(1);
    const view = follower.view("commitments");
    expect(view).toMatchObject({ height: 4, count: 40_600, tables: 0, cols: 0, stopped: { height: 4 } });
    expect(view.stopped!.reason).toMatch(/commitments stopped following at height 4: no layout of 8 tables or fewer holds 40600 records, a capacity of 42000 with a chunk of 1500: the rule gives 9 tables/);
    expect(told.list.filter((r) => /stopped following/.test(r.message))).toEqual([{ name: "commitments", kind: "no-layout", message: view.stopped!.reason }]);
    expect(follower.view("first-coins")).toMatchObject({ height: 5, count: 108 });
    expect(follower.height).toBe(5);
    // Its calls are refused as a name with no table and it holds no table; the other name's table stays.
    await expect(follower.answer({ name: "commitments", table: 0, height: 5 }, requestsFor(SPLIT, 256))).rejects.toBeInstanceOf(NoTable);
    await expect(follower.masks({ name: "commitments", table: 0, block: 0, height: 5 })).rejects.toBeInstanceOf(NoTable);
    expect(follower.memory().names.commitments).toEqual({ tables: [], building: [], kept: [] });
    expect(engine.tableCount()).toBe(1);
    // A start at that height starts the other names and reports the stopped one.
    const again = reports();
    const restarted = await ModuleFollower.start({ engine, profile: SPLIT, names: namesOf(chain, sizing), onBuildError: again.onBuildError }, 5);
    expect(restarted.view("commitments")).toMatchObject({ height: 5, tables: 0, count: 40_610, stopped: { height: 5 } });
    expect(again.list).toEqual([{ name: "commitments", kind: "no-layout", message: restarted.view("commitments").stopped!.reason }]);
    await expectFollowedEqualsWhole(restarted, chain, SPLIT);
    restarted.close();
    // A follower that started later stops at the same height, and one that starts there starts stopped.
    const later = await startFollower(chain, engine, SPLIT, { sizing, onBuildError: () => {}, at: 3 });
    expect(later.view("commitments")).toMatchObject({ height: 3, tables: 8 });
    await follow(later, chain, 4);
    const there = await startFollower(chain, engine, SPLIT, { sizing, onBuildError: () => {}, at: 4 });
    for (const one of [later, there]) expect(one.view("commitments")).toEqual(view);
    later.close();
    there.close();
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("a group table stops by its groups, and refuses the blocks after", async () => {
    // 256 groups a table under the small profile: a follower of one table a name holds the step up to 250 groups, not the
    // one up to 260.
    const paths: NameSpec = { name: "paths", layout: "groups", recordBytes: 8192, initial: 245 * 256, appended: [0, 0] };
    const chain = new TestChain("two-tables-of-groups", [paths, firstCoins], 1);
    chain.push({ paths: { appended: records(4 * 256, 1, 32) } });
    chain.push({ paths: { appended: records(1, 2, 32) }, "first-coins": { appended: records(1, 2, 64) } });
    chain.push({ paths: { appended: records(1, 3, 32) }, "first-coins": { appended: records(1, 3, 64) } });
    const engine = new StandInEngine({ profile: SMALL });
    const told = reports();
    const names = namesOf(chain, { paths: { chunk: 10, margin: 1 } });
    const follower = await ModuleFollower.start({ engine, profile: SMALL, names, onBuildError: told.onBuildError, maxTables: 1 }, 1);
    expect(follower.view("paths")).toMatchObject({ tables: 1, count: 245 * 256 });
    await follow(follower, chain, 2);
    expect(follower.view("paths")).toMatchObject({ tables: 1, count: 249 * 256 });
    // One group left: the next step's lack of a layout is reported while the name goes on.
    expect(told.list.map((r) => [r.name, r.kind])).toEqual([["paths", "no-layout"]]);
    await follow(follower, chain, 3);
    const name = follower.name("paths");
    expect(name.view()).toMatchObject({ height: 3, tables: 0, count: 249 * 256 + 1, stopped: { height: 3 } });
    expect(name.stopped!.error.message).toMatch(/no layout of 1 tables or fewer holds 250 groups, a capacity of 260 with a chunk of 10: the rule gives 2 tables/);
    expect(name.viewAt(3)).toEqual(name.view());
    expect(name.viewAt(2)).toBeUndefined();
    await expect(name.prepare(4, chain.changesAt(4).paths!)).rejects.toMatchObject({ kind: "not-following" });
    await follow(follower, chain, 4);
    await expectFollowedEqualsWhole(follower, chain, SMALL);
    expect(follower.view("first-coins").count).toBe(102);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });
});
