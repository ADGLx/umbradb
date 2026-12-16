import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { parentHashAt, readCursor } from "../../src/backbone/core-block-commit/sql.js";
import { coreEntry, defineConfig } from "../../src/config/entries.js";
import { CONFIDENTIAL_HOLDINGS, CONFIDENTIAL_HOLDINGS_ITEM, holdingsHubOf } from "../../src/features/confidential-holdings/confidential-holdings.js";
import { HOLDINGS_EVM_RPC, HOLDINGS_EVM_RPC_ID } from "../../src/features/holdings-evm-rpc/holdings-evm-rpc.js";
import { HOLDINGS_REST_API, HOLDINGS_REST_API_ID } from "../../src/features/holdings-rest-api/holdings-rest-api.js";
import { startUmbraDB } from "../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration } from "../../src/modules/declaration.js";
import { InMemoryBlockSource, inMemoryBlock } from "../../src/runner/in-memory-source.js";
import { fakeSource } from "../features/confidential-holdings/fake-source.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../runner/process-backends.js";
import { freePort } from "../runner/process-harness.js";

/**
 * A block's parent hash is read through one lookup (`parentHashAt`): the hash stored at the height below, and block S's
 * from `core_chain.identity.start_parent_hash`. Through the library on PostgreSQL 18 and PGlite, over an in-memory
 * chain from S = 0 (whose genesis block names a parent hash of its own, not zeros) and from S = 999,998: the cursor
 * read (`readCursor`, through the module API's read) and `holdings-evm-rpc`'s `eth_getBlockByNumber` give the node's
 * parent hash at S, S + 1 and the head, and the same again after a restart.
 */

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** A module whose raw HTTP handlers answer the cursor and the parent lookup through the module API's read. */
const PROBE = defineModule({
  id: "parent-probe",
  version: "1.0.0",
  requires: ["blocks", "chain-identity"],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  points: {
    async "on-start-api"(_p, api) {
      api.http("GET", "/parent-probe/v1/cursor", async (_request, read) => {
        const cursor = await readCursor(read);
        const body = cursor === null ? null : { height: String(cursor.height), hash: hex(cursor.hash), parentHash: hex(cursor.parentHash) };
        return { status: 200, body };
      });
      api.http("GET", "/parent-probe/v1/parent/:height", async ({ params }, read) => {
        const parent = await parentHashAt(read, BigInt(params.height ?? "0"));
        return { status: 200, body: { parentHash: parent === null ? null : hex(parent) } };
      });
    },
  },
});

/** Registers the holdings fake source, so a session can be opened and the RPC answered. */
const FAKE_SOURCE = defineModule({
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

const MODULES = [CONFIDENTIAL_HOLDINGS, FAKE_SOURCE, HOLDINGS_REST_API, HOLDINGS_EVM_RPC, PROBE] as ModuleDeclaration[];

interface Served {
  readonly base: string;
  stop(): Promise<void>;
}

/** UmbraDB on `db` over `source`, from `start` to `stop`, served on a free port; resolves once it reached `stop`. */
async function serve(db: ProcessDatabase, source: InMemoryBlockSource, start: bigint, stop: bigint): Promise<Served> {
  const genesis = await source.block(0n);
  const settings: Record<string, Record<string, unknown>> = {
    [HOLDINGS_EVM_RPC_ID]: { chainId: 4242, chainName: "Test chain", publicUrl: "https://umbradb.example/" },
  };
  const config = defineConfig({
    entries: [
      coreEntry({
        start: Number(start),
        stop: Number(stop),
        config: {
          network: "custom",
          genesisHash: hex(genesis.hash),
          ledgerTable: { rows: [{ specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9" }] },
          node: "ws://127.0.0.1:9",
          database: db.setting,
          developmentOptIn: true,
        },
      }),
      ...MODULES.map((module) => ({ id: module.id, start: Number(start), version: module.version, config: settings[module.id] ?? {} })),
    ],
  });
  const handle = startUmbraDB({ config: { data: config }, modules: MODULES, source });
  await handle.started;
  await handle.ended;
  const port = await freePort();
  const server: Server = createServer((request, response) => handle.api.http(request, response));
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${port}`,
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handle.stop();
      await handle.closed;
    },
  };
}

const post = async (url: string, body: unknown): Promise<unknown> =>
  (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const get = async (url: string): Promise<unknown> => (await fetch(url)).json();

/** What the served process answers of the parent hashes at `heights`: the cursor, the lookup and the RPC's blocks. */
async function answers(served: Served, heights: readonly bigint[]) {
  const { token } = (await post(`${served.base}/${HOLDINGS_REST_API_ID}/v1/sessions/open`, { credentials: [{ source: "fake", credential: "a" }] })) as {
    token: string;
  };
  const rpc = `${served.base}/${HOLDINGS_EVM_RPC_ID}/v1/rpc/${token}`;
  const blocks = (await post(
    rpc,
    heights.map((height, id) => ({ jsonrpc: "2.0", id, method: "eth_getBlockByNumber", params: [`0x${height.toString(16)}`, false] })),
  )) as { result: { number: string; hash: string; parentHash: string } | null }[];
  return {
    cursor: await get(`${served.base}/parent-probe/v1/cursor`),
    lookup: await Promise.all(heights.map(async (height) => ((await get(`${served.base}/parent-probe/v1/parent/${height}`)) as { parentHash: string | null }).parentHash)),
    rpc: blocks.map((block) => (block.result === null ? null : { number: block.result.number, hash: block.result.hash, parentHash: block.result.parentHash })),
  };
}

describe.each(PROCESS_BACKENDS)("the parent hash through one lookup on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  for (const start of [0n, 999_998n]) {
    it(`from S = ${start}: the cursor and eth_getBlockByNumber give the node's parent hash at S, S + 1 and the head, before and after a restart`, async () => {
      const head = start + 3n;
      // Block 0 keeps its hash and names a parent of its own, which only the identity can give back.
      const genesis = { ...inMemoryBlock(0n), parentHash: new Uint8Array(32).fill(0x5c) };
      const source = new InMemoryBlockSource({ head, blocks: [genesis] });
      const heights = [start, start + 1n, head];
      const node = await Promise.all(heights.map((height) => source.block(height)));
      const expected = {
        cursor: { height: String(head), hash: hex(node[2]!.hash), parentHash: hex(node[2]!.parentHash) },
        lookup: node.map((block) => hex(block.parentHash)),
        rpc: node.map((block) => ({ number: `0x${block.height.toString(16)}`, hash: hex(block.hash), parentHash: hex(block.parentHash) })),
      };
      if (start === 0n) expect(expected.lookup[0]).toBe(hex(genesis.parentHash));
      const db = await backend.database();
      const first = await serve(db, source, start, head);
      try {
        expect(await answers(first, heights)).toEqual(expected);
        // Below S no parent hash is stored.
        if (start > 0n) expect(await get(`${first.base}/parent-probe/v1/parent/${start - 1n}`)).toEqual({ parentHash: null });
      } finally {
        await first.stop();
      }
      const second = await serve(db, source, start, head);
      try {
        expect(await answers(second, heights)).toEqual(expected);
      } finally {
        await second.stop();
      }
    }, 180_000);
  }
});
