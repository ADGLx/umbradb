import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { contractStatesItemOf, writeStateRows } from "../../../src/backbone/core-contract-states/core-contract-states.js";
import type { ContractStateRow } from "../../../src/backbone/core-contract-states/sql.js";
import { CONTRACT_STATES_MIGRATIONS } from "../../../src/backbone/core-contract-states/sql.js";
import { CORE_BLOCK_COMMIT_MIGRATIONS } from "../../../src/backbone/core-block-commit/sql.js";
import type { Database } from "../../../src/db/api.js";
import type { StateSource } from "../../../src/features/mod-contracts/handlers.js";
import { MOD_CONTRACTS, MOD_CONTRACTS_STATES } from "../../../src/features/mod-contracts/mod-contracts.js";
import { routesOf } from "../../../src/features/mod-contracts/routes.js";
import type { StateMessage } from "../../../src/features/mod-contracts/schemas.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import type { ProcessContext } from "../../../src/modules/declaration.js";
import { DEFAULT_RANGE_BOUNDS, RouteError } from "../../../src/modules/route.js";
import { BACKENDS } from "../../db/backends.js";
import { hash, hex, NO_LOGS, stateRow, unusableWrite } from "./block-fixtures.js";

/**
 * `mod-contracts`' `getStates` over `core_contract_states.states`, on PostgreSQL and PGlite, and its agreement with the
 * topic `mod-contracts.states`: a chain of 201 blocks (0 to 200) whose `contract-states` items are written by
 * `core-contract-states`' own writer and emitted by the module's `on-db-write`, block by block, from the same item.
 *
 * - C's state is recorded at 90, 120 and 150; D's at 120, beside C's; M's at every height from 1, unchanged at 120.
 * - The route runs through its handler with its input schema, and its answer is written with its output schema.
 */

const HEAD = 200n;
/** A block hash unique to its height. */
const blockHash = (height: bigint): Uint8Array => hash(0x33).map((byte, i) => (i === 0 ? Number(height >> 8n) : i === 1 ? Number(height & 0xffn) : byte));
const C = hash(0xc1);
const D = hash(0xd2);
const M = hash(0x4d);
/** M's state key at `height`: the same at 119 and 120 (a call that left the state as it was). */
const keyOfM = (height: bigint): Uint8Array => {
  const at = height === 120n ? 119n : height;
  return hash(0x01).map((byte, i) => (i === 0 ? Number(at >> 8n) : i === 1 ? Number(at & 0xffn) : byte));
};

/** The `contract-states` item of block `height`: one row per contract it recorded, in the addresses' byte order. */
function rowsAt(height: bigint): ContractStateRow[] {
  const rows: ContractStateRow[] = [];
  if (height === 90n || height === 120n || height === 150n) rows.push(stateRow(C, hash(Number(height) & 0xff)));
  if (height === 120n) rows.push(stateRow(D, hash(0xde)));
  if (height >= 1n) rows.push(stateRow(M, keyOfM(height)));
  return rows.sort((a, b) => Buffer.compare(a.address, b.address));
}

const sql = (migrations: readonly { sql: string }[]) => (migrations[0] as { sql: string }).sql;
const SCHEMA = `CREATE SCHEMA core_block_commit;
${sql(CORE_BLOCK_COMMIT_MIGRATIONS)}
CREATE SCHEMA core_contract_states;
${sql(CONTRACT_STATES_MIGRATIONS)}`;

const context: ProcessContext = {
  items: new Map(),
  revisions: [{ start: 0n, stop: null, version: UMBRADB_VERSION, settings: {} }],
  publish: () => undefined,
  provided: () => false,
};

/**
 * Writes blocks 0 to `HEAD`: each block's row, its `contract-states` rows through `core-contract-states`' writer, and
 * the module's messages of the same item, kept by height.
 */
async function writeChain(db: Database): Promise<Map<bigint, StateMessage[]>> {
  const messages = new Map<bigint, StateMessage[]>();
  await db.transaction(async (tx) => {
    for (let height = 0n; height <= HEAD; height++) {
      await tx.execute("INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, now())", [height, blockHash(height)]);
      const b = {
        height,
        hash: blockHash(height),
        parentHash: blockHash(height - 1n),
        items: new Map<string, unknown>([["contract-states", Object.freeze(rowsAt(height))], ...Object.entries(NO_LOGS)]),
        settings: {},
        active: () => true,
        continues: true,
      };
      await writeStateRows(tx, height, contractStatesItemOf(b));
      const emitted: StateMessage[] = [];
      const topics = {
        emit: (topic: unknown, value: StateMessage) => {
          expect(topic).toBe(MOD_CONTRACTS_STATES);
          emitted.push(value);
        },
      };
      await MOD_CONTRACTS.points["on-db-write"]?.(context, b, unusableWrite, topics as never);
      messages.set(height, emitted);
    }
  });
  return messages;
}

type Answer = { height: string; hash: string; states: { height: string; blockHash: string; stateKey: string }[]; nextCursor: string | null };

const { getStates, getEvents } = routesOf({ states: {} as StateSource, parametersAt: async () => null });

describe.each(BACKENDS)("mod-contracts' getStates on $name", (backend) => {
  let db: Database;
  let messages: Map<bigint, StateMessage[]>;
  beforeAll(async () => {
    await backend.start();
    ({ db } = await backend.database(SCHEMA));
    messages = await writeChain(db);
  }, 180_000);
  afterAll(async () => {
    await db?.close();
    await backend.stop();
  }, 60_000);

  /** The answer to `input` read at committed height `at`, as the output schema writes it. */
  const ask = (input: Record<string, unknown>, at = HEAD) =>
    db.read(async (read) => {
      const answer = await getStates.handle(getStates.input.parse(input), { read, height: at, hash: hex(blockHash(at)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } });
      return z.encode(getStates.output, answer) as unknown as Answer;
    });
  /** Every page of a pass from `input`, following the cursors; `at` gives each page's committed height. */
  async function pass(input: Record<string, unknown>, at: (page: number) => bigint = () => HEAD) {
    const pages: Answer[] = [];
    let cursor: string | null = null;
    do {
      const answer: Answer = await ask(cursor === null ? input : { address: input.address, cursor, ...(input.limit === undefined ? {} : { limit: input.limit }) }, at(pages.length));
      pages.push(answer);
      cursor = answer.nextCursor;
    } while (cursor !== null && pages.length < 100);
    return pages;
  }
  const refusal = async (input: Record<string, unknown>, at = HEAD) => {
    const error = await ask(input, at).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RouteError);
    return { kind: (error as RouteError).kind, code: (error as RouteError).code };
  };
  const row = (height: bigint, key: Uint8Array) => ({ height: String(height), blockHash: hex(blockHash(height)), stateKey: hex(key) });

  it("FR-010: since=100 gives the states recorded at 120 and 150, in order, with their block hashes and keys, and the height read", async () => {
    expect(await ask({ address: hex(C), since: "100" })).toEqual({
      height: "200",
      hash: hex(blockHash(200n)),
      states: [row(120n, hash(120)), row(150n, hash(150))],
      nextCursor: null,
    });
    // since is exclusive; the committed height bounds the rows.
    expect((await ask({ address: hex(C), since: "90" })).states.map((state) => state.height)).toEqual(["120", "150"]);
    expect((await ask({ address: hex(C), since: "0" }, 130n)).states.map((state) => state.height)).toEqual(["90", "120"]);
  });

  it("FR-010: nothing recorded after since gives an empty list and the height read", async () => {
    expect(await ask({ address: hex(C), since: "150" })).toEqual({ height: "200", hash: hex(blockHash(200n)), states: [], nextCursor: null });
    expect(await ask({ address: hex(M), since: "200" })).toEqual({ height: "200", hash: hex(blockHash(200n)), states: [], nextCursor: null });
    expect((await ask({ address: hex(hash(0x77)), since: "0" })).states).toEqual([]);
  });

  it("FR-011: a since above the committed height is refused out-of-range height-ahead", async () => {
    expect(await refusal({ address: hex(C), since: "161" }, 160n)).toEqual({ kind: "out-of-range", code: "height-ahead" });
    expect(await refusal({ address: hex(C), since: "201" })).toEqual({ kind: "out-of-range", code: "height-ahead" });
  });

  it("FR-012: pages with a cursor until the last, no later page giving a row above the first page's committed height", async () => {
    const pages = await pass({ address: hex(M), since: "0", limit: 30 }, (page) => (page === 0 ? 100n : HEAD));
    expect(pages.map((page) => page.states.length)).toEqual([30, 30, 30, 10]);
    expect(pages.map((page) => page.nextCursor === null)).toEqual([false, false, false, true]);
    expect(pages.flatMap((page) => page.states).map((state) => state.height)).toEqual(Array.from({ length: 100 }, (_, i) => String(i + 1)));
    // Each page states its own read.
    expect(pages.map((page) => page.height)).toEqual(["100", "200", "200", "200"]);
    expect(pages.map((page) => page.hash)).toEqual([hex(blockHash(100n)), ...Array(3).fill(hex(blockHash(200n)))]);
    // Exactly a page's worth of rows: one page, no cursor. Without a limit, 100 a page.
    expect(await pass({ address: hex(M), since: "100", limit: 100 })).toHaveLength(1);
    expect((await ask({ address: hex(M), since: "0" })).states).toHaveLength(100);
    expect((await pass({ address: hex(M), since: "0" })).flatMap((page) => page.states)).toHaveLength(200);
  });

  it("FR-012: refuses since beside a cursor or another address's cursor, text no cursor of this route, a pass above the committed height, and a first page without since", async () => {
    const { nextCursor } = await ask({ address: hex(M), since: "0", limit: 2 });
    expect(nextCursor).not.toBeNull();
    expect(await refusal({ address: hex(M), cursor: nextCursor, since: "0" })).toEqual({ kind: "invalid-argument", code: "cursor-mismatch" });
    expect(await refusal({ address: hex(C), cursor: nextCursor })).toEqual({ kind: "invalid-argument", code: "cursor-mismatch" });
    expect(await refusal({ address: hex(M), cursor: "bm90LWEtY3Vyc29y" })).toEqual({ kind: "invalid-argument", code: "invalid-cursor" });
    // Another route's cursor is not this route's.
    const eventsCursor = Buffer.from(JSON.stringify({ a: hex(M), t: null, f: "0", u: "200", h: "200", k: ["1", 0, 0] })).toString("base64url");
    expect(getEvents.input.safeParse({ address: hex(M), cursor: eventsCursor }).success).toBe(true);
    expect(await refusal({ address: hex(M), cursor: eventsCursor })).toEqual({ kind: "invalid-argument", code: "invalid-cursor" });
    expect(await refusal({ address: hex(M), cursor: nextCursor }, 199n)).toEqual({ kind: "out-of-range", code: "height-ahead" });
    expect(await refusal({ address: hex(M) })).toEqual({ kind: "invalid-argument", code: "invalid-request" });
  });

  it("FR-013: each row carries the stateKey of the topic's message for the same contract and height, an unchanged state the previous key", async () => {
    for (const address of [C, D, M]) {
      const rows = (await pass({ address: hex(address), since: "0", limit: 1000 })).flatMap((page) => page.states);
      const sent = [...messages].flatMap(([height, list]) => list.filter((m) => m.address === hex(address)).map((m) => ({ height: String(height), stateKey: m.stateKey })));
      expect(rows.map(({ height, stateKey }) => ({ height, stateKey }))).toEqual(sent);
      expect(rows.length).toBeGreaterThan(0);
    }
    // Block 120 recorded C, D and M: three messages, in the addresses' byte order.
    expect(messages.get(120n)?.map((m) => m.address)).toEqual([hex(M), hex(C), hex(D)]);
    // M's call at 120 left its state as it was at 119: the same key in the message and in the row.
    const [at119, at120] = [messages.get(119n)?.find((m) => m.address === hex(M)), messages.get(120n)?.find((m) => m.address === hex(M))];
    expect(at120?.stateKey).toBe(at119?.stateKey);
    expect((await ask({ address: hex(M), since: "118", limit: 2 })).states.map((state) => state.stateKey)).toEqual([at119?.stateKey, at120?.stateKey]);
    // Block 0 recorded none.
    expect(messages.get(0n)).toEqual([]);
  });
});

describe("mod-contracts' getStates input schema", () => {
  const address = `0x${"5c".repeat(32)}`;

  it("takes since as digits and a limit of 1 to 1,000", () => {
    expect(getStates.input.parse({ address, since: "3705917", limit: 1000 })).toEqual({ address, since: 3_705_917n, limit: 1000 });
    expect(getStates.input.parse({ address, cursor: "eyJhIjoi" })).toEqual({ address, cursor: "eyJhIjoi" });
  });

  it("refuses a limit outside 1 to 1,000, a malformed since or cursor, an address in uppercase, and an undeclared parameter", () => {
    for (const limit of [0, 1001, 1.5]) expect(getStates.input.safeParse({ address, since: "1", limit }).success, String(limit)).toBe(false);
    for (const since of ["-1", "1.5", "01", "x"]) expect(getStates.input.safeParse({ address, since }).success, since).toBe(false);
    for (const cursor of ["", "a b", "x".repeat(2049)]) expect(getStates.input.safeParse({ address, cursor }).success).toBe(false);
    expect(getStates.input.safeParse({ address: address.toUpperCase().replace("0X", "0x"), since: "1" }).success).toBe(false);
    expect(getStates.input.safeParse({ address, since: "1", height: "1" }).success).toBe(false);
  });
});
