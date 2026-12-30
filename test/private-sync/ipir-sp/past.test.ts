import { describe, expect, it } from "vitest";

import { IpirSpError, type IpirSpPastBlock, type IpirSpTable } from "../../../src/private-sync/ipir-sp/index.js";
import { addonOrSkip, backendsOf, LEAST_COPY_BYTES, MOST_COPY_BYTES, rowOf, tableCells, wallet } from "./helpers.js";

/**
 * The add-on's answers at earlier heights, through its TypeScript layer: a preparation gives the cells its runs
 * replaced, a serve hands back the blocks it replaced, and a call answered with them and the cells written since is
 * byte-equal to a table built whole as it was, and decodes to its rows; a replaced block's state let go
 * is made again by the next answer, once for the answers that need it at once, answers the same and stays in memory; what
 * does not belong is refused. A table on
 * each answer backend that passed the probe of the tests' process (`./helpers.ts`'s `backendsOf`: the GPU among them
 * where it did, required with `UMBRADB_IPIR_SP_GPU_REQUIRED=1`) answers its earlier heights on the CPU and stays on its
 * backend. Skipped without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backends = await backendsOf(addon);
const picked = addon === undefined ? null : (await addon.backends()).picked;
const ROWS = 2048;
const RING = 2048;

/** The cells of block 0 with columns from 1,000 on zero: room for records. */
function startCells(): Uint16Array {
  const cells = tableCells(ROWS, RING, 7);
  cells.fill(0, 1000 * ROWS);
  return cells;
}

/** A run's cells, none zero. */
const runCells = (length: number, salt: number): Uint16Array => Uint16Array.from({ length }, (_, i) => ((i * 7919 + salt * 104_729) % 65_535) + 1);

describe.skipIf(addon === undefined)(`the add-on's answers at earlier heights${skip}`, () => {
  it("gives a preparation's replaced cells and a serve's replaced blocks, and answers an earlier height as a whole build", async () => {
    const start = startCells();
    const { table } = await addon!.build({ rows: ROWS, capacity: 2, cells: start, pool: "main" });
    const past = addon!.pastCount();
    // Height 1: a record appended at row 3 from column 1,000, and cells of the start changed in place at row 9.
    const appended = runCells(49, 1);
    const changed = runCells(4, 2);
    const prepared = await table.prepareBlock(0, {
      runs: [
        { row: 3, col: 1000, cells: appended },
        { row: 9, col: 10, cells: changed },
        { row: 9, col: 12, cells: changed.subarray(0, 2) },
      ],
    });
    // Each run's replaced cells, as served, read before any run was written (the third overlaps the second).
    expect(prepared.replaced.map((r) => [...r])).toEqual([
      new Array<number>(49).fill(0),
      [10, 11, 12, 13].map((c) => start[c * ROWS + 9]!),
      [12, 13].map((c) => start[c * ROWS + 9]!),
    ]);
    const before = table.masks(0).bytes;
    const served = table.serve([prepared]);
    expect(served.previous.map((p) => p.block)).toEqual([0]);
    const old = served.previous[0]!;
    expect(Buffer.from(old.masks).equals(Buffer.from(before))).toBe(true);
    const { bytes } = old.info();
    expect(bytes).toBeGreaterThanOrEqual(LEAST_COPY_BYTES);
    expect(bytes).toBeLessThanOrEqual(MOST_COPY_BYTES);
    expect(old.info()).toEqual({ block: 0, rows: ROWS, loaded: true, making: false, bytes, made: 0, madeMs: 0, failed: 0 });
    expect(addon!.pastCount()).toBe(past + 1);

    // The cells written, each once, with their values before (the overlapping run names cells of the second).
    const rows: number[] = [];
    const cols: number[] = [];
    const was: number[] = [];
    for (const [row, col, cells] of [
      [3, 1000, appended],
      [9, 10, changed],
    ] as const) {
      cells.forEach((_value, i) => {
        rows.push(row);
        cols.push(col + i);
        was.push(start[(col + i) * ROWS + row]!);
      });
    }
    const changes = { rows: Uint32Array.from(rows), cols: Uint32Array.from(cols), before: Uint16Array.from(was) };

    const whole = await addon!.build({ rows: ROWS, capacity: 1, cells: start, pool: "main" });
    const user = await wallet({ rows: ROWS, cols: RING, masks: whole.table.publishedMasks().bytes });
    const call = user.call([3, 9, 2047]);
    const expected = await whole.table.respond(call.bytes);
    const answered = await table.answerPast(call.bytes, { blocks: 1, states: [old], ...changes });
    expect(Buffer.from(answered.answers).equals(Buffer.from(expected))).toBe(true);
    expect(answered.generation).toBe(table.info().generation);
    expect(answered.backend).toBe("cpu");
    expect(call.decode(answered.answers).map((r) => [...r])).toEqual([3, 9, 2047].map((row) => [...rowOf(start, ROWS, row)]));

    // Let go, then made again by the next answer: the same bytes, and the state stays.
    expect(old.letGo()).toBe(true);
    expect(old.letGo()).toBe(false);
    expect(old.info()).toMatchObject({ loaded: false, bytes: 0, made: 0 });
    const again = await table.answerPast(call.bytes, { blocks: 1, states: [old], ...changes });
    expect(Buffer.from(again.answers).equals(Buffer.from(expected))).toBe(true);
    const first = old.info();
    // As large as the first: the same cells give the same words, kept alike on one processor.
    expect(first).toMatchObject({ loaded: true, making: false, bytes, made: 1, failed: 0 });
    expect(first.madeMs).toBeGreaterThan(0);
    // Let go, then many calls at once: made once for all of them.
    expect(old.letGo()).toBe(true);
    const together = await Promise.all(Array.from({ length: 48 }, () => table.answerPast(call.bytes, { blocks: 1, states: [old], ...changes })));
    for (const one of together) expect(Buffer.from(one.answers).equals(Buffer.from(expected))).toBe(true);
    expect(old.info()).toMatchObject({ loaded: true, made: 2, failed: 0 });
    // Let go while an answer uses it: answered.
    const running = table.answerPast(call.bytes, { blocks: 1, states: [old], ...changes });
    expect(old.letGo()).toBe(true);
    expect(Buffer.from((await running).answers).equals(Buffer.from(expected))).toBe(true);
    expect(old.info()).toMatchObject({ loaded: false, made: 2 });

    // Negative controls: the changed block without its state is refused; a cell left out gives other bytes.
    await expect(table.answerPast(call.bytes, { blocks: 1, states: [], ...changes })).rejects.toMatchObject({ kind: "invalid" });
    const short = { rows: changes.rows.subarray(1), cols: changes.cols.subarray(1), before: changes.before.subarray(1) };
    // Making the state again from such cells gives other masks: every call that waits for it fails, and nothing stays.
    const wrong = await Promise.allSettled(Array.from({ length: 3 }, () => table.answerPast(call.bytes, { blocks: 1, states: [old], ...short })));
    for (const one of wrong) expect(one).toMatchObject({ status: "rejected", reason: { kind: "failed", message: expect.stringContaining("masks") } });
    expect(old.info()).toMatchObject({ loaded: false, bytes: 0, made: 2, failed: 1 });
    await table.answerPast(call.bytes, { blocks: 1, states: [old], ...changes });
    expect(old.info()).toMatchObject({ loaded: true, made: 3 });
    const missing = await table.answerPast(call.bytes, { blocks: 1, states: [old], ...short });
    expect(Buffer.from(missing.answers).equals(Buffer.from(expected))).toBe(false);

    old.release();
    expect(old.released).toBe(true);
    expect(addon!.pastCount()).toBe(past);
    expect(() => old.letGo()).toThrow(IpirSpError);
    user.free();
    whole.table.release();
    table.release();
  }, 120_000);

  it("refuses a past block of another table, a block count out of range, and a call the scheme refuses", async () => {
    const one = await addon!.build({ rows: ROWS, capacity: 2, cells: startCells(), pool: "main" });
    const two = await addon!.build({ rows: ROWS, capacity: 2, cells: startCells(), pool: "main" });
    const replaced = async (t: IpirSpTable): Promise<IpirSpPastBlock> =>
      t.serve([await t.prepareBlock(0, { runs: [{ row: 1, col: 1000, cells: runCells(2, 3) }] })]).previous[0]!;
    const fromTwo = await replaced(two.table);
    const user = await wallet({ rows: ROWS, cols: RING, masks: one.table.publishedMasks().bytes });
    const call = user.call([1]);
    const none = { rows: new Uint32Array(), cols: new Uint32Array(), before: new Uint16Array() };
    await expect(one.table.answerPast(call.bytes, { blocks: 1, states: [fromTwo], ...none })).rejects.toMatchObject({ kind: "invalid" });
    await expect(one.table.answerPast(call.bytes, { blocks: 2, states: [], ...none })).rejects.toMatchObject({ kind: "invalid" });
    const bad = call.bytes.slice();
    bad[6] = bad[6]! ^ 1;
    await expect(one.table.answerPast(bad, { blocks: 1, states: [], ...none })).rejects.toMatchObject({ kind: "refused" });
    // Nothing changed in `one`: its earlier height is its current one.
    const current = await one.table.respond(call.bytes);
    expect(Buffer.from((await one.table.answerPast(call.bytes, { blocks: 1, states: [], ...none })).answers).equals(Buffer.from(current))).toBe(true);
    fromTwo.release();
    user.free();
    one.table.release();
    two.table.release();
  }, 120_000);
});

describe.skipIf(addon === undefined)(`the add-on's answers at earlier heights on each answer backend${skip}`, () => {
  for (const backend of backends) {
    it(`answers the earlier heights of a table on the ${backend} backend on the CPU, as whole builds, and keeps it there`, async () => {
      // The process's backend is taken by naming none, as a sync module takes it; another is named.
      const start = startCells();
      const named = backend === picked ? {} : { backend };
      const { table } = await addon!.build({ rows: ROWS, capacity: 1, cells: start, pool: "main", ...named });
      expect(table.info()).toMatchObject({ backend, backendReason: null });
      // Height 1: a record appended at row 3. Height 2: cells of the start changed in place at row 9, a record appended
      // at row 5, and the record of height 1 changed.
      const heights = [
        [{ row: 3, col: 1000, cells: runCells(49, 1) }],
        [
          { row: 9, col: 10, cells: runCells(4, 2) },
          { row: 5, col: 1100, cells: runCells(49, 3) },
          { row: 3, col: 1010, cells: runCells(4, 4) },
        ],
      ];
      const cells = [start];
      const replaced: IpirSpPastBlock[] = [];
      for (const runs of heights) {
        const next = cells.at(-1)!.slice();
        for (const run of runs) run.cells.forEach((value, i) => (next[(run.col + i) * ROWS + run.row] = value));
        cells.push(next);
        replaced.push(table.serve([await table.prepareBlock(0, { runs })]).previous[0]!);
      }
      // The block as served at height 0 is made again.
      expect(replaced[0]!.letGo()).toBe(true);

      const rowsAsked = [3, 5, 9, 2047];
      for (const g of [0, 1]) {
        // Every cell written since height g, once, with its value at g; block 0's state of then.
        const written = new Map<number, [number, number]>();
        for (const runs of heights.slice(g)) {
          for (const run of runs) run.cells.forEach((_v, i) => written.set((run.col + i) * ROWS + run.row, [run.row, run.col + i]));
        }
        const at = [...written.keys()];
        const changes = {
          rows: Uint32Array.from(at, (k) => written.get(k)![0]),
          cols: Uint32Array.from(at, (k) => written.get(k)![1]),
          before: Uint16Array.from(at, (k) => cells[g]![k]!),
        };
        const whole = await addon!.build({ rows: ROWS, capacity: 1, cells: cells[g]!, pool: "main", backend: "cpu" });
        const user = await wallet({ rows: ROWS, cols: RING, masks: whole.table.publishedMasks().bytes });
        const call = user.call(rowsAsked);
        const expected = await whole.table.respond(call.bytes);
        const answered = await table.answerPast(call.bytes, { blocks: 1, states: [replaced[g]!], ...changes });
        expect(Buffer.from(answered.answers).equals(Buffer.from(expected)), `${backend}, height ${g}`).toBe(true);
        expect(answered).toMatchObject({ backend: "cpu", deviceMs: null, placement: null, warnings: [] });
        expect(call.decode(answered.answers).map((r) => [...r])).toEqual(rowsAsked.map((row) => [...rowOf(cells[g]!, ROWS, row)]));
        user.free();
        whole.table.release();
      }

      // The table is still on its backend, which answers the latest height as a whole build on the CPU.
      expect(table.info()).toMatchObject({ backend, backendReason: null });
      const latest = await addon!.build({ rows: ROWS, capacity: 1, cells: cells[2]!, pool: "main", backend: "cpu" });
      const user = await wallet({ rows: ROWS, cols: RING, masks: latest.table.publishedMasks().bytes });
      const call = user.call(rowsAsked);
      const now = await table.answer(call.bytes);
      expect(now).toMatchObject({ backend, placement: null, warnings: [] });
      expect(Buffer.from(now.answers).equals(Buffer.from(await latest.table.respond(call.bytes)))).toBe(true);
      for (const past of replaced) past.release();
      user.free();
      latest.table.release();
      table.release();
    }, 120_000);
  }
});
