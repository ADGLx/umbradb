import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CONFIDENTIAL_HOLDINGS, CONFIDENTIAL_HOLDINGS_ITEM, holdingsHubOf } from "../../../src/features/confidential-holdings/confidential-holdings.js";
import { HOLDINGS_EVM_RPC } from "../../../src/features/holdings-evm-rpc/holdings-evm-rpc.js";
import { HOLDINGS_REST_API } from "../../../src/features/holdings-rest-api/holdings-rest-api.js";
import { startUmbraDB } from "../../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { cursorReaches, libraryData } from "../../library/library-fixtures.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../../runner/process-backends.js";
import { fakeSource } from "./fake-source.js";

const HEAD = 2n;
const HOLDER = `0x${"ab".repeat(20)}`;
const REST = "/holdings-rest-api/v1";
const EVM = "/holdings-evm-rpc/v1";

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

type Post = (path: string, body: unknown) => Promise<{ status: number; json: any }>;

/** Runs UmbraDB on `db` while `work` calls it, then stops it. No block commits meanwhile. */
async function running<T>(db: ProcessDatabase, persistSessions: boolean, work: (post: Post) => Promise<T>): Promise<T> {
  const modules = [CONFIDENTIAL_HOLDINGS, FAKE_SOURCE_MODULE, HOLDINGS_REST_API, HOLDINGS_EVM_RPC] as ModuleDeclaration[];
  const data = {
    entries: [
      ...libraryData(db.setting).entries,
      ...modules.map(({ id, version }) => ({ id, start: 1, version, config: id === CONFIDENTIAL_HOLDINGS.id ? { persistSessions } : {} })),
    ],
  };
  const handle = startUmbraDB({ config: { data }, modules, source: new InMemoryBlockSource({ head: HEAD }) });
  const server = createServer((request, response) => handle.api.http(request, response));
  try {
    await handle.started;
    await cursorReaches(handle, HEAD);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return await work(async (path, body) => {
      const answer = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: answer.status, json: await answer.json() };
    });
  } finally {
    server.close();
    await handle.stop();
    await handle.closed;
  }
}

const open = async (post: Post): Promise<string> =>
  (await post(`${REST}/sessions/open`, { credentials: [{ source: "fake", credential: "a" }] })).json.token;

describe.each(PROCESS_BACKENDS)("confidential-holdings' stored sessions on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("keeps a session and its MetaMask binding over a restart with no block between, until it is closed", async () => {
    const db = await backend.database();
    const token = await running(db, true, async (post) => {
      const opened = await open(post);
      expect((await post(`${EVM}/bind`, { token: opened, address: HOLDER })).status).toBe(200);
      return opened;
    });
    await running(db, true, async (post) => {
      const { json } = await post(`${EVM}/tokens`, { token });
      expect(json.tokens.map((t: { asset: string }) => t.asset)).toEqual(["fake:a"]);
      const data = `0x70a08231${HOLDER.slice(2).padStart(64, "0")}`;
      const balance = await post(`${EVM}/rpc/${token}`, { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: json.tokens[0].address, data }, "latest"] });
      expect(BigInt(balance.json.result) > 0n).toBe(true);
      expect((await post(`${REST}/sessions/close`, { token })).json).toEqual({ closed: true });
    });
    await running(db, true, async (post) => expect((await post(`${REST}/holdings`, { token })).status).toBe(404));
  }, 240_000);

  it("deletes the stored sessions at a start without persistSessions", async () => {
    const db = await backend.database();
    const token = await running(db, true, open);
    await running(db, false, async (post) => expect((await post(`${REST}/holdings`, { token })).status).toBe(404));
    await running(db, true, async (post) => expect((await post(`${REST}/holdings`, { token })).status).toBe(404));
  }, 240_000);

  it("keeps the later of two saves that commit out of order, and a closed session closed", async () => {
    const db = await backend.database();
    await running(db, true, open);
    const save = (version: number, session: string) =>
      db.query(`SELECT confidential_holdings.save_session(token_sha256, ${version}, '"${session}"') FROM confidential_holdings.sessions`);
    const sessions = async () => (await db.query("SELECT session FROM confidential_holdings.sessions")).map((row) => row.session);
    await save(6, "later");
    await save(5, "earlier");
    expect(await sessions()).toEqual(["later"]);
    await db.query(`CREATE TABLE public.closed AS SELECT token_sha256 FROM confidential_holdings.sessions`);
    await db.query("SELECT confidential_holdings.close_session(token_sha256) FROM public.closed");
    await db.query("SELECT confidential_holdings.save_session(token_sha256, 7, '\"late\"') FROM public.closed");
    expect(await sessions()).toEqual([]);
  }, 240_000);
});
