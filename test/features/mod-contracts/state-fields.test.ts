import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_BLOCK_COMMIT_MIGRATIONS } from "../../../src/backbone/core-block-commit/sql.js";
import { readStateFields } from "../../../src/backbone/core-contract-states/fields.js";
import { ContractStateReader } from "../../../src/backbone/core-contract-states/read.js";
import { CONTRACT_STATES_MIGRATIONS } from "../../../src/backbone/core-contract-states/sql.js";
import { CORE_LEDGER_STATE_MIGRATIONS } from "../../../src/backbone/core-ledger-state/sql.js";
import type { Database, ReadHandle } from "../../../src/db/api.js";
import { type StateSource } from "../../../src/features/mod-contracts/handlers.js";
import { DEFAULT_MAX_STATE_BYTES } from "../../../src/features/mod-contracts/mod-contracts.js";
import { routesOf } from "../../../src/features/mod-contracts/routes.js";
import { MAX_KEY_BYTES, MAX_PATH_KEYS, MAX_PATHS, StateFieldsRequest } from "../../../src/features/mod-contracts/state-fields.js";
import { type AlignedValue as Read, readAlignedValue } from "../../../src/ledger/aligned-value.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import type { AlignedValue } from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { BACKENDS } from "../../db/backends.js";
import { bytes, contractFields, ENTRY, FIELD, LARGE, LEDGERS, storedState, STRANGER, taggedOf, uint } from "../../ledger/contract-fields.js";

/**
 * `mod-contracts`' `getStateFields`, `POST /contracts/state`, through the module API on PostgreSQL and PGlite: a chain
 * of 11 blocks (0 to 10) whose ledger is 8 below 5 and 9 from 5, with a contract whose state has a value of each kind,
 * written by the ledger package of its height (`../../ledger/contract-fields.ts`), and one whose state's root is not
 * stored. What each path leads to is `../../ledger/state-path.test.ts`' subject.
 */

const HEAD = 10n;
const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (value: Uint8Array): string => `0x${Buffer.from(value).toString("hex")}`;
const keyHex = (value: AlignedValue): string => hex(taggedOf(value));
const blockHash = (height: bigint): Uint8Array => hash(0x80 + Number(height));
const block = (height: bigint) => ({ height: String(height), hash: hex(blockHash(height)), protocolVersion: height < 5n ? 1_000_000 : 2_001_100 });

/** The contract with a value of each kind: recorded under ledger 8 at 2 and under ledger 9 at 7. */
const CONTRACT = hash(0xc1);
/** A contract whose state at 6 has no stored node. */
const BROKEN = hash(0xc2);

const sql = (migrations: readonly { sql: string }[]) => (migrations[0] as { sql: string }).sql;
const SCHEMA = `CREATE SCHEMA core_block_commit;
${sql(CORE_BLOCK_COMMIT_MIGRATIONS)}
CREATE SCHEMA core_ledger_state;
${sql(CORE_LEDGER_STATE_MIGRATIONS)}
CREATE SCHEMA core_contract_states;
${sql(CONTRACT_STATES_MIGRATIONS)}`;

/** The contract's state under ledger 8 and 9. Once for both databases: a package gives each node to be stored once. */
const [v8, v9] = LEDGERS.map(({ api }) => storedState(api, CONTRACT, contractFields(api)));

async function writeChain(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    for (let height = 0n; height <= HEAD; height++) {
      await tx.execute("INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, timestamptz 'epoch')", [height, blockHash(height)]);
    }
    for (const height of [0n, 5n]) {
      await tx.execute("INSERT INTO core_block_commit.runtimes (height, spec_version, ledger_version) VALUES ($1, $2, $3)", [height, block(height).protocolVersion, height === 0n ? "v8" : "v9"]);
    }
    for (const [contract, height, key] of [[CONTRACT, 2n, v8!.key], [BROKEN, 6n, hash(0xee)], [CONTRACT, 7n, v9!.key]] as const) {
      await tx.execute("INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key) VALUES ($1, $2, $3, $4)", [contract, height, key, hash(1)]);
    }
    for (const node of [...v8!.nodes, ...v9!.nodes]) {
      await tx.execute("INSERT INTO core_ledger_state.nodes (node_key, data, children) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [node.key, node.data, node.children]);
    }
  });
}

describe.each(BACKENDS)("POST /contracts/state on $name", (backend) => {
  let db: Database;
  const reader = new ContractStateReader();
  beforeAll(async () => {
    await backend.start();
    ({ db } = await backend.database(SCHEMA, async () => HEAD));
    await writeChain(db);
  }, 180_000);
  afterAll(async () => {
    await db?.close();
    await reader.close();
    await backend.stop();
  }, 60_000);

  /** Sends `body` to a module API whose module has `maxStateBytes`: the status and the JSON answered. */
  const post = async (body: Record<string, unknown>, maxStateBytes = DEFAULT_MAX_STATE_BYTES) => {
    const states: StateSource = {
      locate: (read, address, height) => reader.locate(read, address, height),
      bytes: () => Promise.reject(new Error("the whole state was asked for")),
      fields: (read, ref, paths) => readStateFields(read, ref.key, paths, maxStateBytes),
    };
    const routes = new ApiRoutes();
    routes.open("mod-contracts").registry.route(routesOf({ states, parametersAt: async () => null }).getStateFields);
    const answer = await new ModuleApi(routes, { db, timeoutMs: 30_000 }).answer({ method: "POST", path: "/contracts/state", query: [], headers: {}, body: JSON.stringify(body) });
    return { status: answer.status, headers: answer.headers, json: JSON.parse(answer.body as string) as Record<string, unknown> };
  };
  const refusal = async (body: Record<string, unknown>, maxStateBytes?: number) => {
    const { status, json } = await post(body, maxStateBytes);
    return [status, (json.error as { code: string }).code];
  };
  const address = hex(CONTRACT);
  const COUNTER = [keyHex(uint(FIELD.counter))];

  it("answers a mixed request in its order, a path's error beside the others' values, with both blocks", async () => {
    const paths = [
      COUNTER,
      [keyHex(uint(FIELD.map)), keyHex(ENTRY)],
      [keyHex(uint(99))],
      [keyHex(uint(FIELD.map)), keyHex(STRANGER)],
      [keyHex(uint(FIELD.nothing))],
      [keyHex(uint(FIELD.map))],
      [keyHex(uint(FIELD.tree)), keyHex(uint(0))],
      [keyHex(uint(FIELD.manyEntries)), keyHex(uint(299, 4))],
      COUNTER,
    ];
    const { status, headers, json } = await post({ address, paths });
    expect(status).toBe(200);
    expect(headers).toMatchObject({ "X-Umbra-Height": "10" });
    const results = json.results as { value: string }[];
    expect(json).toEqual({
      block: block(10n),
      state: block(7n),
      results: [
        { value: keyHex(uint(10_539, 8)) },
        { value: keyHex(uint(77, 8)) },
        { error: "array index 99 out of bounds" },
        { value: null },
        { value: null },
        { error: "path resolves to a collection; provide a deeper path" },
        { value: expect.stringMatching(/^0x[0-9a-f]+$/) },
        { value: keyHex(uint(299_000, 8)) },
        { value: keyHex(uint(10_539, 8)) },
      ],
    });
    // A tree's leaf is 32 bytes.
    expect(readAlignedValue(new Uint8Array(Buffer.from(results[6]!.value.slice(2), "hex")))?.atoms).toHaveLength(1);
  });

  it("answers at an old height, also from a state of ledger 8, with the same values", async () => {
    const paths = [COUNTER, [keyHex(uint(FIELD.map)), keyHex(ENTRY)], [keyHex(uint(FIELD.large))]];
    const results = [{ value: keyHex(uint(10_539, 8)) }, { value: keyHex(uint(77, 8)) }, { value: keyHex(bytes(LARGE)) }];
    expect((await post({ address, height: "7", paths })).json).toEqual({ block: block(7n), state: block(7n), results });
    expect((await post({ address, height: "6", paths })).json).toEqual({ block: block(6n), state: block(2n), results });
    expect((await post({ address, height: 2, paths })).json).toEqual({ block: block(2n), state: block(2n), results });
  });

  it("takes keys in uppercase, and no path at all", async () => {
    const upper = `0x${keyHex(uint(FIELD.last)).slice(2).toUpperCase()}`;
    expect((await post({ address, paths: [[upper]] })).json.results).toEqual([{ value: keyHex(bytes(hash(0x20))) }]);
    expect((await post({ address, paths: [] })).json.results).toEqual([]);
  });

  it("refuses what getState refuses for the contract and the height", async () => {
    const paths = [COUNTER];
    expect(await refusal({ address, height: "11", paths })).toEqual([400, "height-ahead"]);
    expect(await refusal({ address, height: "1", paths })).toEqual([404, "contract-not-found"]);
    expect(await refusal({ address: hex(hash(0xc9)), paths })).toEqual([404, "contract-not-found"]);
  });

  it("refuses paths that read, or give, more bytes than maxStateBytes: one large value many times is as many", async () => {
    const large = [keyHex(uint(FIELD.large))];
    expect(await refusal({ address, paths: [COUNTER] }, 100)).toEqual([429, "state-too-large"]);
    expect((await post({ address, paths: Array.from({ length: 5 }, () => large) }, 10_000)).status).toBe(200);
    expect(await refusal({ address, paths: Array.from({ length: 10 }, () => large) }, 10_000)).toEqual([429, "state-too-large"]);
  });

  it("fails on a node that is not stored, which is no refusal", async () => {
    expect(await refusal({ address: hex(BROKEN), paths: [COUNTER] })).toEqual([500, "internal-error"]);
    const missing = db.read((read) => readStateFields(read, hash(0xee), [[readAlignedValue(taggedOf(uint(0))) as Read]], 1_000));
    await expect(missing).rejects.toThrow(`has a node that is not stored: ${"ee".repeat(32)}`);
  });

  it("reads the nodes of all paths in as many statements as the longest path has nodes, each node once", async () => {
    const statements: number[] = [];
    const paths = Array.from({ length: 100 }, (_, i) => [uint(FIELD.manyEntries), uint(i, 4)].map((key) => readAlignedValue(taggedOf(key)) as Read));
    await db.read(async (read) => {
      const ref = await reader.locate(read, CONTRACT, HEAD);
      const counted = { query: (sql: string, params: [Uint8Array[]]) => (statements.push(params[0].length), read.query(sql, params)) } as unknown as Pick<ReadHandle, "query">;
      const results = await readStateFields(counted, ref!.key, paths, DEFAULT_MAX_STATE_BYTES);
      expect(results).toEqual(paths.map((_, i) => ({ value: taggedOf(uint(i * 1_000, 8)) })));
    });
    expect(statements.length).toBeLessThanOrEqual(4);
    expect(statements[0]).toBe(1);
  });
});

describe("getStateFields' input", () => {
  const address = hex(CONTRACT);
  const key = keyHex(uint(4));
  const accepts = (paths: unknown, more: object = {}) => StateFieldsRequest.safeParse({ address, paths, ...more }).success;
  /** A key of `length` bytes, its tag included. */
  const keyOf = (length: number) => {
    const content = length - taggedOf(bytes(new Uint8Array(400).fill(1))).length + 400;
    return keyHex(bytes(new Uint8Array(content).fill(1)));
  };

  it("takes 100 paths, 16 keys a path and 512 bytes a key, and nothing past them", () => {
    expect([MAX_PATHS, MAX_PATH_KEYS, MAX_KEY_BYTES]).toEqual([100, 16, 512]);
    expect([100, 101].map((n) => accepts(Array.from({ length: n }, () => [key])))).toEqual([true, false]);
    expect([0, 1, 16, 17].map((n) => accepts([Array.from({ length: n }, () => key)]))).toEqual([false, true, true, false]);
    expect(keyOf(512)).toHaveLength(2 + 2 * 512);
    expect([512, 513].map((n) => accepts([[keyOf(n)]]))).toEqual([true, false]);
  });

  it.each([
    ["a key without 0x", [[key.slice(2)]]], ["a key of half a byte", [[`${key}0`]]], ["a key without its tag", [["0x0401"]]],
    ["a key with bytes left over", [[`${key}00`]]], ["an empty key", [["0x"]]], ["a number", [[4]]], ["a path that is a key", [key]], ["no paths", undefined],
  ])("refuses %s", (_name, paths) => expect(accepts(paths)).toBe(false));

  it("names the key it refuses, not its bytes, and refuses a parameter it does not declare", () => {
    const refused = StateFieldsRequest.safeParse({ address, paths: [[key], [key, "0x0401"]] });
    expect(refused.error?.issues.map(({ path, message }) => [path, message])).toEqual([[["paths", 1, 1], "expected the tagged serialization of an AlignedValue"]]);
    expect(accepts([[key]], { format: "json" })).toBe(false);
  });
});
