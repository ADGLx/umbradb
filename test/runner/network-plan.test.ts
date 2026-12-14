import { describe, expect, it } from "vitest";
import { coreEntry } from "../../src/config/entries.js";
import { UmbraError } from "../../src/db/errors.js";
import {
  NETWORK_RULES,
  type NetworkInput,
  type NetworkRequest,
  type NetworkRule,
  type PlannedNetwork,
  planNetwork,
  resolve,
} from "../../src/runner/resolve.js";
import { coreSettings } from "./process-build.js";

/**
 * The network plan (`planNetwork`, `src/runner/resolve.ts`) `[CI][NEG]`: a network request and the addresses the
 * process's `core` revision writes, combined into one plan; the command's `"configured"` request derived from the
 * written addresses and admin's default; a host's request judged by its rules (`network-address-conflict` with
 * `both`, `no-address`, `unused`). The negative control plans every row without one rule: exactly that rule's
 * refusals are gone, the plan of its rows following the same reading. The engine's and `startUmbraDB`'s cases are in
 * `test/library/network.test.ts`.
 */

const MEMORY = { kind: "pglite", memory: true } as const;

/** What a configuration with `extra` `core` settings resolves to, as the plan reads it. */
function input(extra: Readonly<Record<string, unknown>> = {}): NetworkInput {
  const data = { entries: [coreEntry({ start: 1, config: coreSettings(MEMORY as never, extra) as never })] };
  return resolve({ data, file: null, userModules: [] });
}

/** The plan of `planned`, which must not be refused. */
function planOf(planned: PlannedNetwork) {
  if (planned.refusal !== null) throw planned.refusal;
  return planned.plan;
}

/** The refusal of `planned`, which must be refused. */
function refusalOf(planned: PlannedNetwork): UmbraError {
  if (planned.refusal === null) throw new Error(`expected a refusal, planned ${JSON.stringify(planned.plan)}`);
  return planned.refusal;
}

describe("the command's plan (\"configured\"): the written addresses and admin's default", () => {
  it("listens at each written address, admin at 0.0.0.0:8081 when none is written", () => {
    expect(planOf(planNetwork(input(), "configured"))).toEqual({
      configured: true,
      api: { mode: "none" },
      admin: { mode: "listening", address: { host: "0.0.0.0", port: 8081, text: "0.0.0.0:8081" } },
    });
    const listen = { api: "127.0.0.1:7001", admin: "[::1]:7002" };
    expect(planOf(planNetwork(input({ listen }), "configured"))).toEqual({
      configured: true,
      api: { mode: "listening", address: { host: "127.0.0.1", port: 7001, text: "127.0.0.1:7001" } },
      admin: { mode: "listening", address: { host: "::1", port: 7002, text: "[::1]:7002" } },
    });
  });

  it("never refuses, whatever is written", () => {
    const listen = { api: "127.0.0.1:7001", admin: "127.0.0.1:7002" };
    expect(planNetwork(input({ listen }), "configured").refusal).toBeNull();
  });
});

describe("a host's request: what each form plans", () => {
  it("nothing asked: no listener, the handlers mounted", () => {
    for (const request of [{}, { api: false, admin: false }]) {
      expect(planOf(planNetwork(input(), request))).toEqual({
        configured: false,
        api: { mode: "mounted" },
        admin: { mode: "mounted" },
      });
    }
  });

  it("true listens at the written address; { host?, port } at the one given, 127.0.0.1 unless named, port 0 kept", () => {
    const written = input({ listen: { api: "127.0.0.1:7001", admin: "0.0.0.0:7002" } });
    expect(planOf(planNetwork(written, { api: true, admin: true }))).toEqual({
      configured: false,
      api: { mode: "listening", address: { host: "127.0.0.1", port: 7001, text: "127.0.0.1:7001" } },
      admin: { mode: "listening", address: { host: "0.0.0.0", port: 7002, text: "0.0.0.0:7002" } },
    });
    const given: NetworkRequest = { api: { port: 0 }, admin: { host: "::1", port: 9001 } };
    expect(planOf(planNetwork(input(), given))).toEqual({
      configured: false,
      api: { mode: "listening", address: { host: "127.0.0.1", port: 0, text: "127.0.0.1:0" } },
      admin: { mode: "listening", address: { host: "::1", port: 9001, text: "[::1]:9001" } },
    });
  });
});

/** One refused request: the configuration, the request, and the refusal's reason and paths. */
interface Row {
  readonly name: string;
  readonly rule: NetworkRule["name"];
  readonly input: () => NetworkInput;
  readonly request: NetworkRequest;
  readonly request_: string;
  readonly setting: string;
}

/** Every refusal of the rules, one row per surface it can name. */
const ROWS: readonly Row[] = [
  // both: an address written and given in code.
  { name: "listen.api and api: { port }", rule: "both", input: () => input({ listen: { api: "127.0.0.1:7001" } }), request: { api: { port: 9000 } }, request_: "network.api", setting: "listen.api" },
  { name: "listen.admin and admin: { host, port }", rule: "both", input: () => input({ listen: { admin: "127.0.0.1:7002" } }), request: { admin: { host: "127.0.0.1", port: 0 } }, request_: "network.admin", setting: "listen.admin" },
  // no-address: true with nothing written.
  { name: "admin: true, no listen.admin", rule: "no-address", input: () => input(), request: { admin: true }, request_: "network.admin", setting: "listen.admin" },
  { name: "api: true, no listen.api", rule: "no-address", input: () => input(), request: { api: true }, request_: "network.api", setting: "listen.api" },
  // unused: written and not asked for.
  { name: "listen.api, api not asked for", rule: "unused", input: () => input({ listen: { api: "127.0.0.1:7001" } }), request: {}, request_: "network.api", setting: "listen.api" },
  { name: "listen.admin, admin: false", rule: "unused", input: () => input({ listen: { admin: "127.0.0.1:7002" } }), request: { admin: false }, request_: "network.admin", setting: "listen.admin" },
];

describe("a host's request: the refusals of its rules", () => {
  it.each(ROWS)("$name: refused network-address-conflict ($rule), naming the request and the setting", (row) => {
    const refusal = refusalOf(planNetwork(row.input(), row.request));
    expect(refusal).toBeInstanceOf(UmbraError);
    expect(refusal.code).toBe("network-address-conflict");
    expect(refusal.details).toMatchObject({ reason: row.rule, request: row.request_, setting: row.setting });
    expect(refusal.details.problems).toEqual([
      { code: "network-address-conflict", reason: row.rule, surface: expect.any(String), request: row.request_, setting: row.setting },
    ]);
    expect(refusal.message).toContain(row.request_);
    expect(refusal.message).toContain(row.setting);
  });

  it("a written address the request uses is no conflict: true with it written", () => {
    const listen = { api: "127.0.0.1:7001", admin: "127.0.0.1:7002" };
    expect(planNetwork(input({ listen }), { api: true, admin: true }).refusal).toBeNull();
  });

  it("every problem of a request is listed, the first one's code, reason and paths the refusal's own", () => {
    const refusal = refusalOf(planNetwork(input({ listen: { api: "127.0.0.1:7001" } }), { admin: true }));
    expect(refusal.code).toBe("network-address-conflict");
    expect(refusal.details).toMatchObject({ reason: "no-address", surface: "admin", request: "network.admin", setting: "listen.admin" });
    expect((refusal.details.problems as readonly { readonly reason: string }[]).map((problem) => problem.reason)).toEqual([
      "no-address",
      "unused",
    ]);
    expect(refusal.message).toMatch(/^the network request was refused \(2 problems\): /);
  });

  it("names no address: the messages are made of paths and the revision's start", () => {
    const refusal = refusalOf(planNetwork(input({ listen: { api: "10.1.2.3:7001" } }), { api: { host: "10.9.9.9", port: 9000 } }));
    expect(refusal.message).not.toContain("10.1.2.3");
    expect(refusal.message).not.toContain("10.9.9.9");
    expect(refusal.message).toContain("the core revision from 1");
  });
});

describe("negative control: the plan without one rule lets exactly that rule's rows through", () => {
  it("has rows for every rule, each refused by its own rule only", () => {
    expect(new Set(ROWS.map((row) => row.rule))).toEqual(new Set(NETWORK_RULES.map((rule) => rule.name)));
  });

  for (const removed of NETWORK_RULES) {
    it(`without ${removed.name}`, () => {
      const rules = NETWORK_RULES.filter((rule) => rule !== removed);
      for (const row of ROWS) {
        const planned = planNetwork(row.input(), row.request, rules);
        if (row.rule === removed.name) expect(planned.refusal, row.name).toBeNull();
        else expect(planned.refusal?.details.reason, row.name).toBe(row.rule);
      }
    });
  }

  it("the plan of a request a removed rule let through: the address in code wins, true with none written listens nowhere", () => {
    const none: readonly NetworkRule[] = [];
    expect(planOf(planNetwork(input({ listen: { api: "127.0.0.1:7001" } }), { api: { port: 9000 } }, none)).api).toEqual({
      mode: "listening",
      address: { host: "127.0.0.1", port: 9000, text: "127.0.0.1:9000" },
    });
    expect(planOf(planNetwork(input(), { admin: true }, none)).admin).toEqual({ mode: "mounted" });
  });
});
