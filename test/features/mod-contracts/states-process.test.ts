import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { MOD_CONTRACTS, MOD_CONTRACTS_STATES } from "../../../src/features/mod-contracts/mod-contracts.js";
import type { StateMessage } from "../../../src/features/mod-contracts/schemas.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import { contractScenario, contractsFor, FULL_CORE, runRange, setState, stateProblems, stateRows } from "../../backbone/contract-data-checks.js";
import { PATIENCE_MS } from "../../backbone/ingest-harness.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../../runner/process-backends.js";
import { hex, unusableWrite } from "./block-fixtures.js";

/**
 * The topic `mod-contracts.states` on the `contract-states` items the real process gives, on PostgreSQL 18 and PGlite
 * 0.5.10: the backbone with `core-ledger-state`, `core-contract-states` and `core-contract-logs-full` runs a synthetic
 * ledger tape of real transactions (`../../backbone/contract-data-checks.ts`), and a recorder module runs
 * `mod-contracts`' own `on-db-write` on each block's items, keeping what it emits by height.
 */

/** A user module that runs `mod-contracts`' `on-db-write` on each block and keeps its `states` messages by height. */
function statesRecorder(kept: Map<bigint, StateMessage[]>): ModuleDeclaration {
  return defineModule({
    id: "test-states-recorder",
    version: "1.0.0",
    requires: ["contract-states", "contract-logs", "block-parsed", "block-header"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-db-write"(p, b) {
        const messages: StateMessage[] = [];
        const sink = { emit: (topic: unknown, value: unknown) => topic === MOD_CONTRACTS_STATES && messages.push(value as StateMessage) };
        await MOD_CONTRACTS.points["on-db-write"]?.(p, b, unusableWrite, sink as never);
        kept.set(b.height, messages);
      },
    },
  }) as ModuleDeclaration;
}

describe.each(PROCESS_BACKENDS)("mod-contracts' states topic through the process on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("two transactions calling one contract in one block give one message, whose key is the stored key of the state after both", async () => {
    const [one, two] = await contractsFor("v9", 2);
    const expected = await contractScenario({
      ledger: "v9",
      blocks: [
        [{ kind: "deploy", contract: one! }, { kind: "deploy", contract: two! }],
        [
          { kind: "call", contract: one!, tail: setState(1) },
          { kind: "call", contract: one!, tail: setState(2) },
        ],
      ],
    });
    // The two calls leave different states: the state after both is the second call's.
    const reference = (height: number) => expected.scenario.heights[height]?.contracts.get(hex(one!.address))?.state;
    expect(Buffer.from(reference(2)!).toString("hex")).not.toBe(Buffer.from(reference(1)!).toString("hex"));

    const kept = new Map<bigint, StateMessage[]>();
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: FULL_CORE, user: [statesRecorder(kept)] });
    // Each stored key rebuilds into the reference replay's state after its block.
    expect(await stateProblems(db, ran.status, expected)).toEqual([]);
    // Addresses as `0x` hex, keys as bare hex.
    const rows = await stateRows(db);

    // Block 2: one message for the contract, carrying the key of its one stored row.
    const atTwo = kept.get(2n)?.filter((message) => message.address === hex(one!.address));
    expect(atTwo).toHaveLength(1);
    expect(rows.get(2n)).toHaveLength(1);
    expect(atTwo?.[0]?.stateKey).toBe(`0x${rows.get(2n)?.[0]?.stateKey}`);
    // Every block's messages are its stored rows, in the same order.
    for (const height of [1n, 2n]) {
      expect(kept.get(height)?.map((message) => [message.address, message.stateKey])).toEqual(
        rows.get(height)?.map((row) => [row.address, `0x${row.stateKey}`]),
      );
    }
  }, PATIENCE_MS * 2);
});
