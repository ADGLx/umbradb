import { describe, expect } from "vitest";
import { z } from "zod";
import { LedgerEras } from "../../src/backbone/core-block-commit/ledger-eras.js";
import { CORE_CONTRACT_STATES } from "../../src/backbone/core-contract-states/core-contract-states.js";
import { ContractStateReader } from "../../src/backbone/core-contract-states/read.js";
import { stateAt } from "../../src/backbone/core-ledger-state/sql.js";
import type { ReadHandle } from "../../src/db/api.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { PROCESS_BACKENDS } from "../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../tape/real/real-tapes.js";
import { committed, ingest } from "./ingest-harness.js";
import { cappedAt, LEDGER_CORE } from "./ledger-restart.js";
import { tapeSettings } from "./refcount-tapes.js";

/**
 * The runtime versions stored where they change, on recorded tapes with a runtime upgrade (`UMBRADB_TAPES`; skipped by
 * name without it), replayed from genesis with the ledger's core modules and `core-contract-states` on PostgreSQL and
 * on PGlite:
 * - `core_block_commit.runtimes` holds a row at 0 and at each height whose spec version or ledger version differs from
 *   the height before's, and none elsewhere;
 * - the ledger eras, the ledger state's read (`stateAt`) and the contract state's read (`ContractStateReader.locate`)
 *   give at h − 1, h and h + 1 of each change the ledger an earlier build stored in every `blocks` row: the versions
 *   below are that build's `core_block_commit.blocks` after the same replay, where they change. The contract read's
 *   state is the contract's last at or below the height asked: below the upgrade one of ledger 8's, from it on the
 *   state the conversion wrote;
 * - above the committed height the eras know no ledger and the ledger state's read fails.
 *
 * The reads run at the last height's `on-after-db-write`, through that height's read handle.
 */

/** A replay of up to 2,001 heights on a loaded machine. */
const REPLAY_MS = 3_600_000;

/** What an earlier build stored, for each tape: its versions where they change, and the contract read's expectations. */
const EXPECTED = {
  "preview-0-2000-v8-v9": {
    runtimes: [
      { height: 0n, spec: 1_000_000, ledger: "v8" },
      { height: 557n, spec: 1_000_300, ledger: "v8" },
      { height: 1572n, spec: 2_001_100, ledger: "v9" },
    ],
    contracts: [] as Contract[],
  },
  "devnet-v8-v9-0-235": {
    runtimes: [
      { height: 0n, spec: 1_000_000, ledger: "v8" },
      { height: 103n, spec: 2_001_000, ledger: "v9-rc5" },
    ],
    // The contract deployed at 11, under ledger 8: at 102 its last state is one of ledger 8's, below the upgrade; at
    // 103 and 104 the state the conversion at 103 wrote for every contract (104 holds no transaction).
    contracts: [
      {
        address: "dd76bcd08403b3a9af64485b1f3960437e7c5872c269d6d06d32b2f298d71577",
        at: [
          { height: 102n, ledger: "v8", state: "below 103" },
          { height: 103n, ledger: "v9-rc5", state: "103" },
          { height: 104n, ledger: "v9-rc5", state: "103" },
        ],
      },
    ] as Contract[],
  },
} as const;

type TapeName = keyof typeof EXPECTED;

/** A contract, and what its state's read gives at each height asked: the ledger, and the state's height. */
interface Contract {
  readonly address: string;
  readonly at: readonly { readonly height: bigint; readonly ledger: string; readonly state: string }[];
}

/** What the reads at the last height gave. */
interface Read {
  readonly runtimes: { readonly height: bigint; readonly spec: number; readonly ledger: string }[];
  readonly eras: Record<string, string | null>;
  readonly states: Record<string, string>;
  readonly contracts: Record<string, string>;
  readonly above: { readonly era: string | null; readonly state: string };
}

/** A user module that runs the reads at `last`'s `on-after-db-write`, through its read handle. */
function reading(last: bigint, changes: readonly bigint[], contracts: readonly Contract[], into: { read?: Read }): ModuleDeclaration {
  return {
    id: "runtimes-read",
    version: "1.0.0",
    requires: ["blocks", "ledger-state", "contract-states"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-after-db-write"(_p, b, read: ReadHandle) {
        if (b.height !== last) return;
        const runtimes = (
          await read.query("SELECT height, spec_version, ledger_version FROM core_block_commit.runtimes ORDER BY height")
        ).map((row) => ({ height: BigInt(row.height as bigint), spec: Number(row.spec_version), ledger: row.ledger_version as string }));
        const eraRead = await LedgerEras.read(read);
        const eras: Record<string, string | null> = {};
        const states: Record<string, string> = {};
        for (const change of changes) {
          for (const height of [change - 1n, change, change + 1n]) {
            if (height < 0n) continue;
            eras[String(height)] = eraRead.ledgerAt(height) ?? null;
            states[String(height)] = (await stateAt(read, height)).ledger;
          }
        }
        const reader = new ContractStateReader();
        const found: Record<string, string> = {};
        for (const contract of contracts) {
          for (const asked of contract.at) {
            const ref = await reader.locate(read, Uint8Array.from(Buffer.from(contract.address, "hex")), asked.height);
            // A state below the change is named by the change's height: which earlier block last touched it is not
            // what is checked.
            const below = asked.state.startsWith("below ") ? BigInt(asked.state.slice("below ".length)) : null;
            const state = ref === null ? "none" : below !== null && ref.height < below ? asked.state : String(ref.height);
            found[`${contract.address}@${asked.height}`] = ref === null ? "none" : `${ref.ledger} ${state}`;
          }
        }
        const state = await stateAt(read, last + 1n).then(
          (stored) => `read ${stored.ledger}`,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
        into.read = { runtimes, eras, states, contracts: found, above: { era: eraRead.ledgerAt(last + 1n) ?? null, state } };
      },
    },
  };
}

/** Replays `found` to its end on each backend, one after the other, and checks the reads against {@link EXPECTED}. */
function runtimesTapeTest(name: TapeName): void {
  tapeTest(
    name,
    `on ${name}, PostgreSQL and PGlite: runtimes rows where the versions change; the eras, the ledger state's and the contract state's reads give the earlier build's ledger around each change; above the cursor none`,
    async (found: FoundTape) => {
      const last = BigInt(found.tape.to);
      const expected = EXPECTED[name];
      const changes = expected.runtimes.slice(1).map((row) => row.height);
      for (const backend of PROCESS_BACKENDS) {
        await backend.start();
        try {
          const into: { read?: Read } = {};
          const db = await backend.database();
          const process = await ingest(db, cappedAt(found.read().records, last), {
            start: 0n,
            stop: last,
            core: [...LEDGER_CORE, CORE_CONTRACT_STATES],
            user: [reading(last, changes, expected.contracts, into)],
            settings: tapeSettings(found),
          });
          try {
            await committed(process, last, REPLAY_MS);
          } finally {
            await process.close();
          }
          const read = into.read;
          if (read === undefined) throw new Error(`${backend.name}: the reads at ${last} did not run`);
          expect(read.runtimes, backend.name).toEqual(expected.runtimes);
          const ledgerAt = (height: bigint): string => {
            const row = expected.runtimes.filter((runtime) => runtime.height <= height).at(-1);
            if (row === undefined) throw new Error(`no expected runtime at ${height}`);
            return row.ledger;
          };
          const around = changes.flatMap((change) => [change - 1n, change, change + 1n]);
          expect(read.eras, backend.name).toEqual(Object.fromEntries(around.map((height) => [String(height), ledgerAt(height)])));
          expect(read.states, backend.name).toEqual(Object.fromEntries(around.map((height) => [String(height), ledgerAt(height)])));
          expect(read.contracts, backend.name).toEqual(
            Object.fromEntries(
              expected.contracts.flatMap((contract) =>
                contract.at.map((asked) => [`${contract.address}@${asked.height}`, `${asked.ledger} ${asked.state}`]),
              ),
            ),
          );
          expect(read.above, backend.name).toEqual({ era: null, state: `core_ledger_state.states holds no state after block ${last + 1n}` });
        } finally {
          await backend.stop();
        }
      }
    },
    { timeoutMs: 2 * REPLAY_MS },
  );
}

describe("the runtime versions on tapes with an upgrade (UMBRADB_TAPES)", () => {
  runtimesTapeTest("preview-0-2000-v8-v9");
  runtimesTapeTest("devnet-v8-v9-0-235");
});
