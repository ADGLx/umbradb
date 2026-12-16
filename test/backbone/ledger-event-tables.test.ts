import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ledgerEventIndexes, writeLedgerEvents } from "../../src/backbone/core-ledger-state/events.js";
import {
  CONTRACT_DEPLOYS_TABLE,
  CORE_LEDGER_STATE_MIGRATIONS,
  OTHER_EVENTS_TABLE,
  ZSWAP_INPUTS_TABLE,
  ZSWAP_OUTPUTS_TABLE,
} from "../../src/backbone/core-ledger-state/sql.js";
import type { Database } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import type { LedgerEvent } from "../../src/ledger/types.js";
import { BACKENDS } from "../db/backends.js";

/**
 * `core-ledger-state`'s ledger event tables (`zswap_inputs`, `zswap_outputs`, `contract_deploys`, `other_events`), on
 * PostgreSQL and PGlite:
 * - an event's `event_index` is its number among its transaction's ledger events, every kind counted: a Dust event
 *   keeps its number and leaves it unused here;
 * - `writeLedgerEvents` writes each event to its kind's table with its place, its segments and its values, read back
 *   as written; a Dust event goes to none of them;
 * - `zswap_outputs` refuses evidence and a ciphertext that disagree, an unknown evidence kind and a ciphertext of
 *   another length than 224 bytes;
 * - a deploy address stored twice, in one block or in two, halts with `duplicate-contract-address`; another
 *   refusal of the same statement is passed on as it is.
 */

const SCHEMA = ["CREATE SCHEMA core_ledger_state;", ...CORE_LEDGER_STATE_MIGRATIONS.map((m) => m.sql)].join("\n");
const CIPHERTEXT = Uint8Array.from({ length: 224 }, (_, i) => (i * 7) & 0xff);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fill = (n: number, length = 32) => new Uint8Array(length).fill(n);

/** An event of `kind` in `transaction` with segments `logical`/`physical` and no values. */
const event = (transaction: number, kind: LedgerEvent["kind"], logical: number, physical: number): LedgerEvent => ({
  transaction,
  kind,
  logicalSegment: logical,
  physicalSegment: physical,
  bytes: Uint8Array.of(transaction),
  nullifier: null,
  commitment: null,
  treeIndex: null,
  contractAddress: null,
  evidence: null,
  ciphertext: null,
  dust: null,
});

/**
 * A block of two transactions with every kind stored here and a Dust event between them in each: transaction 0 is
 * input, Dust spend, output (ciphertext), deploy, parameter change; transaction 1 is Dust first coin, output (public),
 * output (none, contract-owned), input (contract-owned).
 */
const BLOCK: readonly LedgerEvent[] = [
  { ...event(0, "zswap-input", 0, 0), nullifier: fill(1) },
  event(0, "dust-spend-processed", 0, 0),
  { ...event(0, "zswap-output", 1, 2), commitment: fill(2), treeIndex: 0n, evidence: "ciphertext", ciphertext: CIPHERTEXT },
  { ...event(0, "contract-deploy", 1, 2), contractAddress: fill(3) },
  event(0, "param-change", 0, 0),
  event(1, "dust-initial-utxo", 0, 0),
  { ...event(1, "zswap-output", 0, 0), commitment: fill(4), treeIndex: 1n, evidence: "public" },
  { ...event(1, "zswap-output", 2, 1), commitment: fill(5), treeIndex: 2n, evidence: "none", contractAddress: fill(6) },
  { ...event(1, "zswap-input", 2, 1), nullifier: fill(7), contractAddress: fill(6) },
];

const PLACE = "height::int AS h, tx_index AS tx, event_index AS ev, logical_segment AS ls, physical_segment AS ps";

describe("a ledger event's number", () => {
  it("is its number among its transaction's ledger events, every kind counted, from 0", () => {
    expect(ledgerEventIndexes(BLOCK)).toEqual([0, 1, 2, 3, 4, 0, 1, 2, 3]);
    expect(ledgerEventIndexes([])).toEqual([]);
  });
});

describe.each(BACKENDS)("core-ledger-state's ledger event tables on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  async function withDatabase<T>(body: (db: Database, exec: (sql: string) => Promise<void>) => Promise<T>): Promise<T> {
    const { db, exec } = await backend.database(SCHEMA);
    try {
      return await body(db, exec);
    } finally {
      await db.close();
    }
  }

  it("stores each event in its kind's table at its number among its transaction's events, with its segments; a Dust event's number is left unused", async () => {
    await withDatabase(async (db) => {
      await db.transaction((tx) => writeLedgerEvents(tx, 5n, BLOCK));
      const rows = (sql: string) => db.read((read) => read.query(sql));
      expect(await rows(`SELECT ${PLACE}, encode(nullifier, 'hex') AS nullifier, encode(contract_address, 'hex') AS address FROM ${ZSWAP_INPUTS_TABLE} ORDER BY tx_index, event_index`)).toEqual([
        { h: 5, tx: 0, ev: 0, ls: 0, ps: 0, nullifier: hex(fill(1)), address: null },
        { h: 5, tx: 1, ev: 3, ls: 2, ps: 1, nullifier: hex(fill(7)), address: hex(fill(6)) },
      ]);
      expect(
        await rows(
          `SELECT ${PLACE}, encode(commitment, 'hex') AS commitment, tree_index::int AS position, encode(contract_address, 'hex') AS address,
           evidence, encode(ciphertext, 'hex') AS ciphertext FROM ${ZSWAP_OUTPUTS_TABLE} ORDER BY tx_index, event_index`,
        ),
      ).toEqual([
        { h: 5, tx: 0, ev: 2, ls: 1, ps: 2, commitment: hex(fill(2)), position: 0, address: null, evidence: "ciphertext", ciphertext: hex(CIPHERTEXT) },
        { h: 5, tx: 1, ev: 1, ls: 0, ps: 0, commitment: hex(fill(4)), position: 1, address: null, evidence: "public", ciphertext: null },
        { h: 5, tx: 1, ev: 2, ls: 2, ps: 1, commitment: hex(fill(5)), position: 2, address: hex(fill(6)), evidence: "none", ciphertext: null },
      ]);
      expect(await rows(`SELECT ${PLACE}, encode(contract_address, 'hex') AS address FROM ${CONTRACT_DEPLOYS_TABLE}`)).toEqual([
        { h: 5, tx: 0, ev: 3, ls: 1, ps: 2, address: hex(fill(3)) },
      ]);
      expect(await rows(`SELECT ${PLACE}, kind FROM ${OTHER_EVENTS_TABLE}`)).toEqual([{ h: 5, tx: 0, ev: 4, ls: 0, ps: 0, kind: "param-change" }]);
      // A block of Dust events only writes nothing.
      await db.transaction((tx) => writeLedgerEvents(tx, 6n, [event(0, "dust-initial-utxo", 0, 0), event(0, "dust-spend-processed", 0, 0)]));
      for (const table of [ZSWAP_INPUTS_TABLE, ZSWAP_OUTPUTS_TABLE, CONTRACT_DEPLOYS_TABLE, OTHER_EVENTS_TABLE]) {
        expect(await rows(`SELECT count(*)::int AS n FROM ${table} WHERE height = 6`), table).toEqual([{ n: 0 }]);
      }
    });
  });

  it("refuses an output whose evidence and ciphertext disagree, an unknown evidence kind and a ciphertext of another length", async () => {
    await withDatabase(async (_db, exec) => {
      const b = (length: number): string => `'\\x${"ab".repeat(length)}'`;
      const output = (index: number, evidence: string, ciphertext: string): string =>
        `INSERT INTO ${ZSWAP_OUTPUTS_TABLE} (height, tx_index, event_index, logical_segment, physical_segment, commitment, tree_index, evidence, ciphertext)
         VALUES (5, ${index}, 0, 0, 0, ${b(32)}, ${index}, ${evidence}, ${ciphertext})`;
      const refused: [string, string][] = [
        [output(0, "'ciphertext'", "NULL"), "zswap_outputs_check"],
        [output(1, "'public'", b(224)), "zswap_outputs_check"],
        [output(2, "'none'", b(224)), "zswap_outputs_check"],
        [output(3, "'other'", "NULL"), "zswap_outputs_evidence_check"],
        [output(4, "NULL", "NULL"), "null value in column \"evidence\""],
        [output(5, "'ciphertext'", b(223)), "zswap_outputs_ciphertext_check"],
        [output(6, "'ciphertext'", b(225)), "zswap_outputs_ciphertext_check"],
      ];
      for (const [sql, constraint] of refused) await expect(exec(sql), sql).rejects.toThrow(constraint);
      await exec(output(10, "'ciphertext'", b(224)));
      await exec(output(11, "'none'", "NULL"));
      await exec(output(12, "'public'", "NULL"));
    });
  });

  it("halts a deploy address stored twice, in one block or two, with duplicate-contract-address; another refusal passes as it is", async () => {
    await withDatabase(async (db) => {
      const deploy = (transaction: number, address: Uint8Array): LedgerEvent => ({ ...event(transaction, "contract-deploy", 0, 0), contractAddress: address });
      const failureOf = async (height: bigint, events: LedgerEvent[]): Promise<unknown> => {
        try {
          await db.transaction((tx) => writeLedgerEvents(tx, height, events));
        } catch (error) {
          return error;
        }
        return undefined;
      };
      expect(await failureOf(5n, [deploy(0, fill(9))])).toBeUndefined();
      for (const [height, events] of [
        [6n, [deploy(0, fill(8)), deploy(0, fill(9))]],
        [7n, [deploy(0, fill(10)), deploy(1, fill(10))]],
      ] as const) {
        const error = await failureOf(height, [...events]);
        expect(error, `${height}`).toBeInstanceOf(UmbraError);
        expect((error as UmbraError).code).toBe("duplicate-contract-address");
        expect((error as UmbraError).message).toMatch(new RegExp(`^the block at height ${height} deploys a contract at an address ${CONTRACT_DEPLOYS_TABLE} already holds`));
        expect((error as UmbraError).details).toMatchObject({ height });
        expect(((error as UmbraError).cause as UmbraError).details).toMatchObject({ sqlstate: "23505", constraint: "contract_deploys_contract_address_key" });
      }
      // Nothing of the halted blocks is stored.
      expect(await db.read((read) => read.query(`SELECT height::int AS h FROM ${CONTRACT_DEPLOYS_TABLE}`))).toEqual([{ h: 5 }]);
      // An address of another length: the check refuses it, and its error is passed on with its own code.
      const other = await failureOf(8n, [deploy(0, fill(11, 31))]);
      expect(other).toBeInstanceOf(UmbraError);
      expect((other as UmbraError).code).not.toBe("duplicate-contract-address");
      expect((other as UmbraError).details).toMatchObject({ sqlstate: "23514" });
    });
  });
});
