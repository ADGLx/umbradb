import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "vitest";
import type { CoreLedgerStateOptions } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { coreLedgerState } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { startLedgerWorker } from "../../src/ledger/worker/host.js";
import { resetHeightOf } from "../../src/ledger/worker/reset-heights.js";
import { type FoundTape, tapeTest } from "../tape/real/real-tapes.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { committed, ingest } from "./ingest-harness.js";
import { cappedAt, devnetSettings, LEDGER_CORE, restartAt } from "./ledger-restart.js";
import { byteHashedTables, CONTENT_DEFINED_TABLES, type ReadableDatabase } from "./refcount-contents.js";

// The ledger worker's memory and the stored tables do not depend on restarts: the undeployed devnet's tape, across its
// v8 to v9 upgrade, synced once without a stop and once stopped and started again at many heights. The oracle for the
// memory is what the packages ask for: a package asks for a stored node exactly when it does not hold it
// (`../ledger/fixtures/asked-nodes.ts`). Every table is compared by its bytes, the node tables included.

const LAST = 235n;
/** Stops at each distance from a reset height, around the conversion (F is 103), and twice at one height. */
const STOPS = [3n, 14n, 20n, 25n, 25n, 36n, 47n, 58n, 69n, 71n, 82n, 101n, 102n, 103n, 104n, 109n, 113n, 120n, 150n, 151n, 166n, 199n, 232n];
const backend = PROCESS_BACKENDS.find((candidate) => candidate.kind === "pglite") as ProcessBackend;
const PATIENCE_MS = 600_000;

interface Synced {
  /** Every table of the module schemas, by its rows' bytes. */
  readonly tables: ReadonlyMap<string, string>;
  /** What each process's packages did with the stored nodes, a list of events for each process. */
  readonly processes: readonly (readonly string[])[];
}

/** Syncs the tape to {@link LAST} in one process, or in one more after each of `stops`. */
async function synced(found: FoundTape, stops: readonly bigint[], options: CoreLedgerStateOptions = {}): Promise<Synced> {
  const { records } = found.read();
  const directory = mkdtempSync(join(tmpdir(), "umbradb-resume-"));
  const core = [...LEDGER_CORE.slice(0, -1), coreLedgerState({ checkKept: true, ...options })];
  try {
    const db = await backend.database();
    const processes: string[][] = [];
    let cursor: bigint | null = null;
    for (const [index, end] of [...stops, LAST].entries()) {
      const file = join(directory, `${index}.txt`);
      const capped = cappedAt(records, end);
      const process = await ingest(db, cursor === null ? capped : restartAt(capped, cursor), {
        start: 0n,
        core,
        settings: devnetSettings(found),
        ledgerWorker: () => startLedgerWorker({ loader: new URL("../ledger/fixtures/asked-nodes.ts", import.meta.url), loaderData: { file } }),
      });
      try {
        await committed(process, end, PATIENCE_MS);
      } finally {
        await process.close();
      }
      if (cursor !== end) processes.push(readFileSync(file, "utf8").trimEnd().split("\n"));
      cursor = end;
    }
    const readable = { read: (body: (read: never) => Promise<unknown>) => body({ query: (sql: string) => db.query(sql) } as never) } as ReadableDatabase;
    const tables = new Map(await byteHashedTables(readable, []));
    for (const table of CONTENT_DEFINED_TABLES) {
      const [row] = await db.query(`SELECT md5(coalesce(string_agg(r::text, ',' ORDER BY r::text), '')) AS d FROM core_ledger_state.${table} r`);
      tables.set(`core_ledger_state.${table}`, row?.d as string);
    }
    return { tables, processes };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Syncs side by side, each on a database of its own. */
async function eachSynced(...syncs: readonly (() => Promise<Synced>)[]): Promise<Synced[]> {
  await backend.start();
  try {
    return await Promise.all(syncs.map((sync) => sync()));
  } finally {
    await backend.stop();
  }
}

/** `events` from each block's apply on, by height: the nodes asked for from it to the next one, and the loads between. */
function byHeight(events: readonly string[]): Map<bigint, readonly string[]> {
  const heights = new Map<bigint, string[]>();
  let current: string[] | undefined;
  for (const event of events) {
    const apply = /^apply (\d+)$/.exec(event)?.[1];
    if (apply === undefined) current?.push(event);
    else heights.set(BigInt(apply), (current = []));
  }
  return heights;
}

describe("a restarted ledger worker", () => {
  tapeTest(
    "devnet-v8-v9-0-235",
    "holds the nodes a worker that never stopped holds, and the database the same rows, wherever the process stopped",
    async (found) => {
      const [never, often] = (await eachSynced(() => synced(found, []), () => synced(found, STOPS))) as [Synced, Synced];
      expect(Object.fromEntries(often.tables)).toEqual(Object.fromEntries(never.tables));
      expect(never.tables.size).toBeGreaterThan(10);

      const whole = byHeight(never.processes[0] as readonly string[]);
      expect(whole.size).toBe(Number(LAST) + 1);
      let applied = 0;
      let asked = 0;
      let from: bigint | null = null;
      for (const events of often.processes) {
        const heights = byHeight(events);
        const [first] = heights.keys();
        // The first block it applies is the one after the last reset height at or below its cursor.
        if (from !== null) expect(first).toBe(resetHeightOf(from) + 1n);
        const [last] = [...heights.keys()].slice(-1);
        for (const [height, nodes] of heights) {
          // The last block's events end with the process, before the reset the next block would make.
          const expected = whole.get(height) as readonly string[];
          expect([height, nodes]).toEqual([height, height === last ? expected.slice(0, nodes.length) : expected]);
          applied += 1;
          asked += nodes.length;
        }
        from = last as bigint;
      }
      // The comparison is of something: blocks applied again, and nodes asked for.
      expect(applied).toBeGreaterThan(Number(LAST) + 50);
      expect(asked).toBeGreaterThan(100);
    },
    { timeoutMs: PATIENCE_MS },
  );

  tapeTest(
    "devnet-v8-v9-0-235",
    "holds other nodes when the blocks since the last reset height are not applied again (the control)",
    async (found) => {
      const [never, loaded] = (await eachSynced(
        () => synced(found, []),
        () => synced(found, [47n], { resumeFrom: (height) => height }),
      )) as [Synced, Synced];
      const whole = byHeight(never.processes[0] as readonly string[]);
      const heights = byHeight(loaded.processes[1] as readonly string[]);
      expect([...heights.keys()][0]).toBe(48n);
      expect(heights.get(48n)).not.toEqual(whole.get(48n));
    },
    { timeoutMs: PATIENCE_MS },
  );
});
