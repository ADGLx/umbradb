import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { engineInputOf, handleOf, startUmbraDB, type UmbraDBHandle, type UmbraDBOptions } from "../../src/library/start-umbradb.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import { NETWORK_RULES, type NetworkRuleName } from "../../src/runner/resolve.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { freePort } from "../runner/process-harness.js";
import { startProcess } from "../runner/process-build.js";
import { libraryData } from "./library-fixtures.js";
import { CONTROL_SETTLES_MS, type Expected, listeningSockets, refusedProblems } from "./network-refusals.js";

/**
 * The network plan's refusals through `startUmbraDB` `[CI][NEG]`: a host's request at odds with the
 * addresses the configuration writes is refused at startup's configuration step — `started` rejects with
 * `network-address-conflict` (`both`, `no-address`, `unused`), the process ends `refused` by itself (`closed`
 * resolves), and nothing was opened: no listener (no listening socket in this process, the addresses involved still
 * free), no database (no PGlite directory, no schema on PostgreSQL). On PostgreSQL 18 (Docker) and a PGlite directory.
 * Each case's committed negative control starts the engine with the facade's exact input but the plan without that
 * rule (`networkRules`): the oracle then fails, for the rule's own reason. The oracle is `./network-refusals.ts`'s.
 * The plan's every row is in `test/runner/network-plan.test.ts`.
 */

/** The facade over the engine started with `options`' exact input but the network plan without `rule`. */
function startWithout(rule: NetworkRuleName, options: UmbraDBOptions): UmbraDBHandle {
  const { input } = engineInputOf(options);
  return handleOf(startProcess({ ...input, networkRules: NETWORK_RULES.filter((one) => one.name !== rule) }));
}

/** Runs the oracle on `startUmbraDB(options)` and, with `rule` removed, on its negative control. */
async function judged(
  backend: ProcessBackend,
  options: (db: ProcessDatabase) => UmbraDBOptions,
  expected: Expected,
  rule: NetworkRuleName,
): Promise<{ readonly problems: string[]; readonly control: string[] }> {
  const db = await backend.database();
  const sockets = listeningSockets();
  const handle = startUmbraDB(options(db));
  let problems: string[];
  try {
    problems = await refusedProblems(handle, db, expected, sockets);
  } finally {
    await handle.stop();
  }
  const other = await backend.database();
  const controlSockets = listeningSockets();
  const control = startWithout(rule, options(other));
  try {
    return { problems, control: await refusedProblems(control, other, expected, controlSockets, CONTROL_SETTLES_MS) };
  } finally {
    await control.stop();
    await control.closed;
  }
}

describe.each(PROCESS_BACKENDS)("the network plan's refusals through startUmbraDB on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("listen.api written and api: { port } in code is refused network-address-conflict (both); no port opened", async () => {
    const written = await freePort();
    const given = await freePort();
    const { problems, control } = await judged(
      backend,
      (db) => ({
        config: { data: libraryData(db.setting, [], { listen: { api: `127.0.0.1:${written}` } }) },
        source: new InMemoryBlockSource({ head: 3n }),
        network: { api: { port: given } },
      }),
      { code: "network-address-conflict", reason: "both", ports: [written, given] },
      "both",
    );
    expect(problems).toEqual([]);
    // Without the rule the address given in code wins: the process starts and listens there.
    expect(control).toEqual(expect.arrayContaining(["startup completed", `port ${given} is bound`]));
  }, 240_000);

  it("admin: true with no listen.admin written is refused network-address-conflict (no-address); no admin thread", async () => {
    const { problems, control } = await judged(
      backend,
      (db) => ({
        config: { data: libraryData(db.setting) },
        source: new InMemoryBlockSource({ head: 3n }),
        network: { admin: true },
      }),
      { code: "network-address-conflict", reason: "no-address", ports: [] },
      "no-address",
    );
    expect(problems).toEqual([]);
    expect(control).toContain("startup completed");
  }, 240_000);

  it("listen.api written and api not requested is refused network-address-conflict (unused)", async () => {
    const written = await freePort();
    const { problems, control } = await judged(
      backend,
      (db) => ({
        config: { data: libraryData(db.setting, [], { listen: { api: `127.0.0.1:${written}` } }) },
        source: new InMemoryBlockSource({ head: 3n }),
      }),
      { code: "network-address-conflict", reason: "unused", ports: [written] },
      "unused",
    );
    expect(problems).toEqual([]);
    expect(control).toContain("startup completed");
  }, 240_000);
});
