import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { DUST_GENERATIONS_MIGRATIONS } from "../../../src/backbone/core-dust-generations/sql.js";
import { UNSHIELDED_MIGRATIONS, type UnshieldedBlockChange, writeUnshieldedBlock } from "../../../src/backbone/core-unshielded/index.js";
import type { Database } from "../../../src/db/api.js";
import { dustInitialNonce } from "../../../src/features/mod-unshielded/dust.js";
import { blockTimeText } from "../../../src/features/mod-unshielded/handlers.js";
import { routesOf } from "../../../src/features/mod-unshielded/routes.js";
import { DEFAULT_LIMIT, MAX_LIMIT, type Output } from "../../../src/features/mod-unshielded/schemas.js";
import { encodeBech32m, encodeUnshieldedAddress } from "../../../src/helpers/bech32m.js";
import { pageCursor } from "../../../src/helpers/page-cursor.js";
import { DEFAULT_RANGE_BOUNDS, RouteError } from "../../../src/modules/route.js";
import { BACKENDS } from "../../db/backends.js";
import { outputOf } from "../../modules/route-output.js";

/**
 * `mod-unshielded`'s two routes over `core_unshielded.outputs` as `core-unshielded` writes it, on PostgreSQL and
 * PGlite: a chain of six blocks (90 to 120) written with the core module's own block write, then read through each
 * route's handler with its input schema.
 * - `getOutputs`: every output of an address in creation order, pages and their cursors, the height and hash read at;
 * - `getChanges`: the outputs created above `since`, then those spent above it, across pages; an output in both is
 *   given twice, the same row;
 * - a pass reads at its first page's height while blocks commit;
 * - each row's Dust registration: null without `core-dust-generations`, else whether a first coin of the read's Dust
 *   era has its nonce;
 * - what each input schema and each cursor refuses.
 *
 * The routes are Preprod's: an address is `mn_addr_preprod1…` text over the owner's 32 bytes.
 */

const PREFIX = "mn_addr_preprod";
const { getOutputs, getChanges } = routesOf(PREFIX);
const withDust = routesOf(PREFIX, true);
/** The owner bytes as a request gives them: the unshielded address text of Preprod. */
const addr = (owner: Uint8Array): string => encodeUnshieldedAddress(PREFIX, owner);

const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const K = hash(0x1f);
const M = hash(0x2e);
const NIGHT = new Uint8Array(32);
const OTHER = hash(0x5c);
const blockHash = (height: bigint): string => hex(hash(Number(height)));

const created = (id: number, owner: Uint8Array, value: bigint, txIndex: number, seq: number, tokenType: Uint8Array = NIGHT): UnshieldedBlockChange => ({
  kind: "created", intentHash: hash(id), outputNo: seq, owner, tokenType, value, txIndex, seq,
});
const spending = (output: UnshieldedBlockChange, txIndex: number): UnshieldedBlockChange => ({ ...output, kind: "spent", txIndex, seq: null });

const o1 = created(0xa1, K, 1_000_000n, 1, 0);
const o2 = created(0xa1, K, 5n, 1, 1);
const m1 = created(0xb1, M, 9n, 2, 0);
const o3 = created(0xa3, K, 7n, 2, 0, OTHER);
const o4 = created(0xa4, K, 400_000n, 0, 0);
const o6 = created(0xa6, K, 60n, 3, 0);
const o5 = created(0xa5, K, 600_000n, 0, 0);
const m2 = created(0xb2, M, 400_000n, 0, 1);

/** The chain: what each block created and spent. Block 100 has no change. */
const CHAIN: readonly (readonly [bigint, readonly UnshieldedBlockChange[]])[] = [
  [90n, [o1, o2, m1]],
  [95n, [spending(o2, 0), o3]],
  [100n, []],
  [110n, [o4]],
  [115n, [o6]],
  [120n, [spending(o1, 0), o5, m2, spending(o6, 4)]],
];

/** A block's time: six seconds a height, block 95 half a second later. */
const timeMs = (height: bigint): bigint => 1_750_000_000_000n + height * 6_000n + (height === 95n ? 500n : 0n);

const SCHEMA = `CREATE SCHEMA core_unshielded;
${(UNSHIELDED_MIGRATIONS[0] as { sql: string }).sql}
CREATE SCHEMA core_block_commit;
CREATE TABLE core_block_commit.blocks (height bigint PRIMARY KEY, hash bytea NOT NULL, block_time timestamptz NOT NULL);
CREATE TABLE core_block_commit.runtimes (height bigint PRIMARY KEY, ledger_version text NOT NULL);
CREATE SCHEMA core_dust_generations;
${(DUST_GENERATIONS_MIGRATIONS[0] as { sql: string }).sql}`;

describe("a block's time in an answer", () => {
  it("is RFC 3339 in UTC, with milliseconds only when it has any", () => {
    expect(blockTimeText(1_764_321_156_000n)).toBe("2025-11-28T09:12:36Z");
    expect(blockTimeText(1_764_321_156_250n)).toBe("2025-11-28T09:12:36.250Z");
  });
});

describe.each(BACKENDS)("mod-unshielded's routes on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  /** A database holding the chain's blocks up to `through`, and a way to write the later ones. */
  async function withChain<T>(through: bigint, body: (db: Database, more: (to: bigint) => Promise<void>) => Promise<T>): Promise<T> {
    const { db } = await backend.database(SCHEMA);
    let at = -1n;
    const more = async (to: bigint): Promise<void> => {
      for (const [height, changes] of CHAIN) {
        if (height <= at || height > to) continue;
        await db.transaction(async (tx) => {
          await writeUnshieldedBlock(tx, height, changes);
          await tx.execute(
            "INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, timestamptz 'epoch' + ($3::bigint::text || ' milliseconds')::interval)",
            [height, hash(Number(height)), timeMs(height)],
          );
        });
        at = height;
      }
    };
    try {
      await more(through);
      return await body(db, more);
    } finally {
      await db.close();
    }
  }

  type Route = typeof getOutputs | typeof getChanges;
  /** `route`'s answer to `input` read at committed height `at`, as its output schema writes it. */
  const ask = (db: Database, route: Route, input: Record<string, unknown>, at = 120n) =>
    db.read(async (read) => {
      const answer = await outputOf(await route.handle(route.input.parse(input) as never, { read, height: at, hash: blockHash(at), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => {} }));
      return z.encode(route.output, answer) as { height: string; hash: string; outputs: Record<string, unknown>[]; nextCursor: string | null };
    });
  const row = (output: UnshieldedBlockChange, height: bigint, spent: [string, number] | null = null, dust: boolean | null = null) => ({
    intentHash: hex(output.intentHash),
    outputNo: output.outputNo,
    tokenType: hex(output.tokenType),
    value: String(output.value),
    height: String(height),
    txIndex: output.txIndex,
    blockTime: blockTimeText(timeMs(height)),
    spentHeight: spent === null ? null : spent[0],
    spentTxIndex: spent === null ? null : spent[1],
    registeredForDustGeneration: dust,
  });
  /** Every page of a pass, by following the cursors. */
  async function pages(db: Database, route: Route, input: Record<string, unknown>, at = 120n) {
    const all: Awaited<ReturnType<typeof ask>>[] = [];
    let cursor: string | null = null;
    do {
      const answer: Awaited<ReturnType<typeof ask>> = await ask(db, route, cursor === null ? input : { ...input, cursor }, at);
      all.push(answer);
      cursor = answer.nextCursor;
    } while (cursor !== null && all.length < 50);
    return all;
  }

  it("getOutputs gives every output of the address in creation order, spent or not, with the height and hash read at", async () => {
    await withChain(120n, async (db) => {
      const answer = await ask(db, getOutputs, { address: addr(K) });
      expect(answer).toEqual({
        height: "120",
        hash: blockHash(120n),
        outputs: [row(o1, 90n, ["120", 0]), row(o2, 90n, ["95", 0]), row(o3, 95n), row(o4, 110n), row(o6, 115n, ["120", 4]), row(o5, 120n)],
        nextCursor: null,
      });
      expect(answer.outputs[2]).toMatchObject({ blockTime: blockTimeText(timeMs(95n)) });
      expect(String(answer.outputs[2]?.blockTime)).toMatch(/\.500Z$/);
      // Another address's rows are its own, and an address with none is an empty list.
      expect((await ask(db, getOutputs, { address: addr(M) })).outputs).toEqual([row(m1, 90n), row(m2, 120n)]);
      expect(await ask(db, getOutputs, { address: addr(hash(0x77)) })).toEqual({ height: "120", hash: blockHash(120n), outputs: [], nextCursor: null });
    });
  });

  it("getOutputs read at a lower committed height shows no output created and no spend made above it", async () => {
    await withChain(120n, async (db) => {
      const answer = await ask(db, getOutputs, { address: addr(K) }, 110n);
      expect(answer).toEqual({ height: "110", hash: blockHash(110n), outputs: [row(o1, 90n), row(o2, 90n, ["95", 0]), row(o3, 95n), row(o4, 110n)], nextCursor: null });
    });
  });

  it("getOutputs pages by limit: a cursor on every page but the last, each row once", async () => {
    await withChain(120n, async (db) => {
      const all = await pages(db, getOutputs, { address: addr(K), limit: 2 });
      expect(all.map((page) => page.outputs.length)).toEqual([2, 2, 2]);
      expect(all.map((page) => page.nextCursor === null)).toEqual([false, false, true]);
      expect(all.flatMap((page) => page.outputs)).toEqual((await ask(db, getOutputs, { address: addr(K) })).outputs);
      // A page that ends exactly at the last row gives no cursor.
      expect((await ask(db, getOutputs, { address: addr(K), limit: 6 })).nextCursor).toBeNull();
      expect((await pages(db, getOutputs, { address: addr(K), limit: 5 })).map((page) => page.outputs.length)).toEqual([5, 1]);
    });
  });

  it("a pass reads at its first page's height while blocks commit, and states that height and its hash on every page", async () => {
    await withChain(110n, async (db, more) => {
      const first = await ask(db, getOutputs, { address: addr(K), limit: 2 }, 110n);
      expect(first).toMatchObject({ height: "110", hash: blockHash(110n), outputs: [row(o1, 90n), row(o2, 90n, ["95", 0])] });
      await more(120n);
      const second = await ask(db, getOutputs, { address: addr(K), limit: 2, cursor: first.nextCursor }, 120n);
      // Block 120 spent o1 and created o5, and block 115 created o6: none of it shows at 110.
      expect(second).toEqual({ height: "110", hash: blockHash(110n), outputs: [row(o3, 95n), row(o4, 110n)], nextCursor: null });
      // The next read of changes since that height returns what changed while it paged.
      const changes = await ask(db, getChanges, { address: addr(K), since: second.height });
      expect(changes.outputs).toEqual([row(o6, 115n, ["120", 4]), row(o5, 120n), row(o1, 90n, ["120", 0]), row(o6, 115n, ["120", 4])]);
    });
  });

  it("getChanges gives the outputs created above since, then those spent above it, and no other; one in both comes twice, the same row", async () => {
    await withChain(120n, async (db) => {
      const answer = await ask(db, getChanges, { address: addr(K), since: "100" });
      expect(answer).toEqual({
        height: "120",
        hash: blockHash(120n),
        // Created above 100, in creation order (o6 with its spend); then spent above 100, by where: o6 again, the same row.
        outputs: [row(o4, 110n), row(o6, 115n, ["120", 4]), row(o5, 120n), row(o1, 90n, ["120", 0]), row(o6, 115n, ["120", 4])],
        nextCursor: null,
      });
      // o2 was created at 90 and spent at 95: not a change since 100, and one since 90 (o3 is created above 90).
      expect(answer.outputs).not.toContainEqual(row(o2, 90n, ["95", 0]));
      expect((await ask(db, getChanges, { address: addr(K), since: 90 })).outputs).toEqual([
        row(o3, 95n), row(o4, 110n), row(o6, 115n, ["120", 4]), row(o5, 120n), row(o2, 90n, ["95", 0]), row(o1, 90n, ["120", 0]), row(o6, 115n, ["120", 4]),
      ]);
      // A client that keeps one row per intent hash and output number drops the repeat: five rows, four outputs changed since 100.
      const keys = new Set(answer.outputs.map((output) => `${output.intentHash}:${output.outputNo}`));
      expect([answer.outputs.length, keys.size]).toEqual([5, 4]);
      // An output created and spent at or below since is in neither part, and getOutputs gives every row once.
      const all = (await ask(db, getOutputs, { address: addr(K) })).outputs;
      expect(new Set(all.map((output) => `${output.intentHash}:${output.outputNo}`)).size).toBe(all.length);
      // Nothing changed after the height read: an empty list that states it.
      expect(await ask(db, getChanges, { address: addr(K), since: "120" })).toEqual({ height: "120", hash: blockHash(120n), outputs: [], nextCursor: null });
      expect((await ask(db, getChanges, { address: addr(hash(0x77)), since: 0 })).outputs).toEqual([]);
    });
  });

  it("getChanges pages across both parts and gives the same rows in the same order, whatever the limit", async () => {
    await withChain(120n, async (db) => {
      const whole = (await ask(db, getChanges, { address: addr(K), since: 90 })).outputs;
      expect(whole).toHaveLength(7);
      for (const limit of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const all = await pages(db, getChanges, { address: addr(K), since: 90, limit });
        expect(all.flatMap((page) => page.outputs), `limit ${limit}`).toEqual(whole);
        expect(all.map((page) => page.outputs.length), `limit ${limit}`).toEqual([...Array(Math.floor(7 / limit)).fill(limit), ...(7 % limit === 0 ? [] : [7 % limit])]);
        expect(all.at(-1)?.nextCursor, `limit ${limit}`).toBeNull();
        for (const page of all) expect(page).toMatchObject({ height: "120", hash: blockHash(120n) });
      }
    });
  });

  it("a wallet that applies getOutputs once and then only getChanges holds the rows a fresh getOutputs gives", async () => {
    await withChain(90n, async (db, more) => {
      const held = new Map<string, Record<string, unknown>>();
      const apply = (outputs: Record<string, unknown>[]) => outputs.forEach((output) => held.set(`${output.intentHash}:${output.outputNo}`, output));
      let synced = "0";
      const take = async (route: Route, input: Record<string, unknown>, at: bigint) => {
        const all = await pages(db, route, { ...input, limit: 2 }, at);
        all.forEach((page) => apply(page.outputs));
        synced = (all[0] as { height: string }).height;
      };
      await take(getOutputs, { address: addr(K) }, 90n);
      for (const height of [95n, 100n, 110n, 115n, 120n]) {
        await more(height);
        await take(getChanges, { address: addr(K), since: synced }, height);
        expect(synced).toBe(String(height));
        const fresh = (await ask(db, getOutputs, { address: addr(K) }, height)).outputs;
        const order = (rows: Record<string, unknown>[]) => [...rows].sort((x, y) => `${x.intentHash}:${x.outputNo}`.localeCompare(`${y.intentHash}:${y.outputNo}`));
        expect(order([...held.values()]), `at ${height}`).toEqual(order(fresh));
      }
    });
  });

  /** Stores the ledger version of each run of the chain, and first coins for o1 (created at 90, spent at 120) and o5 (at 120). */
  async function dustChain(db: Database, runs: readonly (readonly [bigint, string])[]): Promise<void> {
    await db.transaction(async (tx) => {
      for (const [height, ledger] of runs) await tx.execute("INSERT INTO core_block_commit.runtimes (height, ledger_version) VALUES ($1, $2)", [height, ledger]);
      for (const [index, [output, height]] of ([[o1, 90n], [o5, 120n]] as const).entries()) {
        await tx.execute(
          `INSERT INTO core_dust_generations.first_coins (height, tx_index, event_index, logical_segment, physical_segment, initial_value, owner,
             nonce, initial_nonce, creation_time, commitment_index, commitment, generation_index, night_value, generation_leaf)
           VALUES ($1, $2, 0, 0, 0, 0, $3, $3, $4, 0, $5, $3, $5, $6, $3)`,
          [height, output.txIndex, hash(0x99), dustInitialNonce(output.intentHash, output.outputNo), BigInt(index), output.value],
        );
      }
    });
  }

  it("with core-dust-generations, flags each row whose Dust initial nonce has a first coin, and no other", async () => {
    await withChain(120n, async (db) => {
      await dustChain(db, [[90n, "v9"]]);
      expect((await ask(db, withDust.getOutputs, { address: addr(K) })).outputs).toEqual([
        row(o1, 90n, ["120", 0], true), row(o2, 90n, ["95", 0], false), row(o3, 95n, null, false), row(o4, 110n, null, false),
        row(o6, 115n, ["120", 4], false), row(o5, 120n, null, true),
      ]);
      // Both parts of getChanges carry it: o5 created above since, o1 spent above it.
      expect((await ask(db, withDust.getChanges, { address: addr(K), since: "115" })).outputs).toEqual([
        row(o5, 120n, null, true), row(o1, 90n, ["120", 0], true), row(o6, 115n, ["120", 4], false),
      ]);
      // The routes made without the module give null, whatever is stored.
      expect((await ask(db, getOutputs, { address: addr(K) })).outputs.map((output) => output.registeredForDustGeneration)).toEqual(Array(6).fill(null));
    });
  });

  it("counts only first coins of the read's Dust era: one stored before a fork that wipes the Dust state flags nothing after it", async () => {
    await withChain(120n, async (db) => {
      // Ledger 8 to 9 wipes the Dust state: the era read at 120 starts at 110, and o1's first coin is at 90.
      await dustChain(db, [[90n, "v8"], [110n, "v9"]]);
      const flags = async (at: bigint) =>
        (await ask(db, withDust.getOutputs, { address: addr(K) }, at)).outputs.map((output) => [output.intentHash, output.registeredForDustGeneration]);
      expect(await flags(120n)).toEqual([[hex(o1.intentHash), false], [hex(o2.intentHash), false], [hex(o3.intentHash), false], [hex(o4.intentHash), false], [hex(o6.intentHash), false], [hex(o5.intentHash), true]]);
      // Read in its own era, before the fork, it counts.
      expect((await flags(95n))[0]).toEqual([hex(o1.intentHash), true]);
    });
  });

  it("refuses a since above the committed height, and a cursor of another address, another since, the other route or a height not committed", async () => {
    await withChain(120n, async (db) => {
      const refused = async (route: Route, input: Record<string, unknown>, at = 120n): Promise<RouteError> => {
        const error = await ask(db, route, input, at).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(RouteError);
        return error as RouteError;
      };
      expect(await refused(getChanges, { address: addr(K), since: "121" })).toMatchObject({ kind: "out-of-range", code: "since-above-height" });
      const outputsCursor = (await ask(db, getOutputs, { address: addr(K), limit: 1 })).nextCursor as string;
      const changesCursor = (await ask(db, getChanges, { address: addr(K), since: 90, limit: 1 })).nextCursor as string;
      expect(await refused(getOutputs, { address: addr(M), cursor: outputsCursor })).toMatchObject({ kind: "invalid-argument", code: "invalid-request", message: "cursor: not a cursor this route issued for this address" });
      expect(await refused(getChanges, { address: addr(M), since: 90, cursor: changesCursor })).toMatchObject({ kind: "invalid-argument", code: "invalid-request" });
      expect(await refused(getChanges, { address: addr(K), since: 95, cursor: changesCursor })).toMatchObject({ message: "cursor: not a cursor this route issued for this address and since" });
      expect(await refused(getOutputs, { address: addr(K), cursor: changesCursor })).toMatchObject({ code: "invalid-request", message: "cursor: not a cursor of this route" });
      expect(await refused(getChanges, { address: addr(K), since: 90, cursor: outputsCursor })).toMatchObject({ code: "invalid-request" });
      expect(await refused(getOutputs, { address: addr(K), cursor: "bm90IGEgY3Vyc29y" })).toMatchObject({ code: "invalid-request" });
      // A cursor whose pass read at 120, given where only 110 is committed; and one of a height with no block.
      expect(await refused(getOutputs, { address: addr(K), cursor: outputsCursor }, 110n)).toMatchObject({ kind: "out-of-range", code: "height-not-committed" });
      const cursors = pageCursor(z.strictObject({ a: z.string(), h: z.string(), k: z.tuple([z.string(), z.number(), z.number()]) }));
      const noBlock = cursors.encode({ a: addr(K), h: "101", k: ["90", 1, 0] });
      expect(await refused(getOutputs, { address: addr(K), cursor: noBlock })).toMatchObject({ kind: "out-of-range", code: "height-not-committed" });
    });
  });
});

describe("mod-unshielded's input schemas", () => {
  const address = addr(K);
  it("take an unshielded address of the network as Bech32m text, a limit from 1 to 1,000 and a since from 0", () => {
    expect(address).toMatch(/^mn_addr_preprod1[a-z0-9]{58}$/);
    expect(getOutputs.input.parse({ address })).toEqual({ address });
    expect(getOutputs.input.parse({ address, limit: MAX_LIMIT, cursor: "abc_-09" })).toEqual({ address, limit: 1_000, cursor: "abc_-09" });
    expect(getChanges.input.parse({ address, since: "3672000" })).toEqual({ address, since: 3_672_000n });
    expect(getChanges.input.parse({ address, since: 0 })).toEqual({ address, since: 0n });
    expect([DEFAULT_LIMIT, MAX_LIMIT]).toEqual([10, 1_000]);
  });

  it("refuse a malformed address, cursor, height or limit, a missing since and a parameter they do not declare", () => {
    const refusedOutputs = [
      {}, { address: address.toUpperCase() }, { address: address.slice(0, -2) }, { address: address.slice(2) }, { address: `${address}00` },
      // The same 32 bytes as hex, as another network's address, as a Mainnet address and as another kind of address.
      { address: hex(K) }, { address: encodeUnshieldedAddress("mn_addr_preview", K) }, { address: encodeUnshieldedAddress("mn_addr", K) },
      { address: encodeBech32m("mn_shield-addr_preprod", K) }, { address: encodeBech32m(PREFIX, K.slice(1)) },
      { address, limit: 0 }, { address, limit: 1_001 }, { address, limit: 1.5 }, { address, cursor: "" }, { address, cursor: "a b" }, { address, cursor: "x".repeat(2_049) },
      { address, since: 5 }, { address, owner: address },
    ];
    for (const input of refusedOutputs) expect(getOutputs.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
    const refusedChanges = [
      { address }, { address, since: -1 }, { address, since: "-1" }, { address, since: "1.5" }, { address, since: "18446744073709551616" }, { address, since: "abc" },
      { address: "0x12", since: 1 }, { address: hex(K), since: 1 }, { address, since: 1, limit: 0 }, { address, since: 1, other: 1 },
    ];
    for (const input of refusedChanges) expect(getChanges.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
  });

  it("write an answer's value and heights as digits in a string, and refuse a row of another shape", () => {
    const output: Output = {
      intentHash: hex(hash(1)), outputNo: 0, tokenType: hex(NIGHT), value: 340282366920938463463374607431768211455n, height: 3_650_112n, txIndex: 1,
      blockTime: "2026-11-28T09:12:36Z", spentHeight: null, spentTxIndex: null, registeredForDustGeneration: true,
    };
    const answer = { height: 3_705_915n, hash: hex(hash(2)), outputs: [output], nextCursor: null };
    expect(z.encode(getOutputs.output, answer)).toEqual({
      height: "3705915", hash: hex(hash(2)), nextCursor: null,
      outputs: [{ ...output, value: "340282366920938463463374607431768211455", height: "3650112" }],
    });
    expect(getOutputs.output.safeParse({ ...answer, outputs: [{ ...output, owner: address }] }).success).toBe(false);
  });
});
