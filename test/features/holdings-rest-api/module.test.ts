import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coreEntry, defineConfig } from "../../../src/config/entries.js";
import {
  CONFIDENTIAL_HOLDINGS,
  CONFIDENTIAL_HOLDINGS_ITEM,
  holdingsHubOf,
} from "../../../src/features/confidential-holdings/confidential-holdings.js";
import { HOLDINGS_REST_API, HOLDINGS_REST_API_ID } from "../../../src/features/holdings-rest-api/holdings-rest-api.js";
import { startUmbraDB, type UmbraDBHandle } from "../../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { fakeSource } from "../confidential-holdings/fake-source.js";
import { z } from "zod";

const HEAD = 5n;

/** A source module registering the fake source with the hub. */
const FAKE_SOURCE_MODULE = defineModule({
  id: "holdings-fake",
  version: "1.0.0",
  requires: [CONFIDENTIAL_HOLDINGS_ITEM],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  points: {
    async "on-start-api"(p) {
      holdingsHubOf(p).register(fakeSource());
    },
  },
});

interface Running {
  readonly base: string;
  stop(): Promise<void>;
}

/** UmbraDB on an in-memory chain of blocks 0 to {@link HEAD}, running the hub, the fake source and the REST API. */
async function run(): Promise<Running> {
  const source = new InMemoryBlockSource({ head: HEAD });
  const genesis = await source.block(0n);
  const modules = [CONFIDENTIAL_HOLDINGS, FAKE_SOURCE_MODULE, HOLDINGS_REST_API] as ModuleDeclaration[];
  const config = defineConfig({
    entries: [
      coreEntry({
        start: 0,
        stop: Number(HEAD),
        config: {
          network: "custom",
          genesisHash: `0x${Buffer.from(genesis.hash).toString("hex")}`,
          ledgerTable: { rows: [{ specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9" }] },
          node: "ws://127.0.0.1:9",
          database: { kind: "pglite", memory: true },
          developmentOptIn: true,
        },
      }),
      ...modules.map((module) => ({
        id: module.id,
        start: 0,
        version: module.version,
        config: module.id === CONFIDENTIAL_HOLDINGS.id ? { maxSessions: 2 } : {},
      })),
    ],
  });
  const handle: UmbraDBHandle = startUmbraDB({ config: { data: config }, modules, source });
  const server: Server = createServer((request, response) => handle.api.http(request, response));
  await handle.started;
  await handle.ended;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${HOLDINGS_REST_API_ID}/v1`,
    async stop() {
      server.close();
      await handle.stop();
      await handle.closed;
    },
  };
}

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("holdings-rest-api served by UmbraDB", () => {
  let running: Running;
  beforeAll(async () => {
    running = await run();
  }, 120_000);
  afterAll(() => running.stop(), 60_000);

  it("lists the registered sources", async () => {
    const answer = await fetch(`${running.base}/sources`);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ sources: ["fake"] });
  });

  it("opens a session, answers its holdings at the committed height, and closes it", async () => {
    const opened = await post(`${running.base}/sessions/open`, { credentials: [{ source: "fake", credential: "a" }] });
    expect(opened.status).toBe(200);
    const { token } = (await opened.json()) as { token: string };

    const holdings = await post(`${running.base}/holdings`, { token });
    expect(holdings.status).toBe(200);
    const body = (await holdings.json()) as { height: string; hash: string; holdings: unknown[] };
    expect(body.height).toBe(String(HEAD));
    expect(body.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(body.holdings).toEqual([
      { source: "fake", asset: "fake:a", contract: "0x00", kind: "confidential", amount: "6", confidence: "exact", parts: {}, metadata: null },
    ]);
    expect(((await (await post(`${running.base}/holdings`, { token, source: "elsewhere" })).json()) as { holdings: unknown[] }).holdings).toEqual([]);

    expect(await (await post(`${running.base}/sessions/close`, { token })).json()).toEqual({ closed: true });
    const closed = await post(`${running.base}/holdings`, { token });
    expect(closed.status).toBe(404);
    expect(((await closed.json()) as { error: { code: string } }).error.code).toBe("unknown-session");
  });

  it("refuses a credential with the hub's code, and a session past maxSessions", async () => {
    const invalid = await post(`${running.base}/sessions/open`, { credentials: [{ source: "fake", credential: "bad" }] });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe("invalid-credential");
    const tokens: string[] = [];
    for (const credential of ["a", "b"]) {
      const opened = await post(`${running.base}/sessions/open`, { credentials: [{ source: "fake", credential }] });
      tokens.push(((await opened.json()) as { token: string }).token);
    }
    const full = await post(`${running.base}/sessions/open`, { credentials: [{ source: "fake", credential: "c" }] });
    expect(full.status).toBe(429);
    for (const token of tokens) await post(`${running.base}/sessions/close`, { token });
  });
});
