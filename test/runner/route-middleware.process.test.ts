import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineArea } from "../../src/modules/area.js";
import { waitForHeight } from "../../src/modules/middleware.js";
import { defineRoute } from "../../src/modules/route.js";
import { MAX_HELD } from "../../src/runner/height-holds.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import type { ProcessHandle } from "../../src/runner/process.js";
import { processBackend } from "./process-backends.js";
import { core, entryOf, loggingModule, settle, startProcess, testBuild } from "./process-build.js";

/**
 * Requests held for the next height by the real process on PostgreSQL, through its listener: answered when the block
 * commits, whatever `apiReadTimeoutMs` is, since no read is open while they wait; none held with `apiNextHeightWaitMs`
 * at 0; and a stop with 256 held, which does not wait for them and logs no error. It prints how much longer that stop
 * took: at most 200 ms is wanted, which a loaded machine may pass.
 */

const AREA = defineArea({ name: "waits" });
const HEAD = 3n;

/** A process whose module waits for the height its route names. */
interface Running {
  readonly handle: ProcessHandle;
  readonly source: InMemoryBlockSource;
  readonly origin: string;
  readonly lines: string[];
  /** How many requests reached the wait. */
  arrived(): number;
}

describe("requests held for the next height, by the process on PostgreSQL", () => {
  const backend = processBackend("postgres");
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  async function run(extra: Readonly<Record<string, unknown>> = {}): Promise<Running> {
    const db = await backend.database();
    let arrived = 0;
    const module = loggingModule("waits", [], ["on-db-write"], {
      points: {
        async "on-db-write"(_p, b, w) {
          await w.execute("INSERT INTO waits.rows (height) VALUES ($1)", [b.height]);
        },
        async "on-start-api"(_p, api) {
          api.route(
            defineRoute({
              area: AREA,
              name: "row",
              input: z.object({ height: z.int().min(0) }),
              output: z.strictObject({ read: z.string(), stored: z.boolean() }),
              http: { method: "GET", path: "/:height" },
              middleware: [() => void arrived++, waitForHeight(({ input }) => input.height)],
              async handle({ height }, context) {
                const rows = await context.read.query("SELECT 1 FROM waits.rows WHERE height = $1", [height]);
                return { read: String(context.height), stored: rows.length === 1 };
              },
            }),
          );
        },
      },
    });
    const lines: string[] = [];
    const source = new InMemoryBlockSource({ head: HEAD });
    const handle = startProcess({
      declarations: testBuild([module]).declarations,
      config: { data: { entries: [core(db.setting, 1, { extra: { listen: { api: "127.0.0.1:0" }, ...extra } }), entryOf(module, 1)] } },
      source,
      log: (line) => lines.push(line),
    });
    await settle(handle, source, HEAD);
    const { api } = await handle.started;
    return { handle, source, origin: `http://${api!.host}:${api!.port}`, lines, arrived: () => arrived };
  }

  const reached = async (running: Running, count: number) => {
    for (const until = Date.now() + 20_000; running.arrived() < count; await sleep(5)) {
      if (Date.now() > until) throw new Error(`${running.arrived()} requests arrived, not ${count}`);
    }
    await sleep(50);
  };

  it("answers a request held longer than apiReadTimeoutMs once its height is committed, with that height's row", async () => {
    const running = await run({ apiReadTimeoutMs: 200 });
    try {
      const began = performance.now();
      const held = fetch(`${running.origin}/waits/4`);
      await reached(running, 1);
      await sleep(500);
      const finalized = performance.now();
      running.source.finalize(4n);
      const answer = await held;
      expect([answer.status, answer.headers.get("x-umbra-height"), await answer.json()]).toEqual([200, "4", { read: "4", stored: true }]);
      expect(finalized - began).toBeGreaterThanOrEqual(500);
    } finally {
      await running.handle.stop();
    }
  }, 120_000);

  it("holds none with apiNextHeightWaitMs at 0", async () => {
    const running = await run({ apiNextHeightWaitMs: 0 });
    try {
      // No block follows, so a request held would be answered at the default limit, 10 s.
      const began = performance.now();
      const answer = await fetch(`${running.origin}/waits/4`);
      expect([answer.status, await answer.json()]).toEqual([200, { read: "3", stored: false }]);
      expect(performance.now() - began).toBeLessThan(5_000);
    } finally {
      await running.handle.stop();
    }
  }, 120_000);

  it(`stops with ${MAX_HELD} requests held without waiting for them, and logs no error`, async () => {
    const stopped = async (held: number) => {
      const running = await run();
      const answers = Array.from({ length: held }, () => fetch(`${running.origin}/waits/4`).then(async (answer) => ({ status: answer.status, body: await answer.json() })));
      const settled = Promise.allSettled(answers);
      await reached(running, held);
      const began = performance.now();
      await running.handle.stop();
      const ms = performance.now() - began;
      return { ms, lines: running.lines, answers: await settled };
    };
    // One after another, each on a database of its own. The first pays what a process pays once, and the faster of two
    // counts, as a busy machine may delay either.
    await stopped(0);
    const none = [await stopped(0), await stopped(0)];
    const full = [await stopped(MAX_HELD), await stopped(MAX_HELD)];
    const fastest = (stops: typeof none) => Math.min(...stops.map((stop) => stop.ms));
    const came = full.map(({ answers }) => answers.flatMap((one) => (one.status === "fulfilled" ? [one.value] : [])));
    console.log(`a stop: ${fastest(none).toFixed(0)} ms with none held, ${fastest(full).toFixed(0)} ms with ${MAX_HELD}, of which ${came.map((all) => all.length).join(" and ")} answered`);
    // Far below the limit a held request would wait for.
    expect(fastest(full) - fastest(none)).toBeLessThan(2_000);
    const written = (lines: readonly string[]) => lines.map((line) => line.replace(/[\d.]+/g, "#"));
    for (const { lines } of full) {
      expect(lines.filter((line) => /module API|failed|error/i.test(line))).toEqual([]);
      expect(written(lines)).toEqual(written(none[0]!.lines));
    }
    // Some are answered before the listener closes; each such answer is the route's own, at the height committed.
    expect(came.flat().length).toBeGreaterThan(0);
    for (const answer of came.flat()) expect(answer).toEqual({ status: 200, body: { read: "3", stored: false } });
  }, 180_000);
});
