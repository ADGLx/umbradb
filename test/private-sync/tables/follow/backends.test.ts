import { describe, expect, it } from "vitest";

import type { IpirSpAnswers, IpirSpTable } from "../../../../src/private-sync/ipir-sp/index.js";
import type { TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft, IPIR_SP_1 } from "../../../../src/private-sync/tables/index.js";
import { addonOrSkip, backendsOf, rowsRead, wallet } from "../../ipir-sp/helpers.js";
import { type NameSpec, TestChain } from "./chain.js";
import { startFollower, wholeTables } from "./harness.js";

/**
 * The follower on each answer backend of the add-on that passed the probe of the tests' process: every one by default,
 * or those `UMBRADB_IPIR_SP_BACKENDS` names; with `UMBRADB_IPIR_SP_GPU_REQUIRED=1` the GPU must be among them
 * (`../../ipir-sp/helpers.ts`). A table of first coins is followed over three chain blocks: records appended and
 * rewritten in place, then the table replaced by a layout built in the background, then records appended to that. It
 * stays on its backend, which makes every answer: to a wallet's call at each height, and to calls made just before the
 * next height is served, each equal to the answer of a table built whole on the CPU at the height the call was made at.
 */

const { addon, skip } = addonOrSkip();
const p = IPIR_SP_1;
const backends = await backendsOf(addon);
const picked = addon === undefined ? null : (await addon.backends()).picked;

/**
 * 412 records short of a block at 2,048 rows and 140 short of the end of a step of 600, whose next one takes a block
 * more: the larger layout starts building after the first chain block, and the second reaches the step.
 */
const FIRST_COINS: NameSpec = {
  name: "first-coins",
  layout: "records",
  recordBytes: 64,
  initial: 131_072 - 412,
  appended: [80, 120],
  rewrites: { count: [1, 3], offset: 60, length: 4 },
};
const SIZING = { "first-coins": { chunk: 600, margin: 590 } };

/** Calls made at a height before the next is served. */
const QUEUED = 4;

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

describe.skipIf(addon === undefined)(`the follower on each answer backend${skip}`, () => {
  for (const backend of backends) {
    it(`follows a table over three chain blocks on the ${backend} backend, every answer equal to the CPU's`, async () => {
      const made: { readonly call: Uint8Array; readonly answered: IpirSpAnswers }[] = [];
      // The process's backend is taken as a sync module takes it, by naming none; another is named at each build.
      const engine: TableEngine = {
        build: async (input) => {
          const built = await addon!.build(backend === picked ? input : { ...input, backend });
          const table = built.table;
          const answer = table.answer.bind(table);
          table.answer = async (call) => {
            const answered = await answer(call);
            made.push({ call, answered });
            return answered;
          };
          return built;
        },
      };
      const cpu: TableEngine = { build: (input) => addon!.build({ ...input, backend: "cpu" }) };
      const chain = new TestChain(`backends/${backend}`, [FIRST_COINS], 1000).grow(3);
      const tables = addon!.tableCount();
      const follower = await startFollower(chain, engine, p, { sizing: SIZING });
      const name = follower.name("first-coins");

      /** A wallet's call of a few rows at the height served, and the answers of the table built whole on the CPU. */
      async function onCpu(): Promise<{ call: Uint8Array; expected: Uint8Array }> {
        const view = follower.view("first-coins");
        expect(view.tables).toBe(1);
        const followed = name.table(0)!.table as IpirSpTable;
        expect(followed.info()).toMatchObject({ backend, backendReason: null });
        const [whole] = (await wholeTables(cpu, p, chain, "first-coins", view, follower.height)) as IpirSpTable[];
        const w = await wallet({ rows: view.rows, cols: view.cols, masks: whole!.publishedMasks().bytes });
        const call = w.call(rowsRead(view.rows)).bytes;
        const expected = await whole!.respond(call);
        w.free();
        whole!.release();
        return { call, expected };
      }

      const first = follower.view("first-coins");
      let { call, expected } = await onCpu();
      expect(same(await follower.answer({ name: "first-coins", table: 0, height: 1000 }, call), expected)).toBe(true);
      let switchedAt = 0;
      for (let h = 1001; h <= chain.height; h++) {
        if (h === 1002) {
          expect(name.building).not.toBe("no");
          await follower.settled();
        }
        const prepared = await follower.prepare(h, chain.changesAt(h));
        const generation = (name.table(0)!.table as IpirSpTable).info().generation;
        const from = made.length;
        const queued = Array.from({ length: QUEUED }, () =>
          follower.answer({ name: "first-coins", table: 0, height: h - 1 }, call).then(
            (answers) => answers,
            (error: unknown) => {
              if (error instanceof HeightLeft) return "gone" as const;
              throw error;
            },
          ),
        );
        if (follower.publish(prepared).names[0]!.switched) switchedAt = h;
        for (const result of await Promise.all(queued)) {
          if (result !== "gone") expect(same(result, expected), `a call made at ${h - 1}`).toBe(true);
        }
        // Each call made before the height was served is answered with the blocks it was asked against.
        expect(made.length - from).toBe(QUEUED);
        for (const m of made.slice(from)) {
          expect(m.answered.generation).toBe(generation);
          expect(same(m.answered.answers, expected), `the engine's answer to a call made at ${h - 1}`).toBe(true);
        }
        ({ call, expected } = await onCpu());
        expect(same(await follower.answer({ name: "first-coins", table: 0, height: h }, call), expected), `a call at ${h}`).toBe(true);
      }

      expect(switchedAt).toBe(1002);
      const after = follower.view("first-coins");
      expect(after.rows * after.capacity).toBeGreaterThan(first.rows * first.capacity);
      expect(made).toHaveLength(1 + 3 * (QUEUED + 1));
      for (const { answered } of made) expect(answered).toMatchObject({ backend, warnings: [], placement: null });
      follower.close();
      expect(addon!.tableCount()).toBe(tables);
    }, 300_000);
  }
});
