import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_CONTRACT_LOGS_FULL_ID, coreContractLogsFull, transcriptLogsFrom, transcriptLogsOf } from "../../src/backbone/core-contract-logs-full/core-contract-logs-full.js";
import { BACKUP_BACKENDS, type BackupBackend } from "../backup/backup-fixtures.js";
import { HANDOFF_CORE, HANDOFF_H, handoffProblems, handoffScenario, handoffStraight, handoffThroughBackup } from "./contract-logs-handoff.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * The committed negative controls of the handoff (the spec's User Story 3, FR-022). Each runs the handoff with
 * `core-contract-logs-full` given one rule replaced, through the handoff's own scenario and oracle
 * (`./contract-logs-handoff.ts`), and shows the oracle failing:
 * - one that always reads the transcripts, `vm-logs` or not, stores no row for the state's log at h, where the ledger
 *   emitted one;
 * - one that drops its output at h + 1 stores none of that height's rows.
 * Both run straight through, and the second also through a backup at h.
 */

/** The build of `HANDOFF_CORE` with `logs` in place of `core-contract-logs-full`. */
const buildWith = (logs: ReturnType<typeof coreContractLogsFull>) => HANDOFF_CORE.map((module) => (module.id === CORE_CONTRACT_LOGS_FULL_ID ? logs : module));

/** Reads the transcripts at every block, `vm-logs` or not (its unresolved sites are lost where `vm-logs` is present). */
const alwaysTranscripts = coreContractLogsFull({ ledgerLogs: async (_logs, b) => (await transcriptLogsOf(b)).logs });

/** Gives nothing at h + 1. */
const dropsAfterH = coreContractLogsFull({
  rule: (height, ...rest) => (height === HANDOFF_H + 1n ? { logs: [], unresolved: [] } : transcriptLogsFrom(height, ...rest)),
});

describe.each(BACKUP_BACKENDS)("the handoff's negative controls on $name", (backend: BackupBackend) => {
  beforeAll(async () => {
    await backend.start();
    if (backend.kind === "postgres") process.env.UMBRADB_PG_DUMP = backend.env().UMBRADB_PG_DUMP;
  }, 300_000);
  afterAll(async () => {
    delete process.env.UMBRADB_PG_DUMP;
    await backend.stop();
  }, 120_000);

  it(
    "control: a module that always reads the transcripts misses the state's log row at h, which the oracle names",
    async () => {
      const expected = await handoffScenario();
      const result = await handoffStraight(backend, expected, { core: buildWith(alwaysTranscripts) });
      expect(await handoffProblems(result, expected)).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^missing log row ${HANDOFF_H} 0 1 `))]));
    },
    PATIENCE_MS * 3,
  );

  it(
    "control: a module that drops its output at h + 1 leaves that height's rows out, straight through and through a backup",
    async () => {
      const expected = await handoffScenario();
      for (const run of [handoffStraight, handoffThroughBackup]) {
        const problems = await handoffProblems(await run(backend, expected, { core: buildWith(dropsAfterH) }), expected);
        expect(problems, run.name).toEqual(
          expect.arrayContaining([
            expect.stringMatching(new RegExp(`^missing log row ${HANDOFF_H + 1n} 0 0 `)),
            expect.stringMatching(new RegExp(`^missing unresolved row ${HANDOFF_H + 1n} 0 1 `)),
          ]),
        );
      }
    },
    PATIENCE_MS * 6,
  );
});
