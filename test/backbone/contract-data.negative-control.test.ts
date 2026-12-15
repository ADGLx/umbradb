import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContractLog } from "../../src/backbone/contract-logs/contract-logs.js";
import { blockParsedItemOf } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { coreContractLogsFull, transcriptLogsFrom } from "../../src/backbone/core-contract-logs-full/core-contract-logs-full.js";
import { mainThreadLogReader as inThreadLogReader } from "./main-thread-log-reader.js";
import { contractStatesOf, coreContractStates } from "../../src/backbone/core-contract-states/core-contract-states.js";
import { type ContractStateRow } from "../../src/backbone/core-contract-states/sql.js";
import { txResultsItemOf } from "../../src/backbone/core-tx-results/core-tx-results.js";
import type { BlockContext } from "../../src/modules/declaration.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import {
  a109Scenario,
  type ContractScenario,
  contractScenario,
  contractsFor,
  dataOf,
  TRANSCRIPT_CORE,
  transcriptProblems,
  logLines,
  logProblems,
  numberingScenario,
  runRange,
  setState,
  stateLogScenario,
  stateProblems,
} from "./contract-data-checks.js";
import { PATIENCE_MS } from "./ingest-harness.js";
import { LEDGER_CORE } from "./ledger-restart.js";
import { cellValue } from "../ledger/adapter-fixtures.js";

/**
 * The committed negative controls of the contract-data criteria. Each runs the real modules with one rule replaced,
 * through the criterion's own scenario and oracle (`./contract-data-checks.ts`), and shows the oracle failing.
 *
 * - A `core-contract-states` writing one row per call, not per contract and block, fails "one row with the state
 *   after both": the second call's row is refused by the table's key, and processing halts.
 * - A `core-contract-logs-full` that, with `core-ledger-state`, takes every literal the transcripts log, a failed
 *   fallible segment's too, stores a log the ledger did not emit.
 * - One that, reading the transcripts, drops its unresolved sites stores no row for a value read from state, which the
 *   transcript oracle names as a missing unresolved row.
 * - One that numbers its logs alone, as before unresolved sites, stores a later log of the numbering scenario's block
 *   at another number than its site's.
 * - One that takes every site of a partial success as failed, its guaranteed ones too, leaves out the guaranteed log
 *   the ledger stores.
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
      logs.push({ transaction, index: logs.length, address: site.address, entryPoint: site.entryPoint, logicalSegment: 0, ...site.read.literal });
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

  it("control: with core-ledger-state, storing every literal of the transcripts stores the failed fallible segment's log, which its oracle names", async () => {
    const expected = await a109Scenario();
    const db = await backend.database();
    const core = [...LEDGER_CORE, coreContractLogsFull({ ledgerLogs: (_logs, b) => everyLiteral(b) })];
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core });
    const problems = await logProblems(db, ran.status, expected);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((problem) => problem.startsWith("extra log row 2 0 1"))).toBe(true);
    expect((await logLines(db)).map((line) => line.split(" ")[8])).toContain(dataOf(cellValue(Uint8Array.of(8))));
  }, PATIENCE_MS * 2);

  it("control: a transcript reading that drops its unresolved sites stores no row for the state's log, which the transcript oracle names", async () => {
    const expected = await stateLogScenario();
    const db = await backend.database();
    const dropping = coreContractLogsFull({ rule: (...args) => ({ ...transcriptLogsFrom(...args), unresolved: [] }) });
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...TRANSCRIPT_CORE.slice(0, -1), dropping] });
    expect(await transcriptProblems(db, ran.status, expected)).toEqual([expect.stringMatching(/^missing unresolved row 3 1 2 /)]);
  }, PATIENCE_MS * 2);

  it("control: a transcript reading numbering its logs alone stores the numbering scenario's later log at 3 at another number, which the transcript oracle names", async () => {
    const expected = await numberingScenario();
    const db = await backend.database();
    const logsAlone = coreContractLogsFull({
      rule: (...args) => {
        const { logs, unresolved } = transcriptLogsFrom(...args);
        return { logs: logs.map((log, k) => ({ ...log, index: k })), unresolved };
      },
    });
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...TRANSCRIPT_CORE.slice(0, -1), logsAlone] });
    const problems = await transcriptProblems(db, ran.status, expected);
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^missing log row 3 1 2 /), expect.stringMatching(/^extra log row 3 1 1 /)]));
  }, PATIENCE_MS * 2);

  it("control: a transcript reading taking every site of a partial success as failed leaves out its guaranteed log, which the transcript oracle names", async () => {
    const expected = await a109Scenario();
    const db = await backend.database();
    const wholeTransaction = coreContractLogsFull({
      rule: (height, transactions, outcomes, sites) =>
        transcriptLogsFrom(height, transactions, outcomes, sites.map((list, i) => (outcomes[i] === "partial" ? list.map((site) => ({ ...site, fallible: true })) : list))),
    });
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...TRANSCRIPT_CORE.slice(0, -1), wholeTransaction] });
    const problems = await transcriptProblems(db, ran.status, expected);
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^missing log row 2 0 0 /)]));
  }, PATIENCE_MS * 2);
});
