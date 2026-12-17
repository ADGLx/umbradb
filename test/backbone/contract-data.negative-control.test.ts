import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContractLog } from "../../src/backbone/contract-logs/contract-logs.js";
import { blockParsedItemOf } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { coreContractLogsFast, fastLogsFrom } from "../../src/backbone/core-contract-logs-fast/core-contract-logs-fast.js";
import { mainThreadLogReader as inThreadLogReader } from "./main-thread-log-reader.js";
import { coreContractLogsFull } from "../../src/backbone/core-contract-logs-full/core-contract-logs-full.js";
import { contractStatesOf, coreContractStates } from "../../src/backbone/core-contract-states/core-contract-states.js";
import { type ContractStateRow } from "../../src/backbone/core-contract-states/sql.js";
import { txResultsItemOf } from "../../src/backbone/core-tx-results/core-tx-results.js";
import type { BlockContext } from "../../src/modules/declaration.js";
import { BACKUP_BACKENDS, type BackupBackend } from "../backup/backup-fixtures.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import {
  a109Scenario,
  type ContractScenario,
  contractScenario,
  contractsFor,
  dataOf,
  FAST_CORE,
  fastProblems,
  logLines,
  logProblems,
  numberingScenario,
  runRange,
  setState,
  stateLogScenario,
  stateProblems,
} from "./contract-data-checks.js";
import { handoff, handoffProblems, handoffScenario } from "./contract-logs-handoff.js";
import { PATIENCE_MS } from "./ingest-harness.js";
import { LEDGER_CORE } from "./ledger-restart.js";
import { cellValue } from "../ledger/adapter-fixtures.js";

/**
 * The committed negative controls of the contract-data criteria. Each runs the real modules with one rule replaced,
 * through the criterion's own scenario and oracle (`./contract-data-checks.ts`, `./contract-logs-handoff.ts`), and
 * shows the oracle failing.
 *
 * - A `core-contract-states` writing one row per call, not per contract and block, fails "one row with the state
 *   after both": the second call's row is refused by the table's key, and processing halts.
 * - A `core-contract-logs-full` taking every literal the transcripts log, a failed fallible segment's too, stores a
 *   log the ledger did not emit.
 * - A `core-contract-logs-fast` that drops its unresolved sites stores no row for a value read from state, which the
 *   `-fast` oracle names as a missing unresolved row.
 * - One that numbers its logs alone, as before unresolved sites, stores a later log of the numbering scenario's block
 *   at another number than its site's.
 * - One that records every site of a partial success unresolved, its guaranteed ones too, leaves out the guaranteed
 *   log `-full` stores.
 * - A handoff that skips h + 1 leaves a gap. One that repeats it is refused (`providers-overlap`), and so is one that
 *   starts `-fast` at h, the backup's cursor (`changes-past`).
 */

/**
 * The `core-contract-states` control: one row per call or deploy of the block (`block-parsed`), with the keys the ledger
 * state gave its contract.
 */
function perCall(b: BlockContext): ContractStateRow[] {
  const keys = new Map(contractStatesOf(b).map((row) => [Buffer.from(row.address).toString("hex"), row]));
  return blockParsedItemOf(b, "core-contract-states").transactions.flatMap((transaction) =>
    transaction.segments.flatMap((segment) =>
      [...segment.calls, ...segment.deploys].flatMap(({ address }) => {
        const row = keys.get(Buffer.from(address).toString("hex"));
        return row === undefined ? [] : [row];
      }),
    ),
  );
}

/**
 * The `core-contract-logs-full` control: every literal each transaction not failed on chain logs, whatever its segments'
 * results.
 */
async function everyLiteral(b: BlockContext): Promise<ContractLog[]> {
  const { ledger, transactions } = blockParsedItemOf(b, "core-contract-logs-full");
  const outcomes = txResultsItemOf(b);
  const sites = await inThreadLogReader().read(ledger, transactions.map((transaction) => transaction.bytes));
  const logs: ContractLog[] = [];
  sites.forEach((list, transaction) => {
    if (outcomes[transaction] === "failure") return;
    for (const site of list) {
      if (!("literal" in site.read) || site.read.literal === null) continue;
      logs.push({ transaction, index: logs.length, address: site.address, entryPoint: site.entryPoint, logicalSegment: 0, physicalSegment: site.segment, ...site.read.literal });
    }
  });
  return logs;
}

describe.each(PROCESS_BACKENDS)("the negative controls on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("control: a states module writing one row per call fails its oracle — the second call's row is refused and processing halts", async () => {
    const [contract] = await contractsFor("v9", 1);
    const expected: ContractScenario = await contractScenario({
      ledger: "v9",
      blocks: [[{ kind: "deploy", contract: contract! }], [{ kind: "call", contract: contract!, tail: setState(1) }, { kind: "call", contract: contract!, tail: setState(2) }]],
    });
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...LEDGER_CORE, coreContractStates({ rowsOf: perCall })] });
    const problems = await stateProblems(db, ran.status, expected);
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^the process halted with .*core-contract-states/), "the cursor is 1, not 2"]));
    expect(problems.some((problem) => /at 2 the rows are of no contract/.test(problem))).toBe(true);
  }, PATIENCE_MS * 2);

  it("control: a -full storing every literal of the transcripts stores the failed fallible segment's log, which its oracle names", async () => {
    const expected = await a109Scenario();
    const db = await backend.database();
    const core = [...LEDGER_CORE, coreContractLogsFull({ logsOf: everyLiteral })];
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core });
    const problems = await logProblems(db, ran.status, expected);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((problem) => problem.startsWith("extra log row 2 0 1"))).toBe(true);
    expect((await logLines(db)).map((line) => line.split(" ")[9])).toContain(dataOf(cellValue(Uint8Array.of(8))));
  }, PATIENCE_MS * 2);

  it("control: a -fast that drops its unresolved sites stores no row for the state's log, which the -fast oracle names", async () => {
    const expected = await stateLogScenario();
    const db = await backend.database();
    const dropping = coreContractLogsFast({ rule: (...args) => ({ ...fastLogsFrom(...args), unresolved: [] }) });
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...FAST_CORE.slice(0, -1), dropping] });
    expect(await fastProblems(db, ran.status, expected)).toEqual([expect.stringMatching(/^missing unresolved row 3 1 2 /)]);
  }, PATIENCE_MS * 2);

  it("control: a -fast numbering its logs alone stores the numbering scenario's later log at 2 at another number, which the -fast oracle names", async () => {
    const expected = await numberingScenario();
    const db = await backend.database();
    const logsAlone = coreContractLogsFast({
      rule: (...args) => {
        const { logs, unresolved } = fastLogsFrom(...args);
        return { logs: logs.map((log, k) => ({ ...log, index: k })), unresolved };
      },
    });
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...FAST_CORE.slice(0, -1), logsAlone] });
    const problems = await fastProblems(db, ran.status, expected);
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^missing log row 2 1 2 /), expect.stringMatching(/^extra log row 2 1 1 /)]));
  }, PATIENCE_MS * 2);

  it("control: a -fast recording every site of a partial success unresolved leaves out its guaranteed log, which the -fast oracle names", async () => {
    const expected = await a109Scenario();
    const db = await backend.database();
    const wholeTransaction = coreContractLogsFast({
      rule: (height, transactions, outcomes, sites) =>
        fastLogsFrom(height, transactions, outcomes, sites.map((list, i) => (outcomes[i] === "partial" ? list.map((site) => ({ ...site, fallible: true })) : list))),
    });
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...FAST_CORE.slice(0, -1), wholeTransaction] });
    const problems = await fastProblems(db, ran.status, expected);
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^missing log row 2 0 0 /), expect.stringMatching(/^extra unresolved row 2 0 0 /)]));
  }, PATIENCE_MS * 2);
});

describe.each(BACKUP_BACKENDS)("negative controls on $name", (backend: BackupBackend) => {
  beforeAll(async () => {
    await backend.start();
    if (backend.kind === "postgres") process.env.UMBRADB_PG_DUMP = backend.env().UMBRADB_PG_DUMP;
  }, 300_000);
  afterAll(async () => {
    delete process.env.UMBRADB_PG_DUMP;
    await backend.stop();
  }, 120_000);

  it("control: a switch that skips h + 1 (-fast from h + 2) leaves h + 1's logs out, which its oracle names", async () => {
    const expected = await handoffScenario();
    const result = await handoff(backend, expected, { h: 3n, fastFrom: 5n });
    const problems = await handoffProblems(result, expected);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((problem) => problem.startsWith("missing log row 4 "))).toBe(true);
  }, PATIENCE_MS * 4);

  it("control: a switch that repeats h + 1 (-full to h + 1, -fast from h + 1) is refused at startup with providers-overlap, which its oracle names", async () => {
    const expected = await handoffScenario();
    const result = await handoff(backend, expected, { h: 3n, fullTo: 4n, fastFrom: 4n });
    const problems = await handoffProblems(result, expected);
    expect(problems.join(" | ")).toMatch(/the process refused with \{"code":"providers-overlap"/);
    expect(problems.some((problem) => problem.startsWith("missing log row 4 "))).toBe(true);
  }, PATIENCE_MS * 4);

  it("control: -fast from h itself, at the backup's cursor, is refused (changes-past: the past cannot change)", async () => {
    const expected = await handoffScenario();
    const result = await handoff(backend, expected, { h: 3n, fastFrom: 3n });
    expect((await handoffProblems(result, expected)).join(" | ")).toMatch(/the process refused with \{"code":"changes-past"/);
  }, PATIENCE_MS * 4);
});
