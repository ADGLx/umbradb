import { describe, expect, it } from "vitest";
import { DUST_WIPING_FORKS, LEDGER_ORDER, LedgerEras, ledgerMajor } from "../../src/backbone/core-block-commit/ledger-eras.js";
import type { LedgerName } from "../../src/ledger/types.js";

/**
 * The ledger-era helper (`src/backbone/core-block-commit/ledger-eras.ts`) over a stand-in for `core_block_commit.blocks`
 * and `core_block_commit.runtimes`: a chain given as runs of versions, answering the helper's two statements (the
 * bounds of the blocks, then the runtimes rows up to the highest) and counting them. The real tables are read by the
 * replay of the recorded devnet chain (`test/backbone/core-dust-events/replay.test.ts`).
 */

type Runs = readonly (readonly [LedgerName, bigint, bigint])[];

/**
 * A read handle over a chain of `runs` (each `[ledger, first, last]`), counting its statements. Its runtimes rows are
 * at each run's first height and at each height of `specOnly`, a change of the spec version alone (its ledger the
 * run's).
 */
function chain(runs: Runs, specOnly: readonly bigint[] = []) {
  const reads: string[] = [];
  const versionAt = (height: bigint): LedgerName | undefined => runs.find(([, first, last]) => first <= height && height <= last)?.[0];
  const low = runs[0]?.[1] ?? null;
  const high = runs.at(-1)?.[2] ?? null;
  const rows = [
    ...runs.map(([ledger, first]) => ({ height: first, ledger_version: ledger })),
    ...specOnly.map((height) => ({ height, ledger_version: versionAt(height) })),
  ].sort((a, b) => (a.height < b.height ? -1 : a.height > b.height ? 1 : 0));
  return {
    reads,
    async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
      reads.push(sql);
      if (sql.includes("min(height)")) {
        const upTo = params[0] === undefined ? null : BigInt(params[0] as bigint);
        const top = upTo === null || high === null || high <= upTo ? high : upTo;
        return [{ low: low !== null && top !== null && low <= top ? low : null, high: low !== null && top !== null && low <= top ? top : null }];
      }
      const top = BigInt(params[0] as bigint);
      return rows.filter((row) => row.height <= top);
    },
  };
}

const plain = (eras: LedgerEras) => eras.runs.map((run) => [run.ledger, run.first, run.last]);

describe("the ledger eras read from the stored blocks", () => {
  it("of an empty table: nothing held, no era", async () => {
    const eras = await LedgerEras.read(chain([]));
    expect(eras.runs).toEqual([]);
    expect([eras.firstHeight, eras.lastHeight, eras.currentEraStart(), eras.inCurrentEra(0n)]).toEqual([null, null, undefined, false]);
  });

  it("of a chain with one version: one run from genesis, the current era from genesis, two statements", async () => {
    const read = chain([["v9", 0n, 9_999n]]);
    const eras = await LedgerEras.read(read);
    expect(plain(eras)).toEqual([["v9", 0n, 9_999n]]);
    expect([eras.ledgerAt(5_000n), eras.firstHeightOf("v9"), eras.firstHeightOf("v8"), eras.currentEraStart()]).toEqual(["v9", 0n, undefined, 0n]);
    expect([eras.inCurrentEra(0n), eras.inCurrentEra(9_999n), eras.inCurrentEra(10_000n)]).toEqual([true, true, false]);
    expect(read.reads).toHaveLength(2);
  });

  it("of a chain with a fork from v8 to v9: two runs, the Dust era from the first v9 block, its runtimes row", async () => {
    const read = chain([
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 235n],
    ]);
    const eras = await LedgerEras.read(read);
    expect(plain(eras)).toEqual([
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 235n],
    ]);
    expect([eras.ledgerAt(102n), eras.ledgerAt(103n), eras.eraStart(50n), eras.eraStart(200n), eras.currentEraStart()]).toEqual(["v8", "v9-rc5", 0n, 103n, 103n]);
    expect([eras.inCurrentEra(102n), eras.inCurrentEra(103n)]).toEqual([false, true]);
    // The bounds, then the runtimes rows.
    expect(read.reads).toHaveLength(2);
  });

  it("of a Mainnet-sized chain through every v9 build: each change a runtimes row, two statements, one era for all of v9", async () => {
    const runs: Runs = [
      ["v8", 0n, 3_346_138n],
      ["v9-rc3", 3_346_139n, 3_400_000n],
      ["v9-rc5", 3_400_001n, 3_400_001n],
      ["v9", 3_400_002n, 3_610_867n],
    ];
    const read = chain(runs);
    const eras = await LedgerEras.read(read);
    expect(plain(eras)).toEqual(runs);
    expect([eras.eraStart(3_400_001n), eras.eraStart(3_610_867n), eras.eraStart(3_346_138n), eras.currentEraStart()]).toEqual([3_346_139n, 3_346_139n, 0n, 3_346_139n]);
    expect(read.reads).toHaveLength(2);
  });

  it("starts no run at a runtimes row whose ledger is the row before's: a change of the spec version alone", async () => {
    const runs: Runs = [
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 235n],
    ];
    const eras = await LedgerEras.read(chain(runs, [50n, 60n, 200n]));
    expect(plain(eras)).toEqual(runs);
  });

  it("of a database that starts mid-chain: the first run starts at its first stored block", async () => {
    const eras = await LedgerEras.read(chain([["v9", 3_500_000n, 3_500_010n]]));
    expect([eras.firstHeight, eras.firstHeightOf("v9"), eras.currentEraStart(), eras.ledgerAt(3_499_999n)]).toEqual([3_500_000n, 3_500_000n, 3_500_000n, undefined]);
  });

  it("up to a height: the blocks above it are not read", async () => {
    const read = chain([
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 235n],
    ]);
    expect(plain(await LedgerEras.read(read, 102n))).toEqual([["v8", 0n, 102n]]);
    expect(plain(await LedgerEras.read(read, 150n))).toEqual([
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 150n],
    ]);
  });

  it("refuses stored versions that move back, and a version it does not know", async () => {
    await expect(LedgerEras.read(chain([["v9", 0n, 10n], ["v8", 11n, 20n]]))).rejects.toThrow(/moved back/);
    // v9-rc5 at the first and v9 at the last, v8 in between.
    await expect(LedgerEras.read(chain([["v9-rc5", 0n, 10n], ["v8", 11n, 20n], ["v9", 21n, 30n]]))).rejects.toThrow(/moved back/);
    await expect(LedgerEras.read(chain([["v7" as LedgerName, 0n, 10n]]))).rejects.toThrow(/does not know/);
  });

  it("refuses runtimes whose first row is above the first stored block: the version of the blocks below it is not known", async () => {
    const read = chain([["v8", 50n, 100n]]);
    const query = read.query.bind(read);
    const lower = { query: (sql: string, params?: unknown[]) => (sql.includes("min(height)") ? Promise.resolve([{ low: 0n, high: 100n }]) : query(sql, params)) };
    await expect(LedgerEras.read(lower)).rejects.toThrow(/holds no row at or below 0/);
  });
});

describe("the ledger eras kept current block by block", () => {
  it("extends a run, starts one at a version change at the block being written, and the era moves to it", () => {
    const eras = new LedgerEras();
    for (let height = 0n; height <= 102n; height++) eras.observe(height, "v8");
    expect([eras.currentEraStart(), eras.inCurrentEra(102n)]).toEqual([0n, true]);
    eras.observe(103n, "v9-rc5");
    expect(plain(eras)).toEqual([
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 103n],
    ]);
    expect([eras.currentEraStart(), eras.inCurrentEra(102n), eras.inCurrentEra(103n)]).toEqual([103n, false, true]);
    // An upgrade within v9 starts a run, not an era.
    eras.observe(104n, "v9");
    expect([eras.ledgerAt(104n), eras.currentEraStart()]).toEqual(["v9", 103n]);
  });

  it("takes a height again: the same version drops what it held above that height; another drops what it held from that height on", () => {
    const eras = new LedgerEras();
    for (let height = 10n; height <= 20n; height++) eras.observe(height, height < 15n ? "v8" : "v9");
    eras.observe(20n, "v9");
    expect(plain(eras)).toEqual([
      ["v8", 10n, 14n],
      ["v9", 15n, 20n],
    ]);
    // Heights 18 to 20 may be made again: they are no longer held, nor answered for.
    eras.observe(17n, "v9");
    expect(plain(eras)).toEqual([
      ["v8", 10n, 14n],
      ["v9", 15n, 17n],
    ]);
    expect([eras.lastHeight, eras.ledgerAt(18n), eras.inCurrentEra(18n), eras.inCurrentEra(17n)]).toEqual([17n, undefined, false, true]);
    eras.observe(18n, "v9");
    expect(eras.lastHeight).toBe(18n);
    // The same version at the last height of an earlier run drops the later runs.
    eras.observe(14n, "v8");
    expect(plain(eras)).toEqual([["v8", 10n, 14n]]);
    expect(eras.currentEraStart()).toBe(10n);
    for (let height = 15n; height <= 17n; height++) eras.observe(height, "v9");
    eras.observe(15n, "v8");
    expect(plain(eras)).toEqual([["v8", 10n, 15n]]);
    eras.observe(12n, "v9");
    expect(plain(eras)).toEqual([
      ["v8", 10n, 11n],
      ["v9", 12n, 12n],
    ]);
    eras.observe(10n, "v9");
    expect(plain(eras)).toEqual([["v9", 10n, 10n]]);
  });

  it("starts an era only at a fork that empties the Dust state: from v8 to v9, not at a later major's first block", async () => {
    expect(DUST_WIPING_FORKS).toEqual([{ from: 8, to: 9 }]);
    const eras = new LedgerEras();
    for (let height = 0n; height <= 9n; height++) eras.observe(height, "v8");
    for (let height = 10n; height <= 19n; height++) eras.observe(height, "v9");
    // A later major the table does not name carries the Dust state over: a run, not an era.
    for (let height = 20n; height <= 29n; height++) eras.observe(height, "v10");
    expect(plain(eras)).toEqual([
      ["v8", 0n, 9n],
      ["v9", 10n, 19n],
      ["v10", 20n, 29n],
    ]);
    expect([eras.eraStart(5n), eras.eraStart(15n), eras.eraStart(25n), eras.currentEraStart()]).toEqual([0n, 10n, 10n, 10n]);
    expect([eras.inCurrentEra(10n), eras.inCurrentEra(29n), eras.inCurrentEra(9n)]).toEqual([true, true, false]);
    // Read from the stored blocks, the same.
    const read = await LedgerEras.read(chain([["v8", 0n, 9n], ["v9-rc5", 10n, 19n], ["v10", 20n, 29n]]));
    expect([read.eraStart(25n), read.currentEraStart()]).toEqual([10n, 10n]);
    // A chain that starts in v9 and moves to v10: one era, from its first block.
    const later = await LedgerEras.read(chain([["v9", 100n, 109n], ["v10", 110n, 119n]]));
    expect(later.currentEraStart()).toBe(100n);
  });

  it("refuses a gap, a height below the first, a version that moves back and one it does not know", () => {
    const eras = new LedgerEras();
    eras.observe(5n, "v9");
    expect(() => eras.observe(7n, "v9")).toThrow(/gap/);
    expect(() => eras.observe(4n, "v9")).toThrow(/below the first/);
    expect(() => eras.observe(6n, "v8")).toThrow(/moved back/);
    expect(() => eras.observe(6n, "v11" as LedgerName)).toThrow(/does not know/);
    expect(plain(eras)).toEqual([["v9", 5n, 5n]]);
  });

  it("after a restart, read again from the stored blocks, holds what it held block by block", async () => {
    const runs: Runs = [
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 180n],
      ["v9", 181n, 235n],
    ];
    const kept = new LedgerEras();
    for (const [ledger, first, last] of runs) for (let height = first; height <= last; height++) kept.observe(height, ledger);
    const read = await LedgerEras.read(chain(runs));
    expect(read.runs).toEqual(kept.runs);
    // The reader goes on from where the database is.
    read.observe(236n, "v9");
    expect(read.lastHeight).toBe(236n);
  });

  it("gives copies of its runs", () => {
    const eras = new LedgerEras();
    eras.observe(0n, "v8");
    const runs = eras.runs;
    expect(Object.isFrozen(runs) && Object.isFrozen(runs[0])).toBe(true);
    eras.observe(1n, "v8");
    expect(runs[0]?.last).toBe(0n);
  });
});

describe("ledger majors", () => {
  it("are 8 for v8 and 9 for every build of v9, in the chain's order", () => {
    expect(LEDGER_ORDER.map(ledgerMajor)).toEqual([8, 9, 9, 9, 10]);
    expect(() => ledgerMajor("nine" as LedgerName)).toThrow(/not a ledger version/);
  });
});
