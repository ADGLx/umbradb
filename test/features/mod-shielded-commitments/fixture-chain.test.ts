import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PROCESS_BACKENDS, type ProcessBackend } from "../../runner/process-backends.js";
import { FIXTURE_COUNTS, FIXTURE_HEAD, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { startChain } from "./chain-harness.js";

/**
 * The fixture chain of `mod-shielded`'s submodules (`../mod-shielded/fixture-chain.ts`), replayed through the process with
 * the ledger's core modules on PGlite: `core-ledger-state` stores the outputs and spends its comment lists, block by
 * block, with the output the contract owns stored without a ciphertext.
 */

const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") as ProcessBackend;
const hex = (bytes: unknown): string => Buffer.from(bytes as Uint8Array).toString("hex");

describe("the fixture chain", () => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  it("stores 15 outputs at the positions its comment lists, one without a ciphertext, and its three spends", async () => {
    const chain = await fixtureChain();
    const db = await backend.database();
    const run = await startChain(db, chain.scenario.records, [], {}, { stop: FIXTURE_HEAD });
    try {
      const until = Date.now() + 240_000;
      while (run.handle.status().cursor !== BigInt(FIXTURE_HEAD)) {
        if (Date.now() > until || (run.handle.status().ended !== null && run.handle.status().cursor !== BigInt(FIXTURE_HEAD))) {
          throw new Error(`the replay did not reach ${FIXTURE_HEAD}: ${run.lines.slice(-10).join(" | ")}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const outputs = await db.query(
        `SELECT height::int AS height, tree_index::int AS position, commitment, evidence, octet_length(ciphertext) AS bytes
         FROM core_ledger_state.zswap_outputs ORDER BY height, tx_index, event_index`,
      );
      expect(outputs.length).toBe(FIXTURE_COUNTS.outputs);
      const byBlock = (h: number): number[] => outputs.filter((o) => Number(o.height) === h).map((o) => Number(o.position));
      expect([1, 2, 3, 4, 5, 6, 7].map(byBlock)).toEqual([[0, 1, 2, 3, 4], [], [5, 6], [7, 8], [9, 10], [11, 12, 13], [14]]);
      expect(outputs.filter((o) => o.evidence !== "ciphertext").map((o) => [o.evidence, o.bytes, hex(o.commitment)])).toEqual([["none", null, chain.received.contract[0]]]);
      expect(outputs.filter((o) => o.evidence === "ciphertext").every((o) => Number(o.bytes) === 224)).toBe(true);
      // Which output is whose: every one but the contract's is a wallet's, by its commitment.
      const whose = outputs.map((o) => (chain.received.A.includes(hex(o.commitment)) ? "A" : chain.received.B.includes(hex(o.commitment)) ? "B" : "contract"));
      expect([whose.filter((w) => w === "A").length, whose.filter((w) => w === "B").length, whose.filter((w) => w === "contract").length]).toEqual([9, 5, 1]);
      const spends = await db.query("SELECT height::int AS height, nullifier FROM core_ledger_state.zswap_inputs ORDER BY height, tx_index, event_index");
      expect(spends.map((s) => [Number(s.height), hex(s.nullifier)])).toEqual(chain.spends.map((s) => [s.height, s.nullifier]));
      expect([spends.length, chain.spends.map((s) => s.wallet)]).toEqual([FIXTURE_COUNTS.spends, ["A", "B", "A"]]);
      const [state] = await db.query(`SELECT first_free::int AS size FROM core_ledger_state.zswap_tree WHERE height <= ${FIXTURE_HEAD} ORDER BY height DESC LIMIT 1`);
      expect(Number(state!.size)).toBe(FIXTURE_COUNTS.outputs);
    } finally {
      await run.close();
    }
  }, 600_000);
});
