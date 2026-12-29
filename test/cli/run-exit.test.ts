import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_LEDGER_PARAMETERS } from "../../src/backbone/core-ledger-parameters/core-ledger-parameters.js";
import { EXIT } from "../../src/cli/command.js";
import { MOD_CHAIN } from "../../src/features/mod-chain/mod-chain.js";
import { MOD_CONTRACTS } from "../../src/features/mod-contracts/mod-contracts.js";
import { TapeNode } from "../../tools/tape/index.js";
import { type ContractScenario, contractScenario, contractsFor, FULL_CORE, setState } from "../backbone/contract-data-checks.js";
import { genesisOf } from "../backbone/ingest-harness.js";
import { core, entryOf } from "../runner/process-build.js";
import { cursorIn, processBackend } from "../runner/process-backends.js";
import { freePort } from "../runner/process-harness.js";
import { REPOSITORY } from "./cli-fixtures.js";
import { exitWithin, runInChild } from "./run-fixtures.js";

/**
 * `umbradb run` ends by itself after SIGTERM once it served a contract's state. A state is read in a worker thread that
 * starts with the first one asked for, and a thread left behind kept the stopped process alive until a second signal.
 *
 * The command runs from its sources in a child process (`./run-exit.child.ts`), over a tape node serving a contract's deploy and a
 * call (PGlite 0.5.10), with the modules whose routes read a state: `mod-contracts`, which has a reader of its own, and
 * `mod-chain`, which uses the program's shared one.
 */

const CHILD = join(REPOSITORY, "test", "cli", "run-exit.child.ts");
/** How long the child may take to reach the head on a loaded machine. */
const PATIENCE_MS = Number(process.env.UMBRADB_TEST_PATIENCE_MS ?? 240_000);
/** How long it may take to end after its signal: about a second on a quiet machine, and never with a thread left. */
const EXIT_MS = 20_000;

const backend = processBackend("pglite");
let dir: string;
let expected: ContractScenario;
let address: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "umbradb-run-exit-"));
  const [contract] = await contractsFor("v9", 1);
  expected = await contractScenario({ ledger: "v9", blocks: [[{ kind: "deploy", contract: contract! }], [{ kind: "call", contract: contract!, tail: setState(1) }]] });
  address = `0x${Buffer.from(contract!.address).toString("hex")}`;
  await backend.start();
}, 120_000);

afterAll(async () => {
  await backend.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("umbradb run ends after SIGTERM (PGlite 0.5.10)", () => {
  it.each([
    ["contracts-state", () => `/contracts/state?format=json&address=${address}`],
    ["chain-blocks", () => "/chain/blocks?from=1&to=2&include=contracts"],
  ])("once it answered %s with a contract's state", { timeout: PATIENCE_MS * 2 }, async (name, path) => {
    const { records, head } = expected.scenario;
    const tape = await TapeNode.start({ records });
    const db = await backend.database();
    const api = `127.0.0.1:${await freePort()}`;
    const modules = [...FULL_CORE, CORE_LEDGER_PARAMETERS, MOD_CHAIN, MOD_CONTRACTS];
    const extra = { node: tape.url, genesisHash: genesisOf(records), listen: { api, admin: "127.0.0.1:0" } };
    const entries = [core(db.setting, 0, { extra }), ...modules.map((module) => entryOf(module, 0))];
    const file = join(dir, `${name}.config.mjs`);
    writeFileSync(file, `export default ${JSON.stringify({ entries })};\n`);
    const run = runInChild({ cli: CHILD, dir: REPOSITORY }, ["--config", file], REPOSITORY, ["--import", "tsx"]);
    try {
      const deadline = Date.now() + PATIENCE_MS;
      const get = (route: string) => fetch(`http://${api}${route}`).then((answer) => answer.text(), () => "");
      while (!(await get("/chain/head")).includes(`"height":"${head}"`)) {
        const over = run.child.exitCode !== null || /startup refused|processing halted/.test(run.stderr()) || Date.now() > deadline;
        if (over) throw new Error(`the head was not reached:\n${run.stderr()}`);
        await sleep(50);
      }
      // The state itself was given: the thread that joins it ran.
      const state = expected.scenario.heights[Number(head)]?.contracts.get(address)?.state;
      expect(await get(path())).toContain(Buffer.from(state!).toString("hex"));
      run.child.kill("SIGTERM");
      expect(await exitWithin(run, EXIT_MS)).toBe(EXIT.ok);
      expect(run.stderr()).toMatch(/^processing stopped \(signal: SIGTERM\)/m);
      expect(run.stderr()).not.toMatch(/^close: /m);
    } finally {
      run.child.kill("SIGKILL");
      await tape.close();
    }
    expect(await cursorIn(db)).toBe(Number(head));
  });
});
