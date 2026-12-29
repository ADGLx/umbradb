import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { closeContractStateReaders, ContractStateReader, readContractState } from "../../src/backbone/core-contract-states/read.js";
import { defineModule, type ModuleDeclaration } from "../../src/modules/declaration.js";
import { spawnChild } from "../child-processes.js";
import { processBackend } from "../runner/process-backends.js";
import { contractScenario, contractsFor, FULL_CORE, runRange, setState } from "./contract-data-checks.js";
import { emptyState } from "./contract-state-fixture.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * The worker thread a `ContractStateReader` joins its states in: what ends it, and that ending it loses no read.
 * `umbradb run`'s own exit after a state was read is `../cli/run-exit.test.ts`.
 */

/** The threads that were asked for a state, in the order first asked. */
let threads: Set<Worker>;
beforeEach(() => {
  threads = new Set();
  const post = Worker.prototype.postMessage;
  vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, message: unknown, transfer) {
    if (typeof message === "object" && message !== null && "nodes" in message) threads.add(this);
    return post.call(this, message, transfer);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeContractStateReaders();
});
/** Whether each thread runs: an ended one has the id −1. */
const running = (): boolean[] => [...threads].map((thread) => thread.threadId !== -1);

describe("a contract-state reader's thread", () => {
  it("close gives the states asked before it, and a state asked while it closes comes from a new thread", async () => {
    const { ref, handle, bytes } = emptyState();
    const reader = new ContractStateReader({ cacheBytes: 0 });
    const before = [reader.load(handle, ref), reader.load(handle, ref)];
    await vi.waitFor(() => expect(threads.size).toBe(1));
    const closed = reader.close();
    const during = reader.load(handle, ref);
    expect(await Promise.all([...before, during])).toEqual([bytes, bytes, bytes]);
    await closed;
    expect(running()).toEqual([false, true]);
    // Closing again is harmless, also with no thread.
    await Promise.all([reader.close(), reader.close()]);
    await reader.close();
    await new ContractStateReader().close();
    expect(running()).toEqual([false, false]);
  });

  it("closeContractStateReaders ends every reader's thread, and each reader reads again after", async () => {
    const { ref, handle, bytes } = emptyState();
    const readers = [new ContractStateReader({ cacheBytes: 0 }), new ContractStateReader({ cacheBytes: 0 })];
    const read = () => Promise.all(readers.map((reader) => reader.load(handle, ref)));
    expect(await read()).toEqual([bytes, bytes]);
    expect(running()).toEqual([true, true]);
    await closeContractStateReaders();
    expect(running()).toEqual([false, false]);
    expect(await read()).toEqual([bytes, bytes]);
    expect(running()).toEqual([false, false, true, true]);
  });

  it("keeps a program running until the state is given, and no longer, when nothing closes it", async () => {
    const child = spawnChild(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./contract-state-thread.child.ts", import.meta.url))], {
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 30_000,
    });
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await once(child, "close");
    expect({ out, code: child.exitCode, signal: child.signalCode }).toEqual({ out: "read\n", code: 0, signal: null });
  });
});

describe("a process that stops (PGlite 0.5.10)", () => {
  const backend = processBackend("pglite");
  beforeAll(() => backend.start());
  afterAll(() => backend.stop());

  /** A user module that reads the state of `address` through the program's shared reader at `last`. */
  const reading = (last: bigint, address: Uint8Array, got: Uint8Array[]): ModuleDeclaration =>
    defineModule({
      id: "test-state-read",
      version: "1.0.0",
      requires: ["blocks", "contract-states", "ledger-state"],
      provides: [],
      startsMidChain: true,
      configSchema: z.object({}),
      migrations: [],
      points: {
        async "on-after-db-write"(_p, b, read) {
          if (b.height === last) got.push((await readContractState(read, address))!.bytes);
        },
      },
    }) as ModuleDeclaration;

  it("ends the shared reader's thread, and the next process of the program reads through a new one", { timeout: PATIENCE_MS * 2 }, async () => {
    const got: Uint8Array[] = [];
    for (let run = 1; run <= 2; run++) {
      const [contract] = await contractsFor("v9", 1);
      // Another state each time, so that the second is not one the reader kept.
      const blocks = [[{ kind: "deploy" as const, contract: contract! }], [{ kind: "call" as const, contract: contract!, tail: setState(run) }]];
      const { scenario } = await contractScenario({ ledger: "v9", blocks });
      const { status, halt } = await runRange(await backend.database(), scenario.records, scenario.head, {
        core: FULL_CORE,
        user: [reading(scenario.head, contract!.address, got)],
      });
      expect(status.cursor, halt).toBe(scenario.head);
      expect(got).toHaveLength(run);
    }
    expect(running()).toEqual([false, false]);
  });
});
