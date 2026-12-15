import { expect } from "vitest";
import { startTrace, stopTrace, type TraceSink } from "../../src/trace/trace.js";
import type { TapeRecord } from "../../tools/tape/index.js";
import { FULL_CORE, runRange } from "../backbone/contract-data-checks.js";
import { cappedAt } from "../backbone/ledger-restart.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../tape/real/real-tapes.js";

/**
 * The cost of `core-contract-logs-full`'s ledger task when `core-ledger-state` runs (spec 00090, SC-006). The module
 * then stores the ledger's own logs, but its task, which reads the logs from the transcripts, still runs on every
 * block: its declaration's tasks are fixed. The worker's trace times each task (`task.<module>.<task>`), so a traced
 * sync of a recorded tape with the ledger state shows that the task runs and what share of the worker thread's busy
 * time it takes.
 *
 * - On the devnet tape (0 to 235: contracts deployed, called and maintained across ledger v8 and v9) and on Preview
 *   from genesis (0 to 2,000), on PostgreSQL 18: the task ran (its key is in the worker's lines, with time), and it
 *   took at most 3% of the worker's busy time (its lines' `spanMs` less `idleMs`), the thread that applies the ledger.
 * - Each run prints its figures: blocks, the task's time, the worker's busy time, the sync's wall time and the shares.
 *
 * The recorded tapes hold no contract log, so the task reads transcripts with no `log` op; a program with many logs is
 * timed by FR-008's test (`test/backbone/contract-modules.test.ts`), which bounds its reading as linear.
 */

const TASK_KEY = "task.core-contract-logs-full.contract-log-sites";
const MAX_SHARE = 0.03;
const REPLAY_MS = 3_600_000;

const postgres = PROCESS_BACKENDS.find((candidate) => candidate.kind !== "pglite") as ProcessBackend;

type Line = Readonly<Record<string, unknown>>;

/** A sink that keeps the trace's lines in memory. */
function memorySink(): { readonly sink: TraceSink; readonly blocks: Line[]; readonly worker: Line[] } {
  const blocks: Line[] = [];
  const worker: Line[] = [];
  const parse = (text: string, into: Line[]) => {
    for (const line of text.split("\n")) if (line !== "") into.push(JSON.parse(line) as Line);
  };
  return {
    blocks,
    worker,
    sink: { blocks: (text) => parse(text, blocks), statements: () => undefined, worker: (text) => parse(text, worker) },
  };
}

const num = (value: unknown): number => (typeof value === "number" ? value : 0);

/** Syncs `records` from 0 to `head` with the ledger core, traced, and checks the task's share. */
async function measure(name: string, records: readonly TapeRecord[], head: bigint, settings: Readonly<Record<string, unknown>>): Promise<void> {
  await postgres.start();
  const traced = memorySink();
  try {
    const db = await postgres.database();
    startTrace(traced.sink);
    let ran;
    try {
      ran = await runRange(db, [...records], head, { core: FULL_CORE, settings, stop: head }, REPLAY_MS);
    } finally {
      stopTrace();
    }
    expect(ran.status).toMatchObject({ cursor: head, reason: null });
  } finally {
    await postgres.stop();
  }
  const task = traced.worker.reduce((sum, line) => sum + num(line[TASK_KEY]), 0);
  const taskLines = traced.worker.filter((line) => TASK_KEY in line).length;
  const busy = traced.worker.reduce((sum, line) => sum + num(line.spanMs) - num(line.idleMs), 0);
  const times = traced.blocks.map((line) => num(line.t));
  const wall = Math.max(...times) - Math.min(...times);
  const figures = {
    tape: name,
    blocks: traced.blocks.length,
    workerLines: traced.worker.length,
    linesWithTask: taskLines,
    taskMs: Math.round(task * 10) / 10,
    workerBusyMs: Math.round(busy),
    wallMs: Math.round(wall),
    shareOfWorkerBusy: `${((100 * task) / busy).toFixed(2)}%`,
    shareOfWall: `${((100 * task) / wall).toFixed(2)}%`,
  };
  console.log(`[SC-006] ${JSON.stringify(figures)}`);
  // The task ran, with the ledger state on.
  expect(taskLines).toBeGreaterThan(0);
  expect(task).toBeGreaterThan(0);
  // And it is a small part of the thread that applies the ledger.
  expect(task / busy).toBeLessThanOrEqual(MAX_SHARE);
}

tapeTest(
  "devnet-v8-v9-0-235",
  "with core-ledger-state, the logs task runs on the devnet and takes at most 3% of the worker's busy time",
  async (found: FoundTape) => {
    const settings = {
      network: "custom",
      genesisHash: (found.tape.notes as { genesis: { hash: string } }).genesis.hash,
      ledgerTable: { rows: [{ specVersionMin: 1_000_000, specVersionMax: 1_999_999, ledger: "v8" }, { specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9-rc5" }] },
    };
    await measure("devnet-v8-v9-0-235", cappedAt(found.read().records, 235n), 235n, settings);
  },
  { timeoutMs: REPLAY_MS },
);

tapeTest(
  "preview-0-2000-v8-v9",
  "with core-ledger-state, the logs task runs on Preview from genesis and takes at most 3% of the worker's busy time",
  async (found: FoundTape) => {
    await measure("preview-0-2000-v8-v9", found.read().records, BigInt(found.tape.to), { network: "preview" });
  },
  { timeoutMs: REPLAY_MS },
);
