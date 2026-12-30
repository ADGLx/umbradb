import { describe, expect, it } from "vitest";

import { defaultMargin, ModuleFollower, type RecordSource } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft } from "../../../../src/private-sync/tables/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { expectFollowedEqualsWhole, follow, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/** The follower's edges: its defaults, sources that give the wrong items, a stale preparation, an answer the tables moved under. */

const p = SMALL;
const records = (initial: number): NameSpec => ({ name: "commitments", layout: "records", recordBytes: 98, initial, appended: [0, 0] });

describe("the margin when none is given", () => {
  it("is 1,024 records or 4 groups, at most half the chunk and at least 1", () => {
    expect(defaultMargin("records", 28_000)).toBe(1024);
    expect(defaultMargin("records", 110_000)).toBe(1024);
    expect(defaultMargin("records", 2047)).toBe(1023);
    expect(defaultMargin("records", 1000)).toBe(500);
    expect(defaultMargin("records", 1)).toBe(1);
    expect(defaultMargin("groups", 110)).toBe(4);
    expect(defaultMargin("groups", 38_000)).toBe(4);
    expect(defaultMargin("groups", 8)).toBe(4);
    expect(defaultMargin("groups", 7)).toBe(3);
    expect(defaultMargin("groups", 1)).toBe(1);
  });

  it("is the one a name follows with", async () => {
    const chain = new TestChain("margin", [records(10)], 1);
    const engine = new StandInEngine({ profile: p });
    const follower = await ModuleFollower.start({ engine, profile: p, names: [{ name: "commitments", layout: "records", recordBytes: 98, chunk: 1000, source: chain.source("commitments") }] }, 1);
    expect(follower.name("commitments").margin).toBe(500);
    expect(follower.name("commitments").height).toBe(1);
    follower.close();
    follower.close();
  });
});

describe("a source that gives the wrong items", () => {
  const source = (count: number, give: number, size = 98): RecordSource => ({
    count: () => count,
    read: () => [Array.from({ length: give }, () => new Uint8Array(size))],
  });
  it("refuses more items than asked, fewer, and items of another size", async () => {
    const engine = new StandInEngine({ profile: p });
    const run = (s: RecordSource, layout: "records" | "groups" = "records", recordBytes = 98) =>
      ModuleFollower.start({ engine, profile: p, names: [{ name: "n", layout, recordBytes, chunk: 100, margin: 1, source: s }] }, 1).catch((e: unknown) => e);
    expect(String(await run(source(5, 6)))).toMatch(/gave 6 items of \[0, 5\)/);
    expect(String(await run(source(5, 4)))).toMatch(/gave 4 items/);
    expect(String(await run(source(5, 5, 97)))).toMatch(/a record is 98 bytes/);
    expect(String(await run(source(5, 5, 31), "groups", 8192))).toMatch(/a leaf is 32 bytes/);
    expect(String(await run(source(-1, 0)))).toMatch(/counts -1 items/);
    // A nullifier's 32 bytes where its 33-byte record belongs.
    expect(String(await run(source(5, 5, 32), "records", 33))).toMatch(/a record is 33 bytes/);
    expect(engine.tableCount()).toBe(0);
  });

  it("fills a piece of more items than one turn takes, yielding inside it", async () => {
    // 65,536 leaves in one piece: 256 groups, a full table of the small profile; with its chunk, two tables.
    const leaves: NameSpec = { name: "paths", layout: "groups", recordBytes: 8192, initial: 65_536, appended: [0, 0] };
    const chain = new TestChain("one piece", [leaves], 1);
    const engine = new StandInEngine({ profile: p });
    const one: RecordSource = { count: (h) => chain.count("paths", h), read: (h, first, end) => [chain.items("paths", h).slice(first, end) as Uint8Array[]] };
    const follower = await ModuleFollower.start({ engine, profile: p, names: [{ name: "paths", layout: "groups", recordBytes: 8192, chunk: 8, margin: 1, source: one }] }, 1);
    expect(follower.view("paths").tables).toBe(2);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });
});

describe("a preparation and an answer the tables moved under", () => {
  it("refuses to serve a chain block prepared for tables a switch replaced", async () => {
    const chain = new TestChain("stale", [records(3000)], 1);
    // The step ends at 4,000 records: 2 leaves 1, so the next layout is ready; 3 reaches it and switches.
    chain.push({ commitments: { appended: Array.from({ length: 999 }, () => new Uint8Array(98).fill(1)) } });
    chain.push({ commitments: { appended: [new Uint8Array(98).fill(2)] } });
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    await follow(follower, chain, 2);
    await follower.settled();
    const name = follower.name("commitments");
    expect(name.building).toBe("ready");
    const first = await name.prepare(3, chain.changesAt(3).commitments!);
    const second = await name.prepare(3, chain.changesAt(3).commitments!);
    expect([first, second].map((one) => one.timing.switched)).toEqual([true, true]);
    name.serve(first);
    expect(() => name.serve(second)).toThrow(expect.objectContaining({ kind: "stale" }));
    name.discard(second);
    follower.close();
  });

  it("answers HeightLeft when the table's generation moved after the follower recorded it", async () => {
    const chain = new TestChain("generation", [records(10)], 1);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const table = follower.name("commitments").table(0)!.table;
    table.serve([await table.prepareBlock(0)]);
    const error = await follower.answer({ name: "commitments", table: 0, height: 1 }, requestsFor(p, 256)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HeightLeft);
    follower.close();
  });
});
