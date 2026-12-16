import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ContractStateReader } from "../../src/backbone/core-contract-states/read.js";
import { CORE_CONTRACT_TX_STATES } from "../../src/backbone/core-contract-tx-states/core-contract-tx-states.js";
import { contractTxStatesAt } from "../../src/backbone/core-contract-tx-states/read.js";
import { CONTRACT_TX_STATES_MIGRATIONS } from "../../src/backbone/core-contract-tx-states/sql.js";
import { CORE_CHAIN_MIGRATION } from "../../src/backbone/core-chain/sql.js";
import type { ReadHandle } from "../../src/db/api.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { BACKENDS } from "../db/backends.js";
import { cellValue } from "../ledger/adapter-fixtures.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { type ContractScenario, contractScenario, contractsFor, FULL_CORE, runRange, setState, txStateRows } from "./contract-data-checks.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * `contractTxStatesAt`, the read of `core-contract-tx-states`: through a user module's read handle at the last block of
 * a process run over the synthetic ledger tapes (`./contract-data-checks.ts`), held to the module's rows and to the
 * reference replay's contract state after each transaction; and its refusals and early answers on a handle built by
 * hand.
 */

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** What one read gave: per `address@height`, `recorded` and each step's transaction, ledger, key and loaded state. */
type Answers = Record<string, { recorded: boolean; steps: { txIndex: number; height: bigint; ledger: string; key: string; state: string }[] }>;

/** A user module that, at `last`'s `on-after-db-write`, reads every contract at heights 0 to `last` + 1. */
function reading(last: bigint, addresses: readonly Uint8Array[], into: { answers?: Answers }): ModuleDeclaration {
  return {
    id: "tx-states-read",
    version: "1.0.0",
    requires: ["blocks"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-after-db-write"(_p, b, read: ReadHandle) {
        if (b.height !== last) return;
        const reader = new ContractStateReader();
        const answers: Answers = {};
        try {
          for (const address of addresses) {
            for (let height = 0n; height <= last + 1n; height++) {
              const { recorded, steps } = await contractTxStatesAt(read, address, height);
              const loaded = [];
              for (const { txIndex, ref } of steps) {
                loaded.push({ txIndex, height: ref.height, ledger: ref.ledger, key: hexOf(ref.key), state: hexOf(await reader.load(read, ref)) });
              }
              answers[`0x${hexOf(address)}@${height}`] = { recorded, steps: loaded };
            }
          }
        } finally {
          await reader.close();
        }
        into.answers = answers;
      },
    },
  };
}

/** g called at transactions 0 and 2 of block 2 and t at 1; g again at block 3 and t, read only, at block 4. */
async function scenario(): Promise<ContractScenario> {
  const [g, t] = await contractsFor("v9", 2);
  return contractScenario({
    ledger: "v9",
    perTransaction: true,
    blocks: [
      [{ kind: "deploy", contract: g! }, { kind: "deploy", contract: t! }],
      [{ kind: "call", contract: g!, tail: setState(1) }, { kind: "call", contract: t!, tail: setState(7) }, { kind: "call", contract: g!, tail: setState(2) }],
      [{ kind: "call", contract: g!, tail: setState(3) }],
      [{ kind: "call", contract: t!, logs: [cellValue(Uint8Array.of(1))] }],
    ],
  });
}

describe.each(PROCESS_BACKENDS)("contractTxStatesAt through a module's read handle on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  /** Runs `expected` with the module from `start` (to `stop`), or without it, and the reads at its head. */
  async function readAll(expected: ContractScenario, module: { start: number; stop?: number } | null) {
    const into: { answers?: Answers } = {};
    const head = expected.scenario.head;
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, head, {
      core: module === null ? FULL_CORE : [...FULL_CORE, CORE_CONTRACT_TX_STATES],
      user: [reading(head, expected.contracts.map((c) => c.address), into)],
      startOf: (id) => (id === CORE_CONTRACT_TX_STATES.id ? (module?.start ?? 0) : 0),
      stopOf: (id) => (id === CORE_CONTRACT_TX_STATES.id ? module?.stop : undefined),
    });
    expect(ran.status.cursor).toBe(head);
    if (into.answers === undefined) throw new Error(`${backend.name}: the reads at ${head} did not run`);
    return { db, answers: into.answers };
  }

  it("FR-014: recorded heights give the module's rows in transaction order, each ref loading the state after its transaction; none above the cursor", async () => {
    const expected = await scenario();
    const { db, answers } = await readAll(expected, { start: 0 });
    const rows = await txStateRows(db);
    const head = expected.scenario.head;
    for (const contract of expected.contracts) {
      const address = `0x${hexOf(contract.address)}`;
      for (let height = 0n; height <= head + 1n; height++) {
        const answer = answers[`${address}@${height}`]!;
        expect(answer.recorded, `${address}@${height}`).toBe(height <= head);
        const want = (rows.get(height) ?? []).filter((row) => row.address === address);
        expect(answer.steps.map((s) => [s.txIndex, s.key])).toEqual(want.map((row) => [row.txIndex, row.stateKey]));
        const reference = (expected.txStates.get(height) ?? []).filter((row) => row.address === address);
        expect(answer.steps.map((s) => s.state)).toEqual(reference.map((row) => hexOf(row.state)));
        for (const step of answer.steps) expect([step.height, step.ledger]).toEqual([height, "v9"]);
      }
    }
    const g = `0x${hexOf(expected.contracts[0]!.address)}`;
    expect(answers[`${g}@2`]!.steps.map((s) => s.txIndex)).toEqual([0, 2]);
    // t at 3: recorded, and no transaction touched it.
    expect(answers[`0x${hexOf(expected.contracts[1]!.address)}@3`]).toEqual({ recorded: true, steps: [] });
  }, PATIENCE_MS * 3);

  it("US 5.3, FR-014: below the module's start and after its stop the heights are not recorded, not untouched", async () => {
    const expected = await scenario();
    const { answers } = await readAll(expected, { start: 2, stop: 3 });
    const g = `0x${hexOf(expected.contracts[0]!.address)}`;
    expect([0n, 1n, 2n, 3n, 4n].map((h) => answers[`${g}@${h}`]!.recorded)).toEqual([false, false, true, true, false]);
    expect(answers[`${g}@1`]!.steps).toEqual([]);
    expect(answers[`${g}@2`]!.steps.map((s) => s.txIndex)).toEqual([0, 2]);
  }, PATIENCE_MS * 3);

  it("FR-014: a database that never ran the module gives recorded false at every height", async () => {
    const expected = await scenario();
    const { answers } = await readAll(expected, null);
    expect(Object.values(answers).every((answer) => !answer.recorded && answer.steps.length === 0)).toBe(true);
  }, PATIENCE_MS * 3);
});

describe("contractTxStatesAt on a handle built by hand", () => {
  const address = new Uint8Array(32).fill(1);
  /** A handle at `height` that answers the recorded statement with `state` and records each statement. */
  const handle = (height: bigint | null, state: Record<string, unknown>, steps: Record<string, unknown>[] = []) => {
    const asked: string[] = [];
    return {
      asked,
      read: {
        height,
        async query(sql: string) {
          asked.push(sql);
          return sql.includes("core_chain.config") ? [state] : steps;
        },
      },
    };
  };

  it("FR-014: refuses an address that is not 32 bytes and a negative height", async () => {
    const { read } = handle(5n, {});
    await expect(contractTxStatesAt(read, new Uint8Array(31), 1n)).rejects.toThrow(RangeError);
    await expect(contractTxStatesAt(read, address, -1n)).rejects.toThrow(RangeError);
  });

  it("FR-014: above the handle's height, or before any commit, recorded is false and nothing is read", async () => {
    for (const height of [4n, null]) {
      const { read, asked } = handle(height, { active: true, present: true, ledger_version: "v9" });
      expect(await contractTxStatesAt(read, address, 5n)).toEqual({ recorded: false, steps: [] });
      expect(asked).toEqual([]);
    }
  });

  it("FR-014: a revision covering the height without the table (a database restored without it) is not recorded, and no row is read", async () => {
    const { read, asked } = handle(9n, { active: true, present: false, ledger_version: "v9" });
    expect(await contractTxStatesAt(read, address, 5n)).toEqual({ recorded: false, steps: [] });
    expect(asked).toHaveLength(1);
  });

  it("FR-014: a recorded height with no ledger version is refused", async () => {
    const { read } = handle(9n, { active: true, present: true, ledger_version: null });
    await expect(contractTxStatesAt(read, address, 5n)).rejects.toThrow(/no ledger version/);
  });

  it("FR-014: the answer is frozen, its refs own their keys", async () => {
    const key = Buffer.alloc(40, 7).subarray(4, 36);
    const { read } = handle(9n, { active: true, present: true, ledger_version: "v9" }, [{ tx_index: 3, state_key: key }]);
    const answer = await contractTxStatesAt(read, address, 5n);
    expect(answer).toEqual({ recorded: true, steps: [{ txIndex: 3, ref: { height: 5n, ledger: "v9", key: new Uint8Array(32).fill(7) } }] });
    expect(Object.isFrozen(answer) && Object.isFrozen(answer.steps) && Object.isFrozen(answer.steps[0])).toBe(true);
    expect(answer.steps[0]!.ref.key.buffer).not.toBe(key.buffer);
  });
});

/** The database backends the process backends name: both, unless `UMBRADB_PROCESS_BACKENDS` keeps one. */
const TABLE_BACKENDS = BACKENDS.filter((backend) => PROCESS_BACKENDS.some((process) => process.name === backend.name));

describe.each(TABLE_BACKENDS)("contractTxStatesAt over revisions of the module's entry on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const address = new Uint8Array(32).fill(3);
  const key = new Uint8Array(32).fill(4);

  /**
   * A database committed to 1,000 whose history holds `revisions` of the module's entry (`[start, stop]`, `null` for
   * none), with one row of the module at each of `rowsAt`, and the answer's `recorded` and step count at `heights`.
   */
  async function recordedAt(revisions: readonly (readonly [number, number | null])[], rowsAt: readonly number[], heights: readonly number[]) {
    const setup = [
      "CREATE SCHEMA IF NOT EXISTS core_chain;",
      CORE_CHAIN_MIGRATION.sql,
      "CREATE SCHEMA core_block_commit;",
      "CREATE TABLE core_block_commit.runtimes (height bigint PRIMARY KEY, spec_version integer NOT NULL, ledger_version text NOT NULL);",
      "INSERT INTO core_block_commit.runtimes VALUES (0, 0, 'v9');",
      "CREATE SCHEMA core_contract_tx_states;",
      ...CONTRACT_TX_STATES_MIGRATIONS.map((m) => m.sql),
      ...revisions.map(([start, stop]) =>
        `INSERT INTO core_chain.config (entry_id, start, stop, version, provides) VALUES ('core-contract-tx-states', ${start}, ${stop ?? "NULL"}, '1.0.0', '{contract-tx-states}');`),
      ...rowsAt.map((h) => `INSERT INTO core_contract_tx_states.states VALUES ('\\x${Buffer.from(address).toString("hex")}', ${h}, 0, '\\x${Buffer.from(key).toString("hex")}');`),
    ].join("\n");
    const { db } = await backend.database(setup, async () => 1000n);
    try {
      return await db.read(async (read) => {
        const answers: string[] = [];
        for (const h of heights) {
          const { recorded, steps } = await contractTxStatesAt(read, address, BigInt(h));
          answers.push(`${h}: ${recorded ? `recorded, ${steps.length} steps` : "not recorded"}`);
        }
        return answers;
      });
    } finally {
      await db.close();
    }
  }

  it("FR-014, US 5.3: a later revision overrides an earlier open one from its start; after its stop the height is not recorded", async () => {
    expect(await recordedAt([[0, null], [100, 200]], [50, 150], [50, 99, 100, 150, 200, 201, 300])).toEqual([
      "50: recorded, 1 steps",
      "99: recorded, 0 steps",
      "100: recorded, 0 steps",
      "150: recorded, 1 steps",
      "200: recorded, 0 steps",
      "201: not recorded",
      "300: not recorded",
    ]);
  });

  it("FR-014, US 5.3: an earlier revision whose own stop is above the later's start ends where the later starts", async () => {
    expect(await recordedAt([[0, 250], [100, 200]], [], [99, 100, 200, 230, 250, 300])).toEqual([
      "99: recorded, 0 steps",
      "100: recorded, 0 steps",
      "200: recorded, 0 steps",
      "230: not recorded",
      "250: not recorded",
      "300: not recorded",
    ]);
  });

  it("FR-014: a later open revision keeps the heights after the earlier's stop recorded; none before the first start", async () => {
    expect(await recordedAt([[10, 50], [100, null]], [], [5, 10, 50, 51, 99, 100, 900])).toEqual([
      "5: not recorded",
      "10: recorded, 0 steps",
      "50: recorded, 0 steps",
      "51: not recorded",
      "99: not recorded",
      "100: recorded, 0 steps",
      "900: recorded, 0 steps",
    ]);
  });
});
