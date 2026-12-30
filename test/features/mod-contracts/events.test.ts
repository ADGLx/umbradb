import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { contractLogsBlock } from "../../../src/backbone/contract-logs/contract-logs.js";
import { CONTRACT_LOGS_MIGRATIONS } from "../../../src/backbone/contract-logs/sql.js";
import { CORE_BLOCK_COMMIT_MIGRATIONS } from "../../../src/backbone/core-block-commit/sql.js";
import { CORE_BLOCK_PARSED_MIGRATIONS } from "../../../src/backbone/core-block-parsed/sql.js";
import type { Database } from "../../../src/db/api.js";
import { decodeEventFields } from "../../../src/features/mod-contracts/decode.js";
import type { StateSource } from "../../../src/features/mod-contracts/handlers.js";
import { MOD_CONTRACTS, MOD_CONTRACTS_EVENTS } from "../../../src/features/mod-contracts/mod-contracts.js";
import { routesOf } from "../../../src/features/mod-contracts/routes.js";
import { EventFields, EventMessage } from "../../../src/features/mod-contracts/schemas.js";
import type { ProcessContext } from "../../../src/modules/declaration.js";
import type { LogEventType } from "../../../src/ledger/types.js";
import { DEFAULT_RANGE_BOUNDS, RouteError } from "../../../src/modules/route.js";
import { BACKENDS } from "../../db/backends.js";
import { DECODER_CASES } from "./decoder-cases.js";
import { outputOf } from "../../modules/route-output.js";

/**
 * `mod-contracts`' `getEvents` over `contract_logs.logs` and `contract_logs.unresolved`, on PostgreSQL and PGlite: the
 * tables created by their owners' migrations and filled with 50 blocks of logs of two contracts (X with five a block,
 * 250 in all, and Y with two), unresolved log sites of each, and a runtime upgrade at 25. The route runs through its
 * handler with its input schema, and its answer is written with its output schema.
 *
 * - Pages in `(height, txIndex, logIndex)` order, a cursor on every page but the last, each event once;
 * - `types`, `fromHeight` and `toHeight` select, and travel in the cursor;
 * - a pass shows no event above its first page's committed height while blocks commit;
 * - each event's fields decoded and its logged bytes, and an event whose data does not decode keeps its place;
 * - `unresolvedSites` counts each of the contract's sites in the positions the pass covers once;
 * - the refusals: `empty-range`, `cursor-mismatch`, `invalid-cursor`, `height-ahead`, and the input schema's;
 * - the topic `contracts.events`: its messages of each block, from the block items the rows were written from, equal
 *   the route's events, field for field.
 */

const HEAD = 50n;
const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const blockHash = (height: bigint): Uint8Array => hash(Number(height));
const txHash = (height: bigint, txIndex: number): Uint8Array => hash(0x80 + txIndex).map((b, i) => (i === 0 ? Number(height) : b));
const X = hash(0xaa);
const Y = hash(0xbb);
const TRANSFER = new TextEncoder().encode("transfer");
const NOT_UTF8 = Uint8Array.of(0xff, 0xfe);
const SPEC_A = 2_001_100;
const SPEC_B = 2_001_200;

/** The first recorded case with fields of each type: its stored data. */
const DATA = new Map(DECODER_CASES.filter((c) => c.expected.fields !== null && c.version === 1).reverse().map((c) => [c.eventType, c.data]));
/** The logged bytes of each recorded case's stored data: its atom. */
const ATOM = new Map(DECODER_CASES.map((c) => [c.data, c.atom]));
const TYPES = [...DATA.keys()].sort();

interface Log {
  readonly height: bigint;
  readonly txIndex: number;
  readonly logIndex: number;
  readonly contract: Uint8Array;
  readonly eventType: LogEventType;
  readonly version: number;
  readonly data: Uint8Array;
}

/**
 * Block h's log sites: X at 0, 2 (transaction 0) and 3, 4, 5 (transaction 1); Y at 1 and 6; at 7 an unresolved site
 * of X at 10, 20 and 30, and of Y at 15. X's log at (40, 4) is of version 2, and its log at (41, 5) a `ShieldedSpend`
 * whose data is no cell.
 */
function logsOf(height: bigint): Log[] {
  const out: Log[] = [];
  for (const [logIndex, contract] of [[0, X], [1, Y], [2, X], [3, X], [4, X], [5, X], [6, Y]] as const) {
    const n = Number(height) * 7 + logIndex;
    const eventType = TYPES[n % TYPES.length] as LogEventType;
    let version = 1;
    let data = DATA.get(eventType) as Uint8Array;
    let type = eventType;
    if (height === 40n && logIndex === 4) version = 2;
    if (height === 41n && logIndex === 5) {
      type = "ShieldedSpend";
      data = Uint8Array.of(1, 2, 3);
    }
    out.push({ height, txIndex: logIndex < 3 ? 0 : 1, logIndex, contract, eventType: type, version, data });
  }
  return out;
}
const UNRESOLVED: readonly (readonly [bigint, Uint8Array])[] = [[10n, X], [15n, Y], [20n, X], [30n, X]];

const sql = (migrations: readonly { sql: string }[], at = 0) => (migrations[at] as { sql: string }).sql;
const SCHEMA = `CREATE SCHEMA core_block_commit;
${sql(CORE_BLOCK_COMMIT_MIGRATIONS)}
CREATE SCHEMA core_block_parsed;
${sql(CORE_BLOCK_PARSED_MIGRATIONS)}
CREATE SCHEMA contract_logs;
${sql(CONTRACT_LOGS_MIGRATIONS)}
${sql(CONTRACT_LOGS_MIGRATIONS, 1)}
${sql(CONTRACT_LOGS_MIGRATIONS, 2)}
CREATE INDEX ON contract_logs.logs (contract_address, height, tx_index, log_index);`;

/** Writes blocks `from` to `to` with their transactions, logs and unresolved sites. */
async function writeBlocks(db: Database, from: bigint, to: bigint): Promise<void> {
  await db.transaction(async (tx) => {
    for (let height = from; height <= to; height++) {
      await tx.execute("INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, now())", [height, blockHash(height)]);
      if (height === 0n || height === 25n) {
        await tx.execute("INSERT INTO core_block_commit.runtimes (height, spec_version, ledger_version) VALUES ($1, $2, 'v9')", [height, height === 0n ? SPEC_A : SPEC_B]);
      }
      for (const txIndex of [0, 1]) {
        await tx.execute(
          "INSERT INTO core_block_parsed.transactions (height, tx_index, size, event_index, phase_index, tx_hash, kind, outcome) VALUES ($1, $2, 100, $3, $3, $4, 'regular', 'success')",
          [height, txIndex, height === 0n ? null : txIndex, txHash(height, txIndex)],
        );
      }
      if (height === 0n) continue;
      for (const log of logsOf(height)) {
        await tx.execute(
          `INSERT INTO contract_logs.logs (height, tx_index, log_index, contract_address, entry_point, logical_segment, log_version, event_type, data, physical_segment)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [height, log.txIndex, log.logIndex, log.contract, log.contract === X ? TRANSFER : NOT_UTF8, log.txIndex, log.version, log.eventType, log.data, log.txIndex + 1],
        );
      }
      for (const [at, contract] of UNRESOLVED) {
        if (at !== height) continue;
        await tx.execute(
          `INSERT INTO contract_logs.unresolved (height, tx_index, log_index, contract_address, entry_point, reason, segment, fallible, call_index, op_index)
           VALUES ($1, 1, 7, $2, $3, 'not-a-literal', 0, false, 0, 9)`,
          [height, contract, TRANSFER],
        );
      }
    }
  });
}

/** X's logs from `from` to `to`, of `types`, in position order. */
const expectedOf = (from = 1n, to = HEAD, types?: readonly string[]): Log[] => {
  const out: Log[] = [];
  for (let height = from; height <= to; height++) {
    if (height === 0n) continue;
    out.push(...logsOf(height).filter((log) => log.contract === X && (types === undefined || types.includes(log.eventType))));
  }
  return out;
};
const position = (log: object): string => {
  const { height, txIndex, logIndex } = log as Record<string, unknown>;
  return `${String(height)}/${String(txIndex)}/${String(logIndex)}`;
};

type Answer = {
  height: string;
  hash: string;
  events: Record<string, unknown>[];
  nextCursor: string | null;
  unresolvedSites: number;
};

const { getEvents } = routesOf({ states: {} as StateSource, parametersAt: async () => null });

const context: ProcessContext = {
  items: new Map(),
  revisions: [{ start: 0n, stop: null, version: "0.10.0", settings: {} }],
  publish: () => undefined,
  provided: () => false,
};

describe.each(BACKENDS)("mod-contracts' getEvents on $name", (backend) => {
  let db: Database;
  beforeAll(async () => {
    await backend.start();
    ({ db } = await backend.database(SCHEMA));
    await writeBlocks(db, 0n, 30n);
  }, 180_000);
  afterAll(async () => {
    await db?.close();
    await backend.stop();
  }, 60_000);

  /** The answer to `input` read at committed height `at`, as the output schema writes it. */
  const ask = (input: Record<string, unknown>, at = HEAD) =>
    db.read(async (read) => {
      const answer = await outputOf(await getEvents.handle(getEvents.input.parse(input), { read, height: at, hash: hex(blockHash(at)), range: DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } }));
      return z.encode(getEvents.output, answer) as unknown as Answer;
    });
  /** Every page of a pass from `input`, following the cursors; `at` gives each page's committed height. */
  async function pass(input: Record<string, unknown>, at: (page: number) => bigint = () => HEAD, between?: (page: number) => Promise<void>) {
    const pages: Answer[] = [];
    let cursor: string | null = null;
    do {
      const answer: Answer = await ask(cursor === null ? input : { address: input.address, cursor, ...(input.limit === undefined ? {} : { limit: input.limit }) }, at(pages.length));
      pages.push(answer);
      cursor = answer.nextCursor;
      if (cursor !== null) await between?.(pages.length);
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

  it("pages a contract's 250 events in (height, txIndex, logIndex) order, 100 a page, the last page's cursor null, each unresolved site counted once", async () => {
    await writeBlocks(db, 31n, HEAD);
    const pages = await pass({ address: hex(X), limit: 100 });
    expect(pages.map((page) => page.events.length)).toEqual([100, 100, 50]);
    expect(pages.map((page) => page.nextCursor === null)).toEqual([false, false, true]);
    expect(pages.flatMap((page) => page.events).map(position)).toEqual(expectedOf().map(position));
    // X's sites at (10, 7), (20, 7) and (30, 7); Y's at 15 is not X's. The first page ends at (20, 5), the second at (40, 5).
    expect(pages.map((page) => page.unresolvedSites)).toEqual([1, 2, 0]);
    expect(pages.every((page) => page.height === "50" && page.hash === hex(blockHash(50n)))).toBe(true);
    // Without a limit, 10 a page, and the cursors lead to the rest.
    expect((await ask({ address: hex(X) })).events).toHaveLength(10);
    expect((await pass({ address: hex(X) })).flatMap((page) => page.events).map(position)).toEqual(expectedOf().map(position));
    // A contract with no log answers an empty page.
    expect(await ask({ address: hex(hash(0x77)) })).toEqual({ height: "50", hash: hex(blockHash(50n)), events: [], nextCursor: null, unresolvedSites: 0 });
  });

  it("gives each event's place, block, transaction, protocol version, entry point, segments, version, type, fields and data", async () => {
    const [first] = (await ask({ address: hex(X), limit: 1 })).events;
    const log = expectedOf()[0] as Log;
    expect(first).toEqual({
      height: "1",
      txIndex: 0,
      logIndex: 0,
      txHash: hex(txHash(1n, 0)),
      blockHash: hex(blockHash(1n)),
      protocolVersion: SPEC_A,
      entryPoint: { hex: hex(TRANSFER), utf8: "transfer" },
      logicalSegment: 0,
      physicalSegment: 1,
      version: 1,
      eventType: log.eventType,
      fields: z.encode(EventFields, decodeEventFields(log.eventType, 1, log.data).fields as never),
      data: hex(ATOM.get(log.data) as Uint8Array),
    });
    expect(first?.data).not.toEqual(hex(log.data));
    const all = (await pass({ address: hex(X), limit: 1000 })).flatMap((page) => page.events);
    expect(all.find((e) => e.height === "26")).toMatchObject({ protocolVersion: SPEC_B });
    // An event whose fields do not decode keeps its place, and its logged bytes when its data holds a cell of one atom.
    const unknownVersion = all.find((e) => position(e) === "40/1/4");
    expect(unknownVersion).toMatchObject({ version: 2, fields: null, fieldsError: "unknown-version" });
    expect(unknownVersion?.data).toMatch(/^0x(?:[0-9a-f]{2})+$/);
    expect(all.find((e) => position(e) === "41/1/5")).toMatchObject({ eventType: "ShieldedSpend", fields: null, fieldsError: "unknown-serialization", data: null });
    expect(all.filter((e) => e.fields !== null).every((e) => !("fieldsError" in e))).toBe(true);
    // Y's entry point is not UTF-8.
    expect((await ask({ address: hex(Y), limit: 1 })).events[0]?.entryPoint).toEqual({ hex: hex(NOT_UTF8), utf8: null });
  });

  it("selects by types and by heights, inclusive, and carries the selection in the cursor", async () => {
    const misc = await pass({ address: hex(X), types: "Misc", limit: 3 });
    expect(misc.flatMap((page) => page.events).map(position)).toEqual(expectedOf(1n, HEAD, ["Misc"]).map(position));
    expect(misc.flatMap((page) => page.events).every((e) => e.eventType === "Misc")).toBe(true);
    // Sites have no type: the pass counts X's three, whatever the types.
    expect(misc.reduce((n, page) => n + page.unresolvedSites, 0)).toBe(3);
    const two = await pass({ address: hex(X), types: "UnshieldedReceive,Misc", fromHeight: "10", toHeight: 20, limit: 4 });
    expect(two.flatMap((page) => page.events).map(position)).toEqual(expectedOf(10n, 20n, ["Misc", "UnshieldedReceive"]).map(position));
    expect(two.reduce((n, page) => n + page.unresolvedSites, 0)).toBe(2);
    expect((await pass({ address: hex(X), fromHeight: "21", toHeight: "29", limit: 100 })).flatMap((p) => [p.unresolvedSites])).toEqual([0]);
    expect((await ask({ address: hex(X), fromHeight: "30", toHeight: "30" })).events.map(position)).toEqual(expectedOf(30n, 30n).map(position));
  });

  it("clamps toHeight to the committed height, and gives an empty page for a fromHeight above it", async () => {
    const answer = await ask({ address: hex(X), fromHeight: "18", toHeight: "999999", limit: 100 }, 20n);
    expect(answer.height).toBe("20");
    expect(answer.events.map(position)).toEqual(expectedOf(18n, 20n).map(position));
    expect(await ask({ address: hex(X), fromHeight: "21" }, 20n)).toEqual({ height: "20", hash: hex(blockHash(20n)), events: [], nextCursor: null, unresolvedSites: 0 });
  });

  it("shows no event above the first page's committed height on any later page of the pass, while blocks commit", async () => {
    const pages = await pass({ address: hex(X), limit: 40 }, (page) => (page === 0 ? 30n : HEAD));
    expect(pages.flatMap((page) => page.events).map(position)).toEqual(expectedOf(1n, 30n).map(position));
    // Each page states its own read.
    expect(pages.map((page) => page.height)).toEqual(["30", "50", "50", "50"]);
    expect(pages.reduce((n, page) => n + page.unresolvedSites, 0)).toBe(3);
  });

  it("refuses an empty range, a selection beside a cursor, another address's cursor, text no cursor, and a cursor of a pass above the committed height", async () => {
    expect(await refusal({ address: hex(X), fromHeight: "10", toHeight: "9" })).toEqual({ kind: "invalid-argument", code: "empty-range" });
    const { nextCursor } = await ask({ address: hex(X), limit: 2 });
    expect(await refusal({ address: hex(Y), cursor: nextCursor })).toEqual({ kind: "invalid-argument", code: "cursor-mismatch" });
    for (const beside of [{ types: "Misc" }, { fromHeight: "0" }, { toHeight: "50" }]) {
      expect(await refusal({ address: hex(X), cursor: nextCursor, ...beside })).toEqual({ kind: "invalid-argument", code: "cursor-mismatch" });
    }
    expect(await refusal({ address: hex(X), cursor: "bm90LWEtY3Vyc29y" })).toEqual({ kind: "invalid-argument", code: "invalid-cursor" });
    expect(await refusal({ address: hex(X), cursor: nextCursor }, 49n)).toEqual({ kind: "out-of-range", code: "height-ahead" });
  });

  it("FR-023: each contracts.events message, without its address, equals the getEvents item at the same position, field for field", async () => {
    // The module's messages of blocks 1 to 50, from the block items the stored rows were written from.
    const messages: Record<string, unknown>[] = [];
    for (let height = 1n; height <= HEAD; height++) {
      const logs = logsOf(height).map((log) => ({
        transaction: log.txIndex,
        index: log.logIndex,
        address: log.contract,
        entryPoint: log.contract === X ? TRANSFER : NOT_UTF8,
        logicalSegment: log.txIndex,
        physicalSegment: log.txIndex + 1,
        version: log.version,
        eventType: log.eventType,
        data: log.data,
      }));
      const b = {
        height,
        hash: blockHash(height),
        parentHash: blockHash(height - 1n),
        items: new Map<string, unknown>([
          ["contract-states", []],
          ["contract-logs", contractLogsBlock(logs)],
          ["block-parsed", { ledger: "v9", transactions: [0, 1].map((index) => ({ index, hash: txHash(height, index) })) }],
          ["block-header", { specVersion: height < 25n ? SPEC_A : SPEC_B, timestampMs: 0n }],
        ]),
        settings: {},
        active: () => true,
        refetch: false,
      };
      const topics = { emit: (topic: unknown, value: unknown) => topic === MOD_CONTRACTS_EVENTS && messages.push(z.encode(EventMessage, value as EventMessage) as Record<string, unknown>) };
      await MOD_CONTRACTS.points["on-db-write"]?.(context, b, {} as never, topics as never);
    }
    expect(messages).toHaveLength(Number(HEAD) * 7);
    for (const contract of [X, Y]) {
      const items = (await pass({ address: hex(contract), limit: 1000 })).flatMap((page) => page.events);
      const own = messages.filter((message) => message.address === hex(contract)).map(({ address: _, ...event }) => event);
      expect(own).toEqual(items);
      expect(items.length).toBeGreaterThan(0);
    }
    // The undecodable ones too.
    expect(messages.find((message) => position(message) === "41/1/5")).toMatchObject({ fields: null, fieldsError: "unknown-serialization" });
  });

  it("gives a null physicalSegment for a row stored before the column", async () => {
    const earlier = hash(0xcc);
    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO contract_logs.logs (height, tx_index, log_index, contract_address, entry_point, logical_segment, log_version, event_type, data)
         VALUES (3, 0, 90, $1, $2, 0, 1, 'Misc', $3)`,
        [earlier, TRANSFER, DATA.get("Misc")],
      );
    });
    const { events } = await ask({ address: hex(earlier) });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ height: "3", logIndex: 90, logicalSegment: 0, physicalSegment: null });
  });
});

describe("mod-contracts' getEvents input schema", () => {
  const address = `0x${"5c".repeat(32)}`;

  it("takes types as names separated by commas, heights as digits, a limit of 1 to 1,000", () => {
    expect(getEvents.input.parse({ address, types: "Misc,UnshieldedReceive", fromHeight: "1", toHeight: 9, limit: 1000 })).toEqual({
      address,
      types: ["Misc", "UnshieldedReceive"],
      fromHeight: 1n,
      toHeight: 9n,
      limit: 1000,
    });
  });

  it("refuses empty, repeated or unknown types, a limit outside 1 to 1,000, a malformed cursor and an undeclared parameter", () => {
    for (const types of ["", "Misc,Misc", "Transfer", "Misc,", "misc"]) expect(getEvents.input.safeParse({ address, types }).success, types).toBe(false);
    for (const limit of [0, 1001, 1.5]) expect(getEvents.input.safeParse({ address, limit }).success, String(limit)).toBe(false);
    for (const cursor of ["", "a b", "x".repeat(2049)]) expect(getEvents.input.safeParse({ address, cursor }).success).toBe(false);
    expect(getEvents.input.safeParse({ address, height: "1" }).success).toBe(false);
    expect(getEvents.input.safeParse({ address: address.toUpperCase().replace("0X", "0x") }).success).toBe(false);
  });
});
