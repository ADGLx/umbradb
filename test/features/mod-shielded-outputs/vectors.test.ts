import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { MOD_SHIELDED_OUTPUTS } from "../../../src/features/mod-shielded-outputs/mod-shielded-outputs.js";
import {
  bytesOfCells,
  IPIR_SP_1,
  parseManifest,
  placeKey,
  placeRecord,
  readRecord,
  readRecordParts,
  rebuildElements,
  recordOfRow,
} from "../../../src/private-sync/tables/index.js";
import { StandInEngine, type StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { manifestAt, startChain } from "../mod-shielded-commitments/chain-harness.js";
import { scan } from "../mod-shielded-commitments/scan.js";
import { standInShielded } from "../mod-shielded/harness.js";
import { FIXTURE_HEAD, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { fixtureOutputs } from "./sync.js";
import { coinOf, commitmentOf, padsOf, settle } from "./wallet.js";

/**
 * The vectors of the read record (`test/private-sync/vectors/read-record/`), checked with the table layer's pure
 * functions and the test wallet's half alone: no chain is run.
 *
 * - `records.json`'s fixture-chain part: each output's record from its commitment and ciphertext.
 * - `decrypt.json`: for the fixture chain's two wallets, each output's pads from the entry's point and the wallet's
 *   secret, the elements rebuilt from the record, the coin decrypted and its commitment; and the other wallet's outputs,
 *   which settle to nothing.
 * - `rows.json`: the table of `commitments` at the fixture chain's head, a record's place, its row's cells as an answer
 *   decodes them and the record cut from them; and the spec's worked examples of a record's place.
 *
 * `UMBRADB_WRITE_VECTORS=1` writes the fixture-chain parts again from one run of the fixture chain in the process (the
 * chain draws its nonces and points at each build, so the three files are written together).
 */

const VECTORS = new URL("../../private-sync/vectors/read-record/", import.meta.url);
const read = <T>(name: string): T => JSON.parse(readFileSync(new URL(name, VECTORS), "utf8")) as T;
const write = (name: string, value: unknown): void => writeFileSync(new URL(name, VECTORS), `${JSON.stringify(value, null, 2)}\n`);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));

interface RecordVector {
  readonly source: string;
  readonly height: number;
  readonly position: number;
  readonly commitment: string;
  readonly evidence: string;
  readonly ciphertext: string | null;
  readonly record: string;
}

interface DecryptVector {
  readonly wallets: readonly {
    readonly name: string;
    readonly stream: string;
    readonly secret: string;
    readonly coinPublicKey: string;
    readonly outputs: readonly {
      readonly position: number;
      readonly entry: string;
      readonly record: string;
      readonly pads: readonly string[];
      readonly elements: readonly string[];
      readonly coin: { readonly nonce: string; readonly type: string; readonly value: string };
      readonly commitment: string;
    }[];
    readonly others: readonly { readonly position: number; readonly entry: string; readonly record: string; readonly reason: string }[];
  }[];
}

interface Place {
  readonly table: number;
  readonly index: number;
  readonly block: number;
  readonly row: number;
  readonly slot: number;
  readonly firstColumn: number;
  readonly lastColumn: number;
}

interface RowsVector {
  readonly height: number;
  readonly commitments: Record<string, unknown>;
  readonly position: number;
  readonly place: Place;
  readonly cells: string;
  readonly record: string;
  readonly examples: readonly { readonly what: string; readonly rows: number; readonly tables: number; readonly position: number; readonly place: Place }[];
}

const placeOf = (rows: number, tables: number, key: number): Place => {
  const p = placeRecord(IPIR_SP_1, 98, { rows, tables }, key);
  return { table: p.table, index: p.index, block: p.firstBlock, row: p.row, slot: p.slot, firstColumn: p.firstColumn, lastColumn: p.lastColumn };
};

const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";

describe.skipIf(WRITE)("the read record's vectors", () => {
  it("records.json: each fixture chain output's record is readRecord of its commitment and ciphertext, one without a ciphertext among them", () => {
    const fixture = read<{ readonly fixtureChain: readonly RecordVector[] }>("records.json").fixtureChain;
    expect(fixture.length).toBe(15);
    expect(fixture.filter((o) => o.ciphertext === null).length).toBe(1);
    for (const o of fixture) {
      expect(hex(readRecord(fromHex(o.commitment), o.ciphertext === null ? null : fromHex(o.ciphertext))), `position ${o.position}`).toBe(o.record);
    }
  });

  it("decrypt.json: each wallet's pads, rebuilt elements, coin and commitment; the other wallet's records settle to nothing", () => {
    const vector = read<DecryptVector>("decrypt.json");
    expect(vector.wallets.map((w) => [w.name, w.outputs.length, w.others.length])).toEqual([
      ["A", 9, 5],
      ["B", 5, 9],
    ]);
    for (const w of vector.wallets) {
      const keys = { secret: fromHex(w.secret), coinPublicKey: w.coinPublicKey };
      for (const o of w.outputs) {
        const at = `${w.name}'s output ${o.position}`;
        const entry = fromHex(o.entry);
        const pads = padsOf(entry.subarray(0, 32), keys.secret)!;
        expect(o.pads, at).toEqual(Array.from({ length: 6 }, (_, i) => hex(pads.subarray(32 * i, 32 * i + 32))));
        // Pad 0 is element 0, whose first 4 bytes are the entry's.
        expect(o.pads[0]!.slice(0, 8), at).toBe(o.entry.slice(64));
        const elements = rebuildElements(readRecordParts(fromHex(o.record)).elements!, pads);
        expect(o.elements, at).toEqual(Array.from({ length: 5 }, (_, i) => hex(elements.subarray(32 * i, 32 * i + 32))));
        const coin = coinOf(elements, pads)!;
        expect({ ...coin, value: coin.value.toString() }, at).toEqual(o.coin);
        expect(commitmentOf(coin, keys.coinPublicKey), at).toBe(o.commitment);
        expect(o.commitment.slice(0, 32), at).toBe(o.record.slice(0, 32));
        expect(settle(entry, fromHex(o.record), keys), at).toMatchObject({ commitment: o.commitment });
      }
      for (const o of w.others) {
        const settled = settle(fromHex(o.entry), fromHex(o.record), keys);
        expect(settled, `${w.name} with position ${o.position}`).toEqual({ reason: o.reason });
      }
    }
  }, 60_000);

  it("rows.json: a record's place, its row's cells as an answer decodes them, and the record cut from them; the spec's worked examples", () => {
    const vector = read<RowsVector>("rows.json");
    const manifestEntry = vector.commitments as { rows: number; tables: number; cols: number; entries: number };
    expect(placeOf(manifestEntry.rows, manifestEntry.tables, vector.position)).toEqual(vector.place);
    const cellBytes = fromHex(vector.cells);
    expect(cellBytes.length).toBe(2 * manifestEntry.cols);
    const cells = new Uint16Array(cellBytes.buffer, cellBytes.byteOffset, manifestEntry.cols);
    expect(hex(recordOfRow(IPIR_SP_1, 98, { rows: manifestEntry.rows, tables: manifestEntry.tables }, vector.position, cells))).toBe(vector.record);
    const fixture = read<{ readonly fixtureChain: readonly RecordVector[] }>("records.json").fixtureChain;
    expect(vector.record).toBe(fixture.find((o) => o.position === vector.position)!.record);
    // Every record of the row is there, side by side: 41 a row of a column block.
    for (const o of fixture) {
      const place = placeOf(manifestEntry.rows, manifestEntry.tables, o.position);
      if (place.row === vector.place.row) expect(hex(bytesOfCells(cells.subarray(place.firstColumn, place.lastColumn + 1), 98))).toBe(o.record);
    }
    for (const e of vector.examples) expect(placeOf(e.rows, e.tables, e.position), e.what).toEqual(e.place);
  });
});

describe.skipIf(!WRITE)("the read record's vectors, written again", () => {
  const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;

  it("writes the fixture-chain parts from one run of the fixture chain", async () => {
    await backend.start();
    const folder = tempFolder();
    try {
      const chain = await fixtureChain();
      const db = await backend.database();
      const engine = new StandInEngine({ profile: IPIR_SP_1 });
      const run = await startChain(db, chain.scenario.records, [standInShielded(engine), MOD_SHIELDED_COMMITMENTS, MOD_SHIELDED_OUTPUTS], {
        "mod-shielded": { folder: folder.path, chunks: { commitments: 2000 } },
      });
      try {
        await manifestAt(run, FIXTURE_HEAD);
        const manifest = parseManifest("mod-shielded", Buffer.from((await run.get(`/mod-shielded/${FIXTURE_HEAD}/manifest`)).bytes).toString("utf8"));
        const outputs = await fixtureOutputs(db);
        const evidence = new Map((await db.query("SELECT tree_index::int AS p, evidence FROM core_ledger_state.zswap_outputs")).map((r) => [Number(r.p), String(r.evidence)]));
        const records = outputs.map((o) => ({
          source: "fixture chain",
          height: o.height,
          position: o.position,
          commitment: o.commitment,
          evidence: evidence.get(o.position)!,
          ciphertext: o.ciphertext === null ? null : hex(o.ciphertext),
          record: hex(readRecord(fromHex(o.commitment), o.ciphertext)),
        }));
        const kept = read<Record<string, unknown>>("records.json");
        write("records.json", {
          ...kept,
          fixtureChain: records,
        });
        const file = Buffer.concat(outputs.map((o) => (o.ciphertext === null ? new Uint8Array(36) : o.ciphertext.subarray(0, 36))));
        const entryOf = (p: number): Uint8Array => file.subarray(36 * p, 36 * p + 36);
        const wallets = (["A", "B"] as const).map((name) => {
          const w = chain.wallets[name];
          const keys = { secret: w.secret, coinPublicKey: w.keys.coinPublicKey };
          const mine = scan(file, w.secret);
          const others = outputs.filter((o) => o.ciphertext !== null && !mine.includes(o.position)).map((o) => o.position);
          return {
            name,
            stream: hex(new Uint8Array(32).fill(name === "A" ? 0xa1 : 0xb2)),
            secret: hex(w.secret),
            coinPublicKey: w.keys.coinPublicKey,
            outputs: mine.map((p) => {
              const pads = padsOf(entryOf(p).subarray(0, 32), w.secret)!;
              const record = fromHex(records[p]!.record);
              const elements = rebuildElements(readRecordParts(record).elements!, pads);
              const coin = coinOf(elements, pads)!;
              return {
                position: p,
                entry: hex(entryOf(p)),
                record: records[p]!.record,
                pads: Array.from({ length: 6 }, (_, i) => hex(pads.subarray(32 * i, 32 * i + 32))),
                elements: Array.from({ length: 5 }, (_, i) => hex(elements.subarray(32 * i, 32 * i + 32))),
                coin: { ...coin, value: coin.value.toString() },
                commitment: commitmentOf(coin, keys.coinPublicKey),
              };
            }),
            others: others.map((p) => ({ position: p, entry: hex(entryOf(p)), record: records[p]!.record, reason: (settle(entryOf(p), fromHex(records[p]!.record), keys) as { reason: string }).reason })),
          };
        });
        write("decrypt.json", {
          about:
            "The test wallet's half of a read record (docs/private-sync/shielded/read-record.md) for the two wallets of the shielded submodules' fixture chain, from one run of it: each wallet's keys (a fixture wallet's keys, made for the vectors from a fixed stream of 32 bytes: the encryption secret as the scalar the scan takes, the coin public key as the ledger's package gives it), then for each output the scan matched: its entry of file/commitments, its read record, the six pads Poseidon(k, i) of the entry's point (32 bytes little-endian each), elements 1 to 5 rebuilt from the record and the pads, the coin decrypted (nonce, token type, value) and its commitment recomputed with the wallet's coin public key, whose first 16 bytes are the record's. `others`: the other wallet's outputs read as if their entries had matched, with the reason each does not settle.",
          wallets,
        });
        const entry = manifest.names.commitments!;
        const position = wallets[0]!.outputs.at(-1)!.position;
        const place = placeKey(manifest, "commitments", position);
        expect(engine.live.size).toBe(1);
        const table = [...engine.live][0]! as StandInTable;
        const cells = new Uint16Array(entry.cols!);
        for (let b = 0; b < table.served; b++) {
          const block = table.cellsOf(b);
          for (let c = 0; c < IPIR_SP_1.ring; c++) cells[b * IPIR_SP_1.ring + c] = block[c * table.rows + place.row]!;
        }
        write("rows.json", {
          about:
            "Where a read record lies and how a wallet cuts it from its row (docs/private-sync/shielded/read-record.md, docs/private-sync/common/table-layout.md): the manifest's commitments entry of the shielded submodules' fixture chain at its head, a position (wallet A's last output), its place (table, index in the table, column block, row, slot, first and last column), the row's cells as an answer decodes them (each cell 16 bits little-endian, every column of the table), and the record cut from them, which is records.json's record of that position. `examples`: the spec's worked examples of a record's place at Mainnet's shape and at 50 million outputs in three tables.",
          height: FIXTURE_HEAD,
          commitments: { ...entry },
          position,
          place: placeOf(entry.rows!, entry.tables!, position),
          cells: hex(new Uint8Array(cells.buffer)),
          record: hex(recordOfRow(IPIR_SP_1, 98, { rows: entry.rows!, tables: entry.tables! }, position, cells)),
          examples: [
            { what: "Mainnet, one table of 2,048 rows: the output at position 30,000", rows: 2048, tables: 1, position: 30_000, place: placeOf(2048, 1, 30_000) },
            { what: "50 million outputs, three tables of 20,480 rows: the output at position 49,999,999", rows: 20_480, tables: 3, position: 49_999_999, place: placeOf(20_480, 3, 49_999_999) },
          ],
        });
      } finally {
        await run.close();
      }
    } finally {
      folder.done();
      await backend.stop();
    }
  }, 600_000);
});
