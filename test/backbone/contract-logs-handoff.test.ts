import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_CONTRACT_STATES, CORE_CONTRACT_STATES_ID } from "../../src/backbone/core-contract-states/core-contract-states.js";
import { BACKUP_BACKENDS, type BackupBackend } from "../backup/backup-fixtures.js";
import type { ProcessDatabase } from "../runner/process-backends.js";
import { linesBetween, logLines, unresolvedLines } from "./contract-data-checks.js";
import { HANDOFF_CORE, HANDOFF_H, handoffExpected, handoffProblems, handoffScenario, handoffStraight, handoffThroughBackup } from "./contract-logs-handoff.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * `[CI]`, on PostgreSQL 18 and PGlite 0.5.10 (the spec's User Story 3): `core-ledger-state` stops at h while
 * `core-contract-logs-full`'s single entry continues, straight through and through a backup at h. The log of the
 * contract's state is a log row at h (from `vm-logs`) and an unresolved site at h + 1 (from the transcripts), and every
 * height has its rows once. A configuration that stops `core-ledger-state` at h but not `core-contract-states` is
 * refused at startup.
 *
 * The runs and the oracle are in `./contract-logs-handoff.ts`; the negative controls in
 * `./contract-logs-handoff.negative-control.test.ts`.
 */

describe.each(BACKUP_BACKENDS)("the contract-logs handoff from vm-logs to the transcripts on $name", (backend: BackupBackend) => {
  beforeAll(async () => {
    await backend.start();
    // The process's backup finds pg_dump as the command does: the pinned image's (`../backup/backup-fixtures.ts`).
    if (backend.kind === "postgres") process.env.UMBRADB_PG_DUMP = backend.env().UMBRADB_PG_DUMP;
  }, 300_000);
  afterAll(async () => {
    delete process.env.UMBRADB_PG_DUMP;
    await backend.stop();
  }, 120_000);

  it("the scenario tells the sources apart: the state's log is a row at h and an unresolved site at h + 1", async () => {
    const expected = await handoffScenario();
    const want = handoffExpected(expected);
    const at = (lines: readonly string[], height: bigint) => linesBetween(lines, height, height).map((line) => line.split(" ").slice(1, 3).join(":"));
    // At h: the call's literal and the state's log, both rows (vm-logs); none unresolved.
    expect(at(want.logs, HANDOFF_H)).toEqual(["0:0", "0:1"]);
    expect(at(want.unresolved, HANDOFF_H)).toEqual([]);
    // At h + 1: the literal a row, the state's log unresolved (the transcripts), the fallible literal a row.
    expect(at(want.logs, HANDOFF_H + 1n)).toEqual(["0:0", "0:2"]);
    expect(at(want.unresolved, HANDOFF_H + 1n)).toEqual(["0:1"]);
  });

  it(
    "straight through: core-ledger-state stopping at h, the logs continue from the transcripts in the same entry, each height's rows once",
    async () => {
      const expected = await handoffScenario();
      const result = await handoffStraight(backend, expected);
      expect(await handoffProblems(result, expected)).toEqual([]);
    },
    PATIENCE_MS * 3,
  );

  it(
    "through a backup at h: the restored database continues from the transcripts, each height's rows once, and the history records one logs entry",
    async () => {
      const expected = await handoffScenario();
      const result = await handoffThroughBackup(backend, expected);
      expect(result.manifest?.height).toBe(String(HANDOFF_H));
      expect(await handoffProblems(result, expected)).toEqual([]);
      const db = result.target as unknown as ProcessDatabase;
      expect(new Set((await logLines(db)).map((line) => line.split(" ")[0]))).toEqual(new Set(["2", "3", "4", "5"]));
      expect((await unresolvedLines(db)).map((line) => line.split(" ")[0])).toEqual(["4"]);
      const history = await db.query(
        "SELECT entry_id AS id, start::text AS start, stop::text AS stop FROM core_chain.config WHERE entry_id IN ('core-contract-logs-full', 'core-ledger-state') ORDER BY entry_id",
      );
      expect(history).toEqual([
        { id: "core-contract-logs-full", start: "0", stop: null },
        { id: "core-ledger-state", start: "0", stop: String(HANDOFF_H) },
      ]);
    },
    PATIENCE_MS * 4,
  );

  it(
    "core-contract-states continuing past h, where core-ledger-state stops, is refused at startup (item-not-available)",
    async () => {
      const expected = await handoffScenario();
      const refused = await handoffStraight(backend, expected, { core: [...HANDOFF_CORE, CORE_CONTRACT_STATES] });
      expect(refused.ran?.status.state).toBe("refused");
      expect(refused.ran?.status.reason?.code).toBe("item-not-available");
      // Stopped with the ledger, the same build is accepted.
      const accepted = await handoffStraight(backend, expected, { core: [...HANDOFF_CORE, CORE_CONTRACT_STATES], stopped: [CORE_CONTRACT_STATES_ID] });
      expect(await handoffProblems(accepted, expected)).toEqual([]);
    },
    PATIENCE_MS * 3,
  );
});
