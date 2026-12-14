import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { NULLIFIERS, NullifierBuilder } from "../../../src/features/mod-shielded-nullifiers/builder.js";
import { NULLIFIER_COUNTS, NULLIFIERS_AFTER, NULLIFIERS_OF_HEIGHT } from "../../../src/features/mod-shielded-nullifiers/rows.js";
import type { Database } from "../../../src/db/api.js";
import { BACKENDS } from "../../db/backends.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { LEDGER_STATE_SCHEMA, StoredRows, storeRows } from "./stored-rows.js";

/**
 * The submodule's three statements on PostgreSQL and PGlite, over `core_ledger_state.zswap_inputs` as `core-ledger-state`'s
 * migrations make it and its own statement writes it, with rows of other kinds among the nullifiers: each answers as
 * the stand-in read of the other tests does. Then the builder started over the database writes the stand-in's file.
 */

const LAST = 120;
const rows = StoredRows.generated("stored rows", LAST, { sharedEvery: 7 });
const folder = tempFolder();
afterAll(() => folder.done());

/** A statement's rows, the nullifier as hex, for comparing two answers. */
const plain = (answer: Record<string, unknown>[]): Record<string, string>[] =>
  answer.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString("hex") : String(v)])));

const CASES: readonly (readonly [string, string, readonly unknown[]])[] = [
  ["the nullifiers of a height", NULLIFIERS_OF_HEIGHT, [rows.rows[10]!.height]],
  ["the nullifiers of a height with none", NULLIFIERS_OF_HEIGHT, [0]],
  ["from a height's first row", NULLIFIERS_AFTER, [rows.rows[5]!.height, LAST, -1, -1, 4096]],
  ["after a row, a page of 5", NULLIFIERS_AFTER, [rows.rows[20]!.height, LAST, rows.rows[20]!.transactionIndex, rows.rows[20]!.eventIndex, 5]],
  ["up to a last height", NULLIFIERS_AFTER, [0, 40, -1, -1, 4096]],
  ["counts of a range", NULLIFIER_COUNTS, [3, 97]],
  ["counts of an empty range", NULLIFIER_COUNTS, [50, 50]],
];

describe.each(BACKENDS)("mod-shielded-nullifiers' statements on $name", (backend) => {
  let db: Database;
  beforeAll(async () => {
    await backend.start();
    db = (await backend.database(LEDGER_STATE_SCHEMA)).db;
    await storeRows(db, rows, LAST);
  }, 180_000);
  afterAll(async () => {
    await db?.close();
    await backend.stop();
  }, 60_000);

  it.each(CASES)("answer as the stand-in read: %s", async (what, sql, params) => {
    const got = await db.read((read) => read.query(sql, [...params]));
    expect(plain(got)).toEqual(plain(rows.answer(sql, params)));
    if (/none|empty/.test(what)) expect(got).toEqual([]);
    else expect(got.length).toBeGreaterThan(1);
  });

  it("give the builder the stand-in's file: a start, then blocks", async () => {
    const builder = new NullifierBuilder({ pieceBytes: 50 });
    const started = await db.read((read) =>
      builder.start({ module: "mod-shielded", height: 60, first: 0, genesis: "00".repeat(32), read, reads: { read: (body) => db.read(body) }, folder: folder.path + `/${backend.name}`, windowHeights: 20 }),
    );
    for (let h = 61; h <= LAST; h++) await db.read((read) => builder.block({ height: h, read }));
    const file = started.files[NULLIFIERS]!;
    const bytes = await file.snapshot().read(0, file.snapshot().size);
    expect(Buffer.from(bytes).toString("hex")).toBe(Buffer.from(rows.file(LAST)).toString("hex"));
    for (const h of [0, 33, 61, 100, LAST + 1]) expect(await db.read((read) => started.entriesBefore!(NULLIFIERS, h, read)), `before ${h}`).toBe(rows.before(h));
    await builder.close();
  }, 120_000);
});
