import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_CONTRACT_TX_STATES } from "../../src/backbone/core-contract-tx-states/core-contract-tx-states.js";
import { cellValue } from "../ledger/adapter-fixtures.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { contractScenario, contractsFor, FULL_CORE, runRange, setState, stateRows, txStateProblems, txStateRows } from "./contract-data-checks.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * The recorded cases of a touch that changed nothing and of the outcomes that decide a touch, through the real process
 * over the synthetic ledger tapes of `./contract-data-checks.ts`: the tape node serves blocks of real ledger
 * transactions with the chain events that give their outcomes, and the reference replay's contract state after each
 * transaction is the oracle. The adapter-level cases, a deploy and a maintenance update in a failed segment among them,
 * are in `test/ledger/transaction-keys.test.ts`.
 */

const hexOf = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

describe.each(PROCESS_BACKENDS)("core-contract-tx-states' recorded cases on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const WITH = [...FULL_CORE, CORE_CONTRACT_TX_STATES];

  it("US 1.4: a call that only read state has a row whose key is the state's before it, in its block and across blocks", async () => {
    const [c] = await contractsFor("v9", 1);
    const read = (fill: number) => ({ kind: "call" as const, contract: c!, logs: [cellValue(Uint8Array.of(fill))] });
    const expected = await contractScenario({
      ledger: "v9",
      perTransaction: true,
      blocks: [[{ kind: "deploy", contract: c! }], [{ kind: "call", contract: c!, tail: setState(1) }, read(2), read(3)], [read(4)]],
    });
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: WITH });
    expect(await txStateProblems(db, ran.status, expected)).toEqual([]);
    const rows = await txStateRows(db);
    const [changed, first, second] = rows.get(2n)!;
    expect([changed!.txIndex, first!.txIndex, second!.txIndex]).toEqual([0, 1, 2]);
    expect(first!.stateKey).toBe(changed!.stateKey);
    expect(second!.stateKey).toBe(changed!.stateKey);
    // The read-only call alone in block 3 repeats block 2's end-of-block key.
    const ends = await stateRows(db);
    expect(rows.get(3n)!.map((row) => row.stateKey)).toEqual([ends.get(2n)!.find((row) => row.address === hexOf(c!.address))!.stateKey]);
  }, PATIENCE_MS * 3);

  it("US 4.1, US 4.2, US 4.3, US 4.4: failure touches nothing; partial counts a call whose guaranteed transcript ran, not one with only a failed fallible transcript", async () => {
    const [a, b, f] = await contractsFor("v9", 3);
    const expected = await contractScenario({
      ledger: "v9",
      perTransaction: true,
      blocks: [
        [{ kind: "deploy", contract: a! }, { kind: "deploy", contract: b! }, { kind: "deploy", contract: f! }],
        [
          // 0: the chain failed it: no touch of a, though it names a.
          { kind: "call", contract: a!, tail: setState(1), outcome: "failure" },
          // 1: a partial success whose guaranteed transcript ran and changed b: a touch.
          { kind: "call", contract: b!, tail: setState(2), fallibleFails: true },
          // 2: a partial success with no guaranteed transcript, its fallible one failed: no touch of f.
          { kind: "call", contract: f!, fallibleFails: true },
          // 3: a applied: its one row at this block, for this transaction.
          { kind: "call", contract: a!, tail: setState(3) },
        ],
      ],
    });
    const [ha, hb, hf] = [a, b, f].map((c) => hexOf(c!.address));
    const want = [`${ha}@3`, `${hb}@1`].sort();
    // The scenario's own check holds each transaction's result type to its outcome (chain failure, partial, success).
    expect(expected.txStates.get(2n)?.map((row) => `${row.address}@${row.txIndex}`)).toEqual(want);
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: WITH });
    expect(await txStateProblems(db, ran.status, expected)).toEqual([]);
    const rows = (await txStateRows(db)).get(2n)!;
    expect(rows.map((row) => `${row.address}@${row.txIndex}`)).toEqual(want);
    expect(rows.some((row) => row.address === hf)).toBe(false);
  }, PATIENCE_MS * 3);
});
