import { CORE_CONTRACT_LOGS_FULL } from "../../src/backbone/core-contract-logs-full/core-contract-logs-full.js";
import { CORE_LEDGER_STATE_ID } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { Manifest } from "../../src/backup/manifest.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import type { BackupBackend, BackupDatabase } from "../backup/backup-fixtures.js";
import { ledgerBackup, restoreLedger } from "../backup/restore-ledger.js";
import { cellValue } from "../ledger/adapter-fixtures.js";
import type { ProcessDatabase } from "../runner/process-backends.js";
import { entryOf } from "../runner/process-build.js";
import {
  type ContractScenario,
  contractScenario,
  contractsFor,
  lineProblems,
  LOG_STATE,
  type LogLine,
  logLines,
  type Ran,
  reachedProblems,
  runRange,
  type UnresolvedLine,
  unresolvedLines,
  wrapper,
} from "./contract-data-checks.js";
import { cappedAt, LEDGER_CORE, restartAt } from "./ledger-restart.js";

/**
 * The logs-source handoff (the spec's User Story 3), shared by `contract-logs-handoff.test.ts` and its negative
 * controls. `core-ledger-state`'s entry stops at h while `core-contract-logs-full`'s single entry continues, so the logs
 * come from `vm-logs` up to h and from the transcripts after it. Two runs:
 * - **straight through**: one process from 0 to the scenario's head;
 * - **through a backup**: the process syncs to h over a tape capped there (`./ledger-restart.ts`) and backs up there
 *   (`ProcessHandle.backup`); the backup is restored (`../backup/restore-ledger.ts`, with the restore's own checks)
 *   into an empty database with the configuration it was taken with, and that database runs to the head.
 *
 * The scenario logs a value read from the contract's state at h and at h + 1: from `vm-logs` it is a log row, from the
 * transcripts an unresolved site (`not-a-literal`). So the rows tell the two sources apart on each side of h.
 */

/** The build of the run: the ledger's core modules and `core-contract-logs-full`. */
export const HANDOFF_CORE: readonly ModuleDeclaration[] = Object.freeze([...LEDGER_CORE, CORE_CONTRACT_LOGS_FULL]);

/** Where the handoff switches: `core-ledger-state`'s entry stops at h (its last block). */
export const HANDOFF_H = 3n;

/** The value a scenario contract's state is, as {@link LOG_STATE} logs it (`../backbone/contract-data-checks.ts`). */
const STATE = { tag: "array" as const, content: [] };

/**
 * The handoff scenario: a contract deployed at 1; literal logs at every height from 2 to 5, a fallible one's at 4; a
 * log of the contract's state at 3 (h) and at 4 (h + 1).
 */
export async function handoffScenario(): Promise<ContractScenario> {
  const [contract] = await contractsFor("v9", 1);
  const call = (byte: number, rest: object = {}) => ({ kind: "call" as const, contract: contract!, logs: [cellValue(Uint8Array.of(byte))], ...rest });
  const stateLog = { tail: LOG_STATE, tailLogs: [STATE] };
  return contractScenario({
    ledger: "v9",
    blocks: [
      [{ kind: "deploy", contract: contract! }],
      [call(1, { logs: [cellValue(Uint8Array.of(1)), wrapper(1, 5, cellValue(Uint8Array.of(2)))] })],
      [call(3, stateLog)],
      [call(4, { fallibleLogs: [cellValue(Uint8Array.of(5))], ...stateLog })],
      [call(6)],
    ],
  });
}

/** What the handoff must store: the ledger's rows up to h, the transcript rows and unresolved sites after it. */
export function handoffExpected(expected: ContractScenario, h: bigint = HANDOFF_H): { logs: LogLine[]; unresolved: UnresolvedLine[] } {
  const height = (line: string) => BigInt(line.split(" ")[0] as string);
  return {
    logs: [...expected.logs.filter((line) => height(line) <= h), ...expected.transcriptLogs.filter((line) => height(line) > h)],
    unresolved: expected.unresolved.filter((line) => height(line) > h),
  };
}

/** The stop of each module's entry: `core-ledger-state`'s at h, and each of `stopped`'s; every entry starts at 0. */
function stopOf(h: bigint, stopped: readonly string[] = []): (id: string) => number | undefined {
  return (id) => (id === CORE_LEDGER_STATE_ID || stopped.includes(id) ? Number(h) : undefined);
}

/** What the handoff gave: the database, the continued run — or the refusal that stopped it — and the backup's manifest. */
export interface Handoff {
  readonly target: BackupDatabase;
  readonly ran: Ran | null;
  readonly refused: unknown;
  readonly manifest: Manifest | null;
}

/** The handoff's options: the build (`HANDOFF_CORE` unless given) and the modules stopping at h besides the ledger. */
export interface HandoffOptions {
  readonly core?: readonly ModuleDeclaration[];
  readonly stopped?: readonly string[];
}

/** The straight-through handoff run on `backend` (see the module comment). */
export async function handoffStraight(backend: BackupBackend, expected: ContractScenario, options: HandoffOptions = {}): Promise<Handoff> {
  const target = await backend.database();
  const { records, head } = expected.scenario;
  const ran = await runRange(target as unknown as ProcessDatabase, records, head, { core: options.core ?? HANDOFF_CORE, stopOf: stopOf(HANDOFF_H, options.stopped) });
  return { target, ran, refused: null, manifest: null };
}

/** The handoff through a backup at h on `backend` (see the module comment). */
export async function handoffThroughBackup(backend: BackupBackend, expected: ContractScenario, options: HandoffOptions = {}): Promise<Handoff> {
  const { records, head } = expected.scenario;
  const core = options.core ?? HANDOFF_CORE;
  const stops = stopOf(HANDOFF_H, options.stopped);
  const source = await backend.database();
  const backup = await ledgerBackup(source, expected.scenario, { at: HANDOFF_H, records: cappedAt(records, HANDOFF_H), core, stopOf: stops });
  const target = await backend.database();
  try {
    // Restored with the configuration the backup was taken with, against the tape with its finalized head at h.
    await restoreLedger(backend, target, backup, cappedAt(records, HANDOFF_H), {}, undefined, {
      core,
      entry: (module) => entryOf(module, 0, {}, stops(module.id)),
    });
  } catch (refused) {
    return { target, ran: null, refused, manifest: backup.manifest };
  }
  // The tape with the cursor's header and metadata, which the restarted process reads (`./ledger-restart.ts`).
  const ran = await runRange(target as unknown as ProcessDatabase, restartAt(records, HANDOFF_H), head, { core, stopOf: stops });
  return { target, ran, refused: null, manifest: backup.manifest };
}

/**
 * The handoff's oracle: the restore (if any) and the startup accepted the handoff, the run reached the head, and
 * `contract_logs.logs` and `contract_logs.unresolved` hold exactly {@link handoffExpected}'s rows, each once.
 */
export async function handoffProblems(result: Handoff, expected: ContractScenario): Promise<string[]> {
  if (result.refused !== null) {
    const { code, message, stack } = result.refused as { code?: string; message?: string; stack?: string };
    return [`the restore refused the handoff: ${code ?? "(no code)"}: ${message ?? String(result.refused)}`, `at ${stack?.split("\n").slice(1, 6).join(" | ")}`];
  }
  const ran = result.ran as Ran;
  const want = handoffExpected(expected);
  const db = result.target as unknown as ProcessDatabase;
  return [
    ...reachedProblems(ran.status, expected.scenario.head),
    ...(ran.status.reason === null || ran.halt === undefined ? [] : [`its log: ${ran.halt}`]),
    ...lineProblems(await logLines(db), want.logs),
    ...lineProblems(await unresolvedLines(db), want.unresolved).map((problem) => problem.replace(" log row ", " unresolved row ")),
  ];
}
