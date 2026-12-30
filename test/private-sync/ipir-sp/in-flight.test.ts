import { pbkdf2 } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { responseBytes } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  DEFAULT_ANSWERS_IN_FLIGHT,
  type IpirSpAddon,
  IpirSpError,
  load,
} from "../../../src/private-sync/ipir-sp/index.js";
import { ADDON_FILE, addonOrSkip, rowOf, rowsRead, tableCells, wallet } from "./helpers.js";

/**
 * Answers in flight, through the add-on's TypeScript layer: an answer runs on the add-on's pool and holds no thread of
 * Node's own, so the process's file, DNS and crypto work goes on beside any number of answers; answers in flight are
 * bounded per process, and a call above the bound is refused at once with kind `busy`; a call that is not whole
 * requests, or holds more than 32, is refused before anything is copied or queued. Calls at an earlier height that wait
 * for a state being made again hold no thread of the add-on's pool; one refused as busy makes none; and one that must make
 * another while as many calls make states as the process takes is refused at once with kind `past-busy`. The add-on's test-only
 * hold keeps answers in flight while the test acts. Skipped, with the reason, when the add-on is not built.
 */

const { addon, skip } = addonOrSkip();
const RING = 2048;
const ROWS = 2048;

interface Hooks {
  testHold(options: { answers?: string; blockJobs?: string; pastStates?: string }): void;
  testHolds(): { answersInFlight: number; answersWaiting: number; blockJobsWaiting: number; blockJobsDone: number; pastStatesWaiting: number };
}

const hooks = (): Hooks => createRequire(import.meta.url)(ADDON_FILE) as Hooks;

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`waited a minute for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function rejection(promise: Promise<unknown>): Promise<IpirSpError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(IpirSpError);
  return error as IpirSpError;
}

describe.skipIf(addon === undefined)(`answers in flight${skip}`, () => {
  const ipir = addon as IpirSpAddon;
  afterEach(() => {
    hooks().testHold({ answers: "run", blockJobs: "run", pastStates: "run" });
    load({ path: ADDON_FILE, maxAnswersInFlight: DEFAULT_ANSWERS_IN_FLIGHT });
  });

  it("an answer holds no thread of Node's: file and crypto work go on beside answers in flight", async () => {
    const cells = tableCells(ROWS, RING, 401);
    const { table } = await ipir.build({ rows: ROWS, capacity: 1, cells });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const call = w.call(rowsRead(ROWS));
    hooks().testHold({ answers: "hold" });
    // More answers than libuv has threads (4 unless UV_THREADPOOL_SIZE says otherwise).
    const answering = Array.from({ length: 6 }, () => table.respond(call.bytes));
    expect(hooks().testHolds().answersInFlight).toBe(6);
    await until(() => hooks().testHolds().answersWaiting > 0, "an answer to reach the hold");
    // Work of libuv's thread pool, issued while every answer is in flight and some are held on the add-on's pool.
    const file = await readFile(new URL(import.meta.url));
    expect(file.length).toBeGreaterThan(0);
    const key = await new Promise<Buffer>((resolve, reject) =>
      pbkdf2("password", "salt", 1000, 32, "sha256", (error, derived) => (error ? reject(error) : resolve(derived))),
    );
    expect(key.length).toBe(32);
    expect(hooks().testHolds().answersInFlight).toBe(6);
    hooks().testHold({ answers: "run" });
    const answers = await Promise.all(answering);
    // One call to one table gets one sequence of bytes; a request's state decodes once.
    for (const bytes of answers) expect(bytes).toEqual(answers[0]);
    call.decode(answers[0]!).forEach((row, i) => expect(row).toEqual(rowOf(cells, ROWS, rowsRead(ROWS)[i]!)));
    expect(hooks().testHolds().answersInFlight).toBe(0);
    w.free();
    table.release();
  });

  it("above the bound of answers in flight a call is refused at once with kind busy; below it, answered", async () => {
    const cells = tableCells(ROWS, RING, 402);
    const bounded = load({ path: ADDON_FILE, maxAnswersInFlight: 2 });
    const { table } = await bounded.build({ rows: ROWS, capacity: 1, cells });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const call = w.call([3]);
    hooks().testHold({ answers: "hold" });
    const held = [table.respond(call.bytes), table.respond(call.bytes)];
    expect(hooks().testHolds().answersInFlight).toBe(2);
    const busy = await rejection(table.respond(call.bytes));
    expect(busy.kind).toBe("busy");
    expect(busy.message).toContain("2 answers are in flight");
    // A malformed call is refused for what it is, before the bound is looked at.
    const short = await rejection(table.respond(call.bytes.subarray(1)));
    expect([short.kind, short.message]).toEqual(["refused", expect.stringContaining("whole requests")]);
    const each = call.bytes.length;
    const tooMany = await rejection(table.respond(new Uint8Array(33 * each)));
    expect([tooMany.kind, tooMany.message]).toEqual(["refused", expect.stringContaining("at most 32 requests, got 33")]);
    expect(hooks().testHolds().answersInFlight).toBe(2);
    hooks().testHold({ answers: "run" });
    for (const answer of await Promise.all(held)) expect(answer.length).toBe(responseBytes(RING));
    // The room is back once they are answered.
    expect(call.decode(await table.respond(call.bytes))[0]).toEqual(rowOf(cells, ROWS, 3));
    expect(() => load({ path: ADDON_FILE, maxAnswersInFlight: 0 })).toThrow(
      expect.objectContaining({ kind: "invalid", message: expect.stringContaining("maxAnswersInFlight") }),
    );
    w.free();
    table.release();
  });

  it("calls that wait for a state being made again hold no thread of the pool; past the most made at a time a call is refused as past-busy", async () => {
    const cells = tableCells(ROWS, RING, 404);
    // On the CPU, so that the calls at the latest height need the pool too.
    const { table } = await ipir.build({ rows: ROWS, capacity: 1, cells, backend: "cpu" });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const call = w.call([3]);
    const { most } = ipir.pools().past;
    expect(most).toBe(Math.min(4, availableParallelism()));
    // Heights 0 to most: one cell of row 3 changed at each, so each has a state of its own, let go.
    const before = (i: number): number => cells[(1000 + i) * ROWS + 3]!;
    const heights = [];
    for (let i = 0; i <= most; i++) {
      const answers = await table.respond(call.bytes);
      const prepared = await table.prepareBlock(0, { runs: [{ row: 3, col: 1000 + i, cells: Uint16Array.of(before(i) ^ 1) }] });
      const old = table.serve([prepared]).previous[0]!;
      expect(old.letGo()).toBe(true);
      const cols = Array.from({ length: most + 1 - i }, (_, k) => 1000 + i + k);
      const past = { blocks: 1, states: [old], rows: Uint32Array.from(cols, () => 3), cols: Uint32Array.from(cols), before: Uint16Array.from(cols, (c) => before(c - 1000)) };
      heights.push({ answers, old, past });
    }

    // One answer in flight, the most taken: the call is refused, and its state is not made.
    load({ path: ADDON_FILE, maxAnswersInFlight: 1 });
    hooks().testHold({ answers: "hold" });
    const held = table.respond(call.bytes);
    expect((await rejection(table.answerPast(call.bytes, heights[0]!.past))).kind).toBe("busy");
    expect(heights[0]!.old.info()).toMatchObject({ loaded: false, making: false, made: 0 });
    hooks().testHold({ answers: "run" });
    await held;
    load({ path: ADDON_FILE, maxAnswersInFlight: DEFAULT_ANSWERS_IN_FLIGHT });

    // As many states being made as the process takes, and more calls waiting for one than the pool has threads.
    hooks().testHold({ pastStates: "hold" });
    let ended = 0;
    const waiting = heights.slice(0, most).flatMap((height, i) =>
      Array.from({ length: i === 0 ? availableParallelism() + 2 : 1 }, () => ({ height, answered: table.answerPast(call.bytes, height.past).finally(() => ended++) })),
    );
    const settled = Promise.allSettled(waiting.map((one) => one.answered));
    await until(() => hooks().testHolds().pastStatesWaiting === most, "every state to reach the hold");
    expect(ipir.pools().past).toEqual({ most, taken: most });
    expect(heights[0]!.old.info()).toMatchObject({ loaded: false, making: true });
    // Another state: refused at once, nothing made; a call the scheme refuses is refused for what it is.
    const last = heights[most]!;
    const refused = await rejection(table.answerPast(call.bytes, last.past));
    expect([refused.kind, refused.message]).toEqual(["past-busy", expect.stringContaining(`${most}`)]);
    expect(last.old.info()).toMatchObject({ loaded: false, making: false, made: 0, failed: 0 });
    expect((await rejection(table.answerPast(call.bytes.subarray(1), last.past))).kind).toBe("refused");
    // A call at the latest height is answered meanwhile.
    expect(Buffer.from(await table.respond(call.bytes)).equals(Buffer.from(last.answers))).toBe(false);
    expect(ended).toBe(0);
    hooks().testHold({ pastStates: "run" });
    await settled;
    for (const { height, answered } of waiting) expect(Buffer.from((await answered).answers).equals(Buffer.from(height.answers))).toBe(true);
    for (const { old } of heights.slice(0, most)) expect(old.info()).toMatchObject({ loaded: true, making: false, made: 1 });
    // The places are free again: the refused call is answered.
    await until(() => ipir.pools().past.taken === 0, "the places to be free");
    expect(Buffer.from((await table.answerPast(call.bytes, last.past)).answers).equals(Buffer.from(last.answers))).toBe(true);
    for (const { old } of heights) old.release();
    w.free();
    table.release();
  }, 60_000);

  it("a call of 32 requests is answered, one of 33 is refused before it is copied", async () => {
    const cells = tableCells(ROWS, RING, 403);
    const { table } = await ipir.build({ rows: ROWS, capacity: 1, cells });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const rows = Array.from({ length: 33 }, (_, i) => (i * 61 + 7) % ROWS);
    const call = w.call(rows);
    const each = call.bytes.length / 33;
    const refused = await rejection(table.respond(call.bytes));
    expect([refused.kind, refused.message]).toEqual(["refused", "a call holds at most 32 requests, got 33"]);
    const answers = await table.respond(call.bytes.subarray(0, 32 * each));
    expect(answers.length).toBe(32 * responseBytes(RING));
    w.free();
    table.release();
  });
});
