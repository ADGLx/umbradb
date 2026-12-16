import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_CONTRACT_LOGS_FULL } from "../../src/backbone/core-contract-logs-full/core-contract-logs-full.js";
import { CORE_CONTRACT_STATES } from "../../src/backbone/core-contract-states/core-contract-states.js";
import type { TapeRecord } from "../../tools/tape/index.js";
import { cellValue } from "../ledger/adapter-fixtures.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../tape/real/real-tapes.js";
import {
  a109Scenario,
  a110Range,
  bigCell,
  contractScenario,
  contractsFor,
  dataOf,
  decodedLog,
  TRANSCRIPT_CORE,
  transcriptProblems,
  FULL_CORE,
  linesBetween,
  LOG_STATE,
  logLines,
  logProblems,
  mixedPartialScenario,
  numberingScenario,
  runRange,
  setState,
  stateLogScenario,
  stateProblems,
  stateRows,
  unresolvedLines,
  wrapper,
} from "./contract-data-checks.js";
import { ingest, PATIENCE_MS, until } from "./ingest-harness.js";
import { heldNodeProblems } from "./ledger-storage-checks.js";
import { cappedAt, LEDGER_CORE } from "./ledger-restart.js";

/**
 * The contract-data modules through the real process, on PostgreSQL 18 and PGlite 0.5.10. `startProcess` runs with
 * UmbraDB's backbone over the node source, against a tape node serving the synthetic scenarios of
 * `./contract-data-checks.ts`: real ledger transactions deploying fixture contracts and calling them with the
 * transcripts the scenario writes. The ledger runs in its worker thread for `core-ledger-state`. Each scenario's
 * expectations are written from its own specification.
 *
 * - Two calls of one contract in one block give one `core_contract_states` row, with the state after both. At the
 *   v8 → v9 upgrade's F every contract gets a row with its converted keys. Every key loads from the stored nodes.
 * - `core-contract-logs-full` with `core-ledger-state` (`FULL_CORE`) stores the logs of applied segments, a successful
 *   fallible segment's too, and none of a fallible segment that failed. It stores none on ledger v8.
 * - A range of literal logs gives identical `contract_logs.logs` with and without `core-ledger-state` (the
 *   transcripts, `TRANSCRIPT_CORE`), on both backends. The range holds well-formed wrappers, malformed ones (stored as
 *   version-0 `Misc` logs), oversized ones (stored as none), a successful fallible segment's, and a chain-failed
 *   transaction's (none); the transcripts give no unresolved site there.
 * - From the transcripts, a log of a value read from the contract's state is an unresolved site `not-a-literal`, with
 *   its place, and the block commits; with `core-ledger-state` it is a log. A partial success's fallible sites are
 *   taken as failed (nothing), and its guaranteed logs are the ledger's rows. Logs and unresolved sites share one
 *   numbering, so a block's logs keep the ledger's numbers wherever the two sources match site for site (not after an
 *   applied fallible segment of a partial success, nor after a skipped `conditional` site).
 *
 * On the recorded devnet tape (`UMBRADB_TAPES`; skipped by name without it): every contract deployed, called or
 * maintained has its row at that height, every contract deployed on v8 has its row at F (103), and the transcripts
 * store what `vm-logs` store over the whole range.
 */

const describeBackends = describe.each(PROCESS_BACKENDS);

describeBackends("contract data through the process on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("two calls of one contract in one block give one core_contract_states row, with the state after both; each key loads from the stored nodes", async () => {
    const [one, two] = await contractsFor("v9", 2);
    const expected = await contractScenario({
      ledger: "v9",
      blocks: [
        [{ kind: "deploy", contract: one! }, { kind: "deploy", contract: two! }],
        [
          { kind: "call", contract: one!, tail: setState(1) },
          { kind: "call", contract: one!, tail: setState(2) },
        ],
        [{ kind: "call", contract: two!, logs: [cellValue(Uint8Array.of(5))] }],
      ],
    });
    // The state after both calls is the second's, not the first's (the reference replay's).
    const reference = (height: number) => expected.scenario.heights[height]?.contracts.get(`0x${Buffer.from(one!.address).toString("hex")}`)?.state;
    expect(Buffer.from(reference(2)!).toString("hex")).not.toBe(Buffer.from(reference(1)!).toString("hex"));
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: FULL_CORE });
    expect(await stateProblems(db, ran.status, expected)).toEqual([]);
    expect((await stateRows(db)).get(2n)).toHaveLength(1);
    expect(await heldNodeProblems(db)).toEqual([]);
  }, PATIENCE_MS * 2);

  it("at the v8 → v9 upgrade's F every contract gets a row with its converted keys; v8 logs are not stored, v9 ones are, with and without core-ledger-state alike", async () => {
    const [one, two] = await contractsFor("v8", 2);
    const logged = [cellValue(Uint8Array.of(7)), wrapper(1, 5, cellValue(Uint8Array.of(4)))];
    // A v9 call of a contract deployed on v8 (two, at 5): the scenario holds the process to the reference replay only.
    const expected = await contractScenario({
      ledger: "v8",
      upgradeAt: 4,
      rootsOnly: true,
      blocks: [
        [{ kind: "deploy", contract: one! }],
        [{ kind: "call", contract: one!, logs: logged, tail: LOG_STATE }],
        [{ kind: "deploy", contract: two! }],
        [],
        [{ kind: "call", contract: two!, logs: logged }],
      ],
    });
    // Deployed at 1 and at U (3); at F (4) both get a row.
    expect([...expected.states.keys()]).toEqual([1n, 2n, 3n, 4n, 5n]);
    expect(expected.states.get(4n)).toHaveLength(2);
    expect(linesBetween(expected.logs, 0n, 3n)).toEqual([]);
    expect(linesBetween(expected.logs, 5n, 5n)).toHaveLength(2);
    const db = await backend.database();
    const full = await runRange(db, expected.scenario.records, expected.scenario.head, { core: FULL_CORE });
    expect(await stateProblems(db, full.status, expected)).toEqual([]);
    expect(await logProblems(db, full.status, expected)).toEqual([]);
    const transcripts = await backend.database();
    const ran = await runRange(transcripts, expected.scenario.records, expected.scenario.head, { core: TRANSCRIPT_CORE });
    expect(await logProblems(transcripts, ran.status, expected)).toEqual([]);
  }, PATIENCE_MS * 3);

  it("core-contract-logs-full stores the logs of applied segments, a successful fallible segment's among them, and none of a failed fallible segment", async () => {
    const expected = await a109Scenario();
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: FULL_CORE });
    expect(await logProblems(db, ran.status, expected)).toEqual([]);
    // The failed segment's log is in no row; the successful one's is.
    const data = (await logLines(db)).map((line) => line.split(" ")[8]);
    expect(data).not.toContain(dataOf(cellValue(Uint8Array.of(8))));
    expect(data).toContain(dataOf(wrapper(2, 0, cellValue(Uint8Array.of(1)))));
    expect(await logLines(db)).toHaveLength(3);
  }, PATIENCE_MS * 2);

  it("from the transcripts, a log of a value read from the contract's state is an unresolved site (not-a-literal) with its place, and the block commits; with core-ledger-state it is a log", async () => {
    const expected = await stateLogScenario();
    // At 3 the state's log is transaction 1's log op 3 (after its literal's push and log, the state's dup), number 2.
    const [contract] = expected.contracts;
    expect(expected.unresolved).toEqual([`3 1 2 ${Buffer.from(contract!.address).toString("hex")} ${Buffer.from("emit").toString("hex")} not-a-literal 1 false 0 3`]);
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: TRANSCRIPT_CORE });
    expect(await transcriptProblems(db, ran.status, expected)).toEqual([]);
    // Every log but the state's is the ledger's row.
    expect(expected.logs.filter((line) => !expected.transcriptLogs.includes(line)).map((line) => line.split(" ").slice(0, 3).join(" "))).toEqual(["3 1 2"]);
    // With core-ledger-state the state's log at 3 is stored (a version-0 Misc log of the state, an empty array) and the rows after it.
    const full = await backend.database();
    const stored = await runRange(full, expected.scenario.records, expected.scenario.head, { core: FULL_CORE });
    expect(await logProblems(full, stored.status, expected)).toEqual([]);
    expect(linesBetween(await logLines(full), 3n, 3n).map((line) => line.split(" ").slice(6, 9).join(" "))).toContain(
      `0 Misc ${dataOf({ tag: "array", content: [] })}`,
    );
    expect(await unresolvedLines(full)).toEqual([]);
  }, PATIENCE_MS * 3);

  it("from the transcripts, a partially successful transaction's fallible logs are taken as failed (no row, no unresolved site); its guaranteed logs are the ledger's rows", async () => {
    const expected = await a109Scenario();
    expect(expected.unresolved).toEqual([]);
    expect(expected.transcriptLogs).toEqual(expected.logs);
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: TRANSCRIPT_CORE });
    expect(await transcriptProblems(db, ran.status, expected)).toEqual([]);
  }, PATIENCE_MS * 2);

  it("from the transcripts, a log keeps the ledger's number where the sites match: a failed fallible site takes none, an unresolved site takes its own", async () => {
    const expected = await numberingScenario();
    const numbers = (lines: readonly string[], height: string) =>
      lines.filter((line) => line.startsWith(`${height} `)).map((line) => line.split(" ").slice(1, 3).join(":"));
    expect(numbers(expected.logs, "2")).toEqual(["0:0", "1:1"]);
    expect(numbers(expected.transcriptLogs, "2")).toEqual(["0:0", "1:1"]);
    expect(numbers(expected.unresolved, "2")).toEqual([]);
    expect(linesBetween(expected.transcriptLogs, 3n, 4n)).toEqual(linesBetween(expected.logs, 3n, 4n).filter((line) => !line.startsWith("3 0 1 ")));
    expect(numbers(expected.unresolved, "3")).toEqual(["0:1"]);
    const transcripts = await backend.database();
    const ran = await runRange(transcripts, expected.scenario.records, expected.scenario.head, { core: TRANSCRIPT_CORE });
    expect(await transcriptProblems(transcripts, ran.status, expected)).toEqual([]);
    const full = await backend.database();
    const stored = await runRange(full, expected.scenario.records, expected.scenario.head, { core: FULL_CORE });
    expect(await logProblems(full, stored.status, expected)).toEqual([]);
    expect(linesBetween(await logLines(transcripts), 2n, 2n)).toEqual(linesBetween(await logLines(full), 2n, 2n));
    expect(linesBetween(await logLines(transcripts), 4n, 4n)).toEqual(linesBetween(await logLines(full), 4n, 4n));
  }, PATIENCE_MS * 4);

  it("without core-ledger-state, a database starting above 0 on PostgreSQL starts with the development opt-in off and reads the transcripts from its start", async (context) => {
    if (backend.kind !== "postgres") return context.skip(); // PGlite needs the opt-in whatever the modules.
    const expected = await stateLogScenario();
    const S = 1n; // above 0; the synthetic tapes serve a process from 1 (`./ingest-harness.ts`)
    const db = await backend.database();
    const run = await ingest(db, expected.scenario.records, { start: S, core: TRANSCRIPT_CORE, settings: { developmentOptIn: false } });
    try {
      await until(run, () => run.handle.status().cursor === expected.scenario.head || ["halted", "refused", "stopped"].includes(run.handle.status().state), "the head or a stop", PATIENCE_MS);
      expect(run.handle.status()).toMatchObject({ cursor: expected.scenario.head, reason: null });
    } finally {
      await run.close();
    }
    const from = (lines: readonly string[]) => lines.filter((line) => BigInt(line.split(" ")[0] as string) >= S);
    expect(await logLines(db)).toEqual(from(expected.transcriptLogs));
    expect(await unresolvedLines(db)).toEqual(from(expected.unresolved));
    expect(from(expected.unresolved)).toHaveLength(1);
  }, PATIENCE_MS * 2);

  it("a partial success with one fallible segment applied and one failed: vm-logs keeps the applied one's log, the transcripts keep neither, and the later transaction's number differs", async () => {
    const expected = await mixedPartialScenario();
    // `log_index` and the data of each row at 2: A, B, D with core-ledger-state; A, D from the transcripts.
    const [a, b, d] = [0xa, 0xb, 0xd].map((byte) => dataOf(cellValue(Uint8Array.of(byte))));
    const rows = (lines: readonly string[]) => linesBetween(lines, 2n, 2n).map((line) => { const f = line.split(" "); return `${f[1]}:${f[2]}:${f[8]}`; });
    const ledger = [`0:0:${a}`, `0:1:${b}`, `1:2:${d}`];
    const transcript = [`0:0:${a}`, `1:1:${d}`];
    expect(rows(expected.logs)).toEqual(ledger);
    expect(rows(expected.transcriptLogs)).toEqual(transcript);
    expect(expected.unresolved).toEqual([]);
    const full = await backend.database();
    const stored = await runRange(full, expected.scenario.records, expected.scenario.head, { core: FULL_CORE });
    expect(await logProblems(full, stored.status, expected)).toEqual([]);
    expect(rows(await logLines(full))).toEqual(ledger);
    expect(await unresolvedLines(full)).toEqual([]);
    const transcripts = await backend.database();
    const ran = await runRange(transcripts, expected.scenario.records, expected.scenario.head, { core: TRANSCRIPT_CORE });
    expect(await transcriptProblems(transcripts, ran.status, expected)).toEqual([]);
    expect(rows(await logLines(transcripts))).toEqual(transcript);
  }, PATIENCE_MS * 4);
});

describe("core-contract-logs-full stores identical contract_logs.logs with and without core-ledger-state, on both backends", () => {
  it("a range of literal logs gives identical contract_logs.logs from vm-logs and from the transcripts, on PostgreSQL 18 and PGlite, each the range's expected rows [[contract-logs.transcripts-equal-ledger]]", async () => {
    const expected = await a110Range();
    // The range holds what the criterion names: malformed wrappers stored as version-0 Misc logs, oversized logs none.
    expect(expected.logs.filter((line) => line.split(" ").slice(6, 8).join(" ") === "0 Misc").length).toBeGreaterThanOrEqual(4);
    expect(decodedLog(bigCell(1, 1_100))).toBeNull();
    expect(decodedLog(wrapper(1, 4, bigCell(2, 2_000)))).toBeNull();
    const tables: string[][] = [];
    for (const backend of PROCESS_BACKENDS) {
      await backend.start();
      try {
        for (const core of [FULL_CORE, TRANSCRIPT_CORE]) {
          const db = await backend.database();
          const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core });
          expect(await logProblems(db, ran.status, expected), `${backend.name}, ${core.at(-1)?.id}`).toEqual([]);
          expect(await unresolvedLines(db), `${backend.name}, ${core.at(-1)?.id}`).toEqual([]);
          tables.push(await logLines(db));
        }
      } finally {
        await backend.stop();
      }
    }
    expect(tables).toHaveLength(4);
    for (const table of tables) expect(table).toEqual(tables[0]);
    expect(tables[0]).toEqual(expected.logs);
  }, PATIENCE_MS * 6);
});

describe("contract data on the recorded devnet (skipped by name without its tape)", () => {
  const backend = PROCESS_BACKENDS.find((candidate) => candidate.kind === "pglite") as ProcessBackend;
  const REPLAY_MS = 3_600_000;
  const settingsOf = (found: FoundTape): Readonly<Record<string, unknown>> => ({
    network: "custom",
    genesisHash: (found.tape.notes as { genesis: { hash: string } }).genesis.hash,
    // v9 as the devnet's node (2.1.0-rc.4, runtime 2_001_000) built it.
    ledgerTable: { rows: [{ specVersionMin: 1_000_000, specVersionMax: 1_999_999, ledger: "v8" }, { specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9-rc5" }] },
  });

  /**
   * The contracts the chain's events name deployed, called or maintained, by height (`0x` hex of the 32-byte address).
   * Every such event is in `contract_actions`: none is left in `other_events`.
   */
  async function touchedByEvents(db: { query(sql: string): Promise<Record<string, unknown>[]> }): Promise<Map<bigint, Set<string>>> {
    const [left] = await db.query(
      `SELECT count(*)::int AS n FROM core_chain_events.other_events
       WHERE pallet = 'Midnight' AND name IN ('ContractDeploy', 'ContractCall', 'ContractMaintain')`,
    );
    expect(left?.n).toBe(0);
    const rows = await db.query(
      `SELECT height::text AS h, encode(contract_address, 'hex') AS a FROM core_chain_events.contract_actions
       ORDER BY height, event_index`,
    );
    const touched = new Map<bigint, Set<string>>();
    for (const row of rows) {
      const address = `0x${row.a as string}`;
      const height = BigInt(row.h as string);
      touched.set(height, new Set([...(touched.get(height) ?? []), address]));
    }
    return touched;
  }

  tapeTest(
    "devnet-v8-v9-0-235",
    "on the devnet: every contract deployed, called or maintained has its row at that height, every contract deployed on v8 its row with converted keys at F (103), each key held and loading; the transcripts store what vm-logs store",
    async (found) => {
      const records: TapeRecord[] = cappedAt(found.read().records, 235n);
      await backend.start();
      try {
        const db = await backend.database();
        const full = await runRange(db, records, 235n, { core: FULL_CORE, settings: settingsOf(found), stop: 235n }, REPLAY_MS);
        expect(full.status).toMatchObject({ cursor: 235n, reason: null });
        const touched = await touchedByEvents(db);
        expect([...touched.keys()]).toEqual([11n, 16n, 23n, 121n, 125n, 131n]);
        const rows = await stateRows(db);
        const v8 = [...(touched.get(11n) as Set<string>)];
        const expected = new Map<bigint, string[]>([...touched].map(([height, set]) => [height, [...set].sort()]));
        expected.set(103n, v8.sort());
        expect(new Map([...rows].map(([height, list]) => [height, list.map((row) => row.address)]))).toEqual(expected);
        // Each key is held and every node a held key reaches is stored.
        const counts = new Map((await db.query("SELECT encode(node_key, 'hex') AS k, count FROM core_ledger_state.root_counts")).map((r) => [r.k as string, Number(r.count)]));
        for (const list of rows.values()) {
          for (const row of list) {
            expect(counts.get(row.stateKey) ?? 0).toBeGreaterThan(0);
            expect(counts.get(row.zswapKey) ?? 0).toBeGreaterThan(0);
          }
        }
        expect(await heldNodeProblems(db)).toEqual([]);
        // The converted keys at F are not the v8 keys of the state at U.
        const at = (height: bigint) => rows.get(height)?.find((row) => row.address === v8[0])?.stateKey;
        expect(at(103n)).not.toBe(at(23n));
        const fullLines = await logLines(db);
        // The tape's contracts log nothing (both sides store no row), so this equality cannot catch a write path that
        // loses every log on both sides: that needs a recorded tape whose range holds contract logs.
        const transcripts = await backend.database();
        const ran = await runRange(transcripts, records, 235n, { core: TRANSCRIPT_CORE, settings: settingsOf(found), stop: 235n }, REPLAY_MS);
        expect(ran.status).toMatchObject({ cursor: 235n, reason: null });
        expect(await logLines(transcripts)).toEqual(fullLines);
      } finally {
        await backend.stop();
      }
    },
    { timeoutMs: REPLAY_MS * 2 },
  );
});

// The three modules are core modules of the build, in their recorded order.
describe("core-contract-states and core-contract-logs-full as declared", () => {
  it("declare the requirements, the items they may use and give, and their mid-chain starts; core-contract-logs-full gives contract-logs and its ledger task's sites", () => {
    expect([CORE_CONTRACT_STATES, CORE_CONTRACT_LOGS_FULL].map((m) => [m.id, m.requires, m.mayUse ?? [], m.startsMidChain, m.developmentOnly === true])).toEqual([
      ["core-contract-states", ["ledger-state"], [], false, false],
      ["core-contract-logs-full", ["block-parsed"], ["vm-logs"], true, false],
    ]);
    expect(CORE_CONTRACT_STATES.provides).toEqual([
      { name: "contract-states", lifetimes: ["block", "table"], table: { schema: "core_contract_states", tables: ["states"], kind: "append-only" } },
    ]);
    // The unresolved sites' table, which only the transcript reading writes.
    const item = { name: "contract-logs", lifetimes: ["block", "table"], table: { schema: "contract_logs", tables: ["logs", "unresolved"], kind: "append-only" } };
    expect(CORE_CONTRACT_LOGS_FULL.migrations.map((migration) => migration.id)).toEqual(["001", "002", "003"]);
    // Its ledger task gives its block item contract-log-sites ("in a ledger task").
    expect(CORE_CONTRACT_LOGS_FULL.provides).toEqual([item, { name: "contract-log-sites", lifetimes: ["block"] }]);
    expect(CORE_CONTRACT_LOGS_FULL.ledgerTasks?.map((task) => [task.name, task.needsState])).toEqual([["contract-log-sites", false]]);
    expect(Object.keys(CORE_CONTRACT_LOGS_FULL.points).sort()).toEqual(["on-compute", "on-db-write"]);
    expect(Object.keys(CORE_CONTRACT_STATES.points).sort()).toEqual(["on-compute", "on-db-write"]);
    expect(LEDGER_CORE.map((m) => m.id)).not.toContain("core-contract-states");
  });
});
