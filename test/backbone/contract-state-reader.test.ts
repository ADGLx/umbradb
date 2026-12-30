import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CORE_BLOCK_COMMIT_MIGRATIONS } from "../../src/backbone/core-block-commit/sql.js";
import { KeptStates } from "../../src/backbone/core-contract-states/kept-states.js";
import { ContractStateReader, type ContractStateReaderOptions, type ContractStateRef, MAX_REBUILDS } from "../../src/backbone/core-contract-states/read.js";
import { CONTRACT_STATES_MIGRATIONS, lastStateRow } from "../../src/backbone/core-contract-states/sql.js";
import type { Database, ReadHandle, ReadOptions } from "../../src/db/api.js";
import type { StoredNode } from "../../src/ledger/types.js";
import { BACKENDS } from "../db/backends.js";

/**
 * `ContractStateReader`'s rebuilds outside a read, its memory of states and its lookup:
 * - over a stand-in database that counts its reads, with the worker thread's join held or done by the test: requests
 *   for one state share one rebuild, at most `MAX_REBUILDS` hold nodes, what is kept and what leaves, failures, and
 *   requests that give up. The thread's own join is tested over real states in `./contract-tx-states-read.test.ts` and
 *   `../features/mod-chain/blocks-contracts.test.ts`;
 * - on PostgreSQL and PGlite: the lookup's plan and rows for a busy contract no recent block touched.
 */

const SIZE = 100;
const ref = (state: number): ContractStateRef => ({ height: BigInt(state), ledger: "v9", key: new Uint8Array(32).fill(state) });
const bytesOf = (state: number): Uint8Array => new Uint8Array(SIZE).fill(state);
/** Lets everything that can run now run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A reader whose join is the test's: at once, or when it lets each go (`held`). A state's bytes are its key's first byte, `SIZE` times. */
class TestReader extends ContractStateReader {
  /** The states whose nodes reached the join, in order. */
  readonly joined: number[] = [];
  readonly #held: boolean;
  readonly #waiting: (() => void)[] = [];
  fail: Error | undefined;

  constructor(options: ContractStateReaderOptions = {}, held = false) {
    super(options);
    this.#held = held;
  }

  /** Lets the longest held join end. */
  async next(): Promise<void> {
    this.#waiting.shift()?.();
    await settle();
  }

  protected override async join({ key }: ContractStateRef, nodes: StoredNode[]): Promise<Uint8Array> {
    expect(nodes.map((node) => node.key)).toEqual([key]);
    this.joined.push(key[0]!);
    if (this.#held) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    if (this.fail !== undefined) throw this.fail;
    return bytesOf(key[0]!);
  }
}

/** A database whose every state is one node without children, except those of `missing`; it lists the states read. */
function nodesDb(missing: readonly number[] = []) {
  const reads: number[] = [];
  const options: (ReadOptions | undefined)[] = [];
  const read = {
    height: 1n,
    query: async (_sql: unknown, [keys]: [Uint8Array[]]) => {
      reads.push(...keys.map((key) => key[0]!));
      return keys.filter((key) => !missing.includes(key[0]!)).map((key) => ({ node_key: key, data: new Uint8Array(8), children: new Uint8Array(1) }));
    },
  } as unknown as ReadHandle;
  return {
    reads,
    options,
    handle: read,
    read: <T>(body: (r: ReadHandle) => Promise<T>, given?: ReadOptions): Promise<T> => {
      options.push(given);
      return body(read);
    },
  };
}

describe("ContractStateReader.rebuild", () => {
  it("SC-002: 20 requests at once for one state read its nodes once and join it once; a later one, or a load, reads no node", async () => {
    const db = nodesDb();
    const reader = new TestReader({}, true);
    const requests = Array.from({ length: 20 }, () => reader.rebuild(db, ref(1)));
    await settle();
    await reader.next();
    for (const bytes of await Promise.all(requests)) expect(bytes).toEqual(bytesOf(1));
    expect(await reader.rebuild(db, ref(1))).toEqual(bytesOf(1));
    expect(await reader.load(db.handle, ref(1))).toEqual(bytesOf(1));
    expect([db.reads, reader.joined]).toEqual([[1], [1]]);
    // The rebuild's own read is bounded.
    expect(db.options).toEqual([{ timeoutMs: 20_000 }]);
  });

  it("a state another ledger version holds under the same key is another state", async () => {
    const db = nodesDb();
    const reader = new TestReader();
    await reader.rebuild(db, ref(1));
    await reader.rebuild(db, { ...ref(1), ledger: "v10" });
    expect(db.reads).toEqual([1, 1]);
  });

  it("FR-012: load does not wait for the rebuild of another request, and keeps what it gives", async () => {
    const db = nodesDb();
    const reader = new TestReader({}, true);
    const asked = reader.rebuild(db, ref(1));
    const loaded = reader.load(db.handle, ref(1));
    await settle();
    expect(reader.joined).toEqual([1, 1]);
    await reader.next();
    await reader.next();
    await Promise.all([asked, loaded]);
    const second = reader.load(db.handle, ref(2));
    await settle();
    await reader.next();
    await second;
    await reader.rebuild(db, ref(2));
    expect(db.reads).toEqual([1, 1, 2]);
  });

  it("SC-003: keeps the states used last within cacheBytes; with 0 every request rebuilds", async () => {
    const db = nodesDb();
    const reader = new TestReader({ cacheBytes: 3 * SIZE });
    for (const state of [1, 2, 3, 1, 4]) await reader.rebuild(db, ref(state));
    // 4 took the room of 2, the least recently used.
    expect(db.reads).toEqual([1, 2, 3, 4]);
    for (const state of [1, 3, 4, 2]) await reader.rebuild(db, ref(state));
    expect(db.reads).toEqual([1, 2, 3, 4, 2]);

    const none = nodesDb();
    const forgetful = new TestReader({ cacheBytes: 0 });
    for (let i = 0; i < 3; i++) await forgetful.rebuild(none, ref(1));
    expect(none.reads).toEqual([1, 1, 1]);
  });

  it("SC-004: of 100 states asked at once, at most 4 have their nodes read before the thread is done with one", async () => {
    const db = nodesDb();
    const reader = new TestReader({}, true);
    const requests = Array.from({ length: 100 }, (_, state) => reader.rebuild(db, ref(state)));
    await settle();
    expect(MAX_REBUILDS).toBe(4);
    expect(db.reads).toEqual([0, 1, 2, 3]);
    await reader.next();
    expect(db.reads).toEqual([0, 1, 2, 3, 4]);
    for (let i = 0; i < 100; i++) await reader.next();
    // In the order asked, each given its own state.
    expect((await Promise.all(requests)).map((bytes) => bytes[0])).toEqual(Array.from({ length: 100 }, (_, state) => state));
    expect(db.reads).toEqual(Array.from({ length: 100 }, (_, state) => state));
  });

  it("SC-005: a failed rebuild fails the requests waiting for it and no later one, and gives its turn on", async () => {
    const db = nodesDb([9]);
    const reader = new TestReader();
    const missing = await Promise.allSettled([reader.rebuild(db, ref(9)), reader.rebuild(db, ref(9))]);
    for (const result of missing) expect(result).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("has a node that is not stored") } });

    reader.fail = new Error("the thread failed");
    const failed = await Promise.allSettled([1, 1, 2, 3, 4, 5].map((state) => reader.rebuild(db, ref(state))));
    for (const result of failed) expect(result).toEqual({ status: "rejected", reason: reader.fail });
    expect(db.reads).toEqual([9, 1, 2, 3, 4, 5]);
    reader.fail = undefined;
    expect(await reader.rebuild(db, ref(1))).toEqual(bytesOf(1));
    expect(db.reads).toEqual([9, 1, 2, 3, 4, 5, 1]);
  });

  it("SC-005, FR-010: a waiting rebuild whose requests all gave up is not started; one that somebody still waits for is", async () => {
    const db = nodesDb();
    const reader = new TestReader({}, true);
    const busy = [0, 1, 2, 3].map((state) => reader.rebuild(db, ref(state)));
    const over = new AbortController();
    const why = new Error("nobody waits any more");
    const gone = Promise.allSettled([reader.rebuild(db, ref(10), over.signal), reader.rebuild(db, ref(10), over.signal), reader.rebuild(db, ref(11), over.signal)]);
    const stays = reader.rebuild(db, ref(11));
    await settle();
    over.abort(why);
    // At once, while the thread is still held.
    for (const result of await gone) expect(result).toEqual({ status: "rejected", reason: why });
    await expect(reader.rebuild(db, ref(12), over.signal)).rejects.toBe(why);
    for (let i = 0; i < 5; i++) await reader.next();
    await Promise.all([...busy, stays]);
    expect(db.reads).toEqual([0, 1, 2, 3, 11]);
    // Asked again, the state given up is rebuilt.
    const again = reader.rebuild(db, ref(10));
    await settle();
    await reader.next();
    expect(await again).toEqual(bytesOf(10));
  });

  it("refuses a state over maxBytes with a RangeError, and does not keep it", async () => {
    const db = nodesDb();
    const reader = new TestReader({ maxBytes: 8 });
    for (let i = 0; i < 2; i++) await expect(reader.rebuild(db, ref(1))).rejects.toThrow(RangeError);
    expect([db.reads, reader.joined]).toEqual([[1, 1], []]);
  });
});

describe("KeptStates", () => {
  it("SC-003: never holds more than its limit, and does not make room for a state larger than all of it", () => {
    const kept = new KeptStates(10);
    kept.keep("a", new Uint8Array(4));
    kept.keep("b", new Uint8Array(6));
    expect(kept.bytes).toBe(10);
    kept.keep("large", new Uint8Array(11));
    expect([kept.get("large"), kept.bytes]).toEqual([undefined, 10]);
    expect(kept.get("a")).toHaveLength(4);
    kept.keep("c", new Uint8Array(1));
    expect([kept.get("b"), kept.bytes]).toEqual([undefined, 5]);
    // The same state again is counted once.
    kept.keep("c", new Uint8Array(1));
    expect(kept.bytes).toBe(5);
    kept.keep("d", new Uint8Array(10));
    expect([kept.get("a"), kept.get("c"), kept.bytes]).toEqual([undefined, undefined, 10]);
  });
});

/** The contract with 40% of the rows, none of them above `QUIET`. */
const BUSY = new Uint8Array(32).fill(0xb0);
const QUIET = 100_000;
const HEAD = 200_000;
/** `mod-chain`'s index on the table, which starts with the height. */
const BY_HEIGHT = "CREATE INDEX by_height ON core_contract_states.states (height, contract_address);";
const SETUP = `CREATE SCHEMA core_block_commit;
${CORE_BLOCK_COMMIT_MIGRATIONS.map(({ sql }) => sql).join("\n")}
CREATE SCHEMA core_contract_states;
${CONTRACT_STATES_MIGRATIONS.map(({ sql }) => sql).join("\n")}
INSERT INTO core_block_commit.runtimes (height, spec_version, ledger_version) VALUES (0, 1, 'v9');
INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key)
  SELECT decode(repeat('b0', 32), 'hex'), h, sha256(int8send(h)), sha256('z') FROM generate_series(1, ${QUIET}) h;
INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key)
  SELECT sha256(int8send(h % 50)), h, sha256(int8send(-h)), sha256('z') FROM generate_series(${QUIET / 2 + 1}, ${HEAD}) h;
${BY_HEIGHT}
ANALYZE core_contract_states.states;
ANALYZE core_block_commit.runtimes;`;

describe.each(BACKENDS)("the lookup of a contract's last state on $name", (backend) => {
  let db: Database;
  beforeAll(async () => {
    await backend.start();
    ({ db } = await backend.database(SETUP));
  }, 180_000);
  afterAll(async () => {
    await db?.close();
    await backend.stop();
  }, 60_000);

  it("SC-006: reads the primary key for a busy contract that no recent block touched, and gives its last row", async () => {
    await db.read(async (read) => {
      const [explained] = await lookup(read, (sql) => `EXPLAIN (FORMAT JSON) ${sql}`);
      const plan = JSON.stringify(explained);
      expect(plan).toContain("states_pkey");
      expect(plan).not.toContain("by_height");
      expect(await lastStateRow(read, BUSY, BigInt(HEAD))).toMatchObject({ height: BigInt(QUIET), ledger_version: "v9" });
      expect(await lastStateRow(read, BUSY, 7n)).toMatchObject({ height: 7n });
      // Below its first row, and for addresses beside it, no other contract's row is given.
      expect(await lastStateRow(read, BUSY, 0n)).toBeUndefined();
      for (const byte of [0x00, 0xff]) expect(await lastStateRow(read, new Uint8Array(32).fill(byte), BigInt(HEAD)), String(byte)).toBeUndefined();
      const beside = Uint8Array.from(BUSY);
      beside[31] = 0xb1;
      expect(await lastStateRow(read, beside, BigInt(HEAD))).toBeUndefined();
    });
  });

  /** The rows of the lookup's statement as `written` changes it. */
  async function lookup(read: ReadHandle, written: (sql: string) => string): Promise<Record<string, unknown>[]> {
    let rows: Record<string, unknown>[] = [];
    await lastStateRow({ query: async (sql, params) => (rows = await read.query(written(sql as string), params)) }, BUSY, BigInt(HEAD));
    return rows;
  }
});
