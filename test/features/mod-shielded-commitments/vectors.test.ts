import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CommitmentsBuilder } from "../../../src/features/mod-shielded-commitments/builder.js";
import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { COMMITMENT_ENTRY_BYTES, commitmentEntry, commitmentEntryParts, OUTPUT_CIPHERTEXT_BYTES } from "../../../src/private-sync/tables/index.js";
import type { RowRead } from "../../../src/private-sync/tables/module/index.js";
import { BACKENDS } from "../../db/backends.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import { littleEndian, littleEndianBytes } from "../../ledger/evidence-checks.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../../runner/process-backends.js";
import { standInShielded } from "../mod-shielded/harness.js";
import { encryptionSecretScalar, FIXTURE_HEAD, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { manifestAt, startChain, storedTablePart } from "./chain-harness.js";
import { padZero, scan } from "./scan.js";
import { LEDGER_TABLES_SQL, readsOf, type StoredOutputRow, writeBlock } from "./stored-rows.js";
import { STORED_HEIGHT } from "../../backbone/ledger-state-rows.js";

/**
 * The vectors of `docs/private-sync/shielded/commitments-file.md` and `scan.md`, from one run of the fixture chain
 * (its outputs' nonces and points are drawn at each build, so the vectors keep the run that wrote them):
 * - `fixture-chain.json`: the chain's genesis, and `file/commitments` after each block, its `entries` and `etag`, and
 *   the date map's first counter before each block;
 * - `scan.json`: each wallet's encryption secret as the scalar the scan takes (and the 32-byte stream its keys were made
 *   from, and the bytes its secret key serializes to, which decode to the scalar), pad 0 of each entry under it, the
 *   positions that match, and a file of candidates: the wallet's own entry, an entry forged with another output's point
 *   and the 4 bytes the wallet's pad gives for it, and another's entry.
 *
 * `UMBRADB_WRITE_VECTORS=1` replays the chain through the process and writes them again; otherwise each is checked: the
 * files grow by whole entries, their `etag`s and counters follow from their bytes, each secret is what the keys made
 * from the stream serialize, decoded, the reference scan of the vector's file with the vector's secrets gives its pads
 * and positions, and the candidates settle as the vector says. On every
 * run, on both backends, the builder over stored rows holding the vector's outputs writes the vector's file at each
 * height and gives its counters.
 */

const DIR = new URL("../../private-sync/vectors/commitments-file/", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

interface FixtureVector {
  readonly about: string;
  readonly genesis: string;
  readonly heights: readonly { readonly height: number; readonly entriesBefore: number; readonly entries: number; readonly etag: string; readonly file: string }[];
}

interface ScanVector {
  readonly about: string;
  readonly wallets: readonly {
    readonly name: string;
    readonly stream: string;
    readonly serialized: string;
    readonly secret: string;
    readonly pads: readonly (string | null)[];
    readonly matches: readonly number[];
  }[];
  readonly element0: readonly (string | null)[];
  readonly candidates: { readonly wallet: string; readonly file: string; readonly matches: readonly number[]; readonly settled: readonly number[] };
}

const folder = tempFolder();
afterAll(() => folder.done());

/** Replays the fixture chain and gives both vectors. */
async function made(): Promise<{ fixture: FixtureVector; scanned: ScanVector }> {
  const chain = await fixtureChain();
  const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") as ProcessBackend;
  await backend.start();
  try {
    const db = await backend.database();
    const run = await startChain(db, chain.scenario.records, [standInShielded(), MOD_SHIELDED_COMMITMENTS, storedTablePart()], {
      "mod-shielded": { folder: folder.path, chunks: { commitments: 2000 } },
    });
    try {
      const { genesis } = await manifestAt(run, FIXTURE_HEAD);
      const served = (await run.get("/mod-shielded/file/commitments")).bytes;
      const rows = await db.query(
        `SELECT height::int AS height, commitment, ciphertext FROM core_ledger_state.zswap_outputs ORDER BY height, tx_index, event_index`,
      );
      const entry = (row: Record<string, unknown>): Uint8Array => (row.ciphertext === null ? new Uint8Array(36) : Uint8Array.from(row.ciphertext as Uint8Array).slice(0, 36));
      const file = Buffer.concat(rows.map(entry));
      if (hex(served) !== hex(file)) throw new Error("the served file is not the stored rows' entries");
      const heights = [];
      for (let h = 0; h <= FIXTURE_HEAD; h++) {
        const entries = rows.filter((r) => Number(r.height) <= h).length;
        const entriesBefore = rows.filter((r) => Number(r.height) < h).length;
        const prefix = file.subarray(0, 36 * entries);
        heights.push({ height: h, entriesBefore, entries, etag: etagOf("mod-shielded", { genesis }, "commitments", prefix), file: hex(prefix) });
      }
      const element0 = rows.map((r) => (r.ciphertext === null ? null : hex(Uint8Array.from(r.ciphertext as Uint8Array).subarray(32, 64))));
      const wallets = (["A", "B"] as const).map((name) => {
        const secret = chain.wallets[name].secret;
        const pads = rows.map((r) => {
          const parts = commitmentEntryParts(entry(r));
          const pad = parts === undefined ? undefined : padZero(parts.point, secret);
          return pad === undefined ? null : hex(littleEndianBytes(pad));
        });
        const serialized = chain.wallets[name].keys.encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize();
        return { name, stream: hex(new Uint8Array(32).fill(name === "A" ? 0xa1 : 0xb2)), serialized: hex(serialized), secret: hex(secret), pads, matches: scan(file, secret) };
      });
      const hexOf = (c: unknown): string => hex(c as Uint8Array);
      const mine = rows.findIndex((r) => chain.received.A.includes(hexOf(r.commitment)));
      const other = rows.findIndex((r) => chain.received.B.includes(hexOf(r.commitment)));
      const forged = entry(rows[other]!).slice();
      forged.set(littleEndianBytes(padZero(forged.subarray(0, 32), chain.wallets.A.secret)!).subarray(0, 4), 32);
      const candidates = Buffer.concat([entry(rows[mine]!), forged, entry(rows[other]!)]);
      return {
        fixture: {
          about:
            "file/commitments of the fixture chain (test/features/mod-shielded/fixture-chain.ts) after each block, from one run (its outputs' nonces and points are drawn at each build): the chain's genesis, and per height the file's bytes, its entries and etag (docs/private-sync/common/public-files.md: of this genesis, era 0, mod-shielded and commitments), and the date map's first counter before the block (the entries of the blocks before it). Position 5 or 6, the output the contract owns, has no ciphertext: its entry is zeros.",
          genesis,
          heights,
        },
        scanned: {
          about:
            "The scan of the last file of fixture-chain.json (docs/private-sync/shielded/scan.md). Per wallet: the 32-byte stream its keys were made from (ZswapSecretKeys.fromSeed), the bytes of its keys' encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize() (serialized), its encryption secret as the scalar the scan takes, decoded from them (32 bytes, little-endian), pad 0 = Poseidon(Poseidon(k*.u, k*.v), 0) of each entry's point, k* = point x secret (32 bytes, little-endian; null for an entry of zeros), and the positions whose 4 bytes equal its pad's first 4. element0 is each output's whole element 0 (null without a ciphertext): a wallet's own outputs have it equal to their pad 0. candidates: a file of A's entry, an entry forged with B's point and the 4 bytes A's pad 0 gives for it, and B's entry: A's scan matches the first two, and only the first settles (its whole element 0, or the output's record, says so).",
          wallets,
          element0,
          candidates: { wallet: "A", file: hex(candidates), matches: scan(candidates, chain.wallets.A.secret), settled: [0] },
        },
      };
    } finally {
      await run.close();
    }
  } finally {
    await backend.stop();
  }
}

describe("the commitments file's fixture and scan vectors", () => {
  it(WRITE ? "writes the vectors" : "the vectors hold together, and the reference scan of the vector's file gives its pads and positions", async () => {
    const fixturePath = new URL("fixture-chain.json", DIR);
    const scanPath = new URL("scan.json", DIR);
    if (WRITE || !existsSync(fixturePath)) {
      if (!WRITE) throw new Error("no vectors: run with UMBRADB_WRITE_VECTORS=1");
      const { fixture, scanned } = await made();
      mkdirSync(DIR, { recursive: true });
      writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
      writeFileSync(scanPath, `${JSON.stringify(scanned, null, 2)}\n`);
    }
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as FixtureVector;
    const scanned = JSON.parse(readFileSync(scanPath, "utf8")) as ScanVector;
    // The fixture: each height's file grows by whole entries; its counters and etag follow from its bytes and genesis.
    let before = "";
    for (const h of fixture.heights) {
      const bytes = fromHex(h.file);
      expect([bytes.length % COMMITMENT_ENTRY_BYTES, h.entries, h.etag, h.file.startsWith(before)], `height ${h.height}`).toEqual([
        0,
        bytes.length / COMMITMENT_ENTRY_BYTES,
        etagOf("mod-shielded", fixture, "commitments", bytes),
        true,
      ]);
      expect(h.entriesBefore, `height ${h.height}`).toBe(before.length / (2 * COMMITMENT_ENTRY_BYTES));
      before = h.file;
    }
    const last = fromHex(fixture.heights.at(-1)!.file);
    expect(last.length).toBe(15 * COMMITMENT_ENTRY_BYTES);
    expect(scanned.element0.filter((e) => e === null).length).toBe(1);
    // The scan: the vector's pads and positions are the reference scan's; a match's pad is its whole element 0.
    for (const w of scanned.wallets) {
      const secret = fromHex(w.secret);
      expect(littleEndian(secret) > 0n).toBe(true);
      // The secret is what the keys made from the stream serialize, decoded as scan.md says.
      const serialized = RAW.v9.ZswapSecretKeys.fromSeed(fromHex(w.stream)).encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize();
      expect(hex(serialized), `wallet ${w.name}`).toBe(w.serialized);
      expect(hex(encryptionSecretScalar(fromHex(w.serialized))), `wallet ${w.name}`).toBe(w.secret);
      expect(scan(last, secret), `wallet ${w.name}`).toEqual(w.matches);
      for (let p = 0; p < last.length / COMMITMENT_ENTRY_BYTES; p++) {
        const parts = commitmentEntryParts(last.subarray(36 * p, 36 * p + 36));
        const pad = parts === undefined ? null : hex(littleEndianBytes(padZero(parts.point, secret)!));
        expect(pad, `wallet ${w.name}, position ${p}`).toBe(w.pads[p]);
        if (w.matches.includes(p)) expect(pad, `wallet ${w.name}, position ${p}`).toBe(scanned.element0[p]);
      }
    }
    expect(scanned.wallets.map((w) => w.matches.length)).toEqual([9, 5]);
    expect(scanned.wallets[0]!.matches.filter((p) => scanned.wallets[1]!.matches.includes(p))).toEqual([]);
    const candidates = fromHex(scanned.candidates.file);
    expect(scan(candidates, fromHex(scanned.wallets[0]!.secret))).toEqual([...scanned.candidates.matches]);
    expect(scanned.candidates.matches).toEqual([0, 1]);
    // A match settles when the whole element 0 of the output whose point it holds is the wallet's pad 0 of that point.
    const wallet = scanned.wallets.find((w) => w.name === scanned.candidates.wallet)!;
    const points = Array.from({ length: last.length / COMMITMENT_ENTRY_BYTES }, (_, p) => hex(last.subarray(36 * p, 36 * p + 32)));
    const settled = scanned.candidates.matches.filter((i) => {
      const point = candidates.subarray(36 * i, 36 * i + 32);
      const p = points.indexOf(hex(point));
      return p >= 0 && hex(littleEndianBytes(padZero(point, fromHex(wallet.secret))!)) === scanned.element0[p];
    });
    expect(settled).toEqual([...scanned.candidates.settled]);
    expect(scanned.candidates.settled).toEqual([0]);
  }, 600_000);
});

/**
 * The vector's chain as stored rows: block h's outputs are the positions from its `entriesBefore` to its `entries`, each
 * with a ciphertext of its entry's point, its whole element 0 (`scan.json`) and zeros; an output without element 0 has
 * no ciphertext.
 */
function vectorBlocks(fixture: FixtureVector, scanned: ScanVector): { height: number; outputs: StoredOutputRow[]; size: number }[] {
  const last = fromHex(fixture.heights.at(-1)!.file);
  return fixture.heights.map((h) => {
    const outputs: StoredOutputRow[] = [];
    for (let p = h.entriesBefore; p < h.entries; p++) {
      const element0 = scanned.element0[p];
      let ciphertext: Uint8Array | null = null;
      if (element0 !== null && element0 !== undefined) {
        ciphertext = new Uint8Array(OUTPUT_CIPHERTEXT_BYTES);
        ciphertext.set(last.subarray(36 * p, 36 * p + 32));
        ciphertext.set(fromHex(element0), 32);
      }
      outputs.push({ height: h.height, position: p, ciphertext });
    }
    return { height: h.height, outputs, size: h.entries };
  });
}

describe.each(BACKENDS)("the commitments file's vectors from the builder on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("writes the vector's file at each height, and its counters, from stored rows of the vector's outputs", async () => {
    const fixture = JSON.parse(readFileSync(new URL("fixture-chain.json", DIR), "utf8")) as FixtureVector;
    const scanned = JSON.parse(readFileSync(new URL("scan.json", DIR), "utf8")) as ScanVector;
    const blocks = vectorBlocks(fixture, scanned);
    // Each output's entry, by commitmentEntry, is the vector's.
    const last = fromHex(fixture.heights.at(-1)!.file);
    for (const o of blocks.flatMap((b) => b.outputs)) {
      expect(hex(commitmentEntry(o.ciphertext)), `position ${o.position}`).toBe(hex(last.subarray(36 * o.position, 36 * o.position + 36)));
    }
    const database = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
    const dirs = [tempFolder(), tempFolder()];
    try {
      await database.db.transaction(async (tx) => {
        for (const b of blocks) await writeBlock(tx, "commitments vectors", b.height, b.outputs, b.size);
      });
      const startAt = async (dir: string, height: number) => {
        const builder = new CommitmentsBuilder();
        const started = await database.db.read((read) =>
          builder.start({
            module: "mod-shielded",
            height,
            first: 0,
            genesis: "00".repeat(32),
            read: read as unknown as RowRead,
            reads: readsOf(database.db),
            folder: join(dir, "mod-shielded-commitments"),
            windowHeights: 20,
          }),
        );
        return { builder, started, file: started.files.commitments! };
      };
      const expectAt = async (file: { stateAt(h: number): unknown; read(a: number, b: number): Promise<Uint8Array>; size: number }, h: (typeof fixture.heights)[number]) => {
        expect(file.stateAt(h.height), `the state of ${h.height}`).toEqual({ height: h.height, size: h.entries * COMMITMENT_ENTRY_BYTES, contentHash: sha256(Buffer.from(h.file, "hex")) });
        expect(hex(await file.read(0, h.entries * COMMITMENT_ENTRY_BYTES)), `the file at ${h.height}`).toBe(h.file);
      };
      // A start at a block without outputs, then every block after it.
      const quiet = fixture.heights.find((h) => h.height > 0 && h.entries === h.entriesBefore)!;
      const one = await startAt(dirs[0]!.path, quiet.height);
      await expectAt(one.file, quiet);
      for (const h of fixture.heights.filter((x) => x.height > quiet.height)) {
        await database.db.read((read) => one.builder.block({ height: h.height, read: read as unknown as RowRead }));
        await expectAt(one.file, h);
      }
      // The date map's first counter before each block.
      for (const h of fixture.heights) {
        const before = await database.db.read((read) => one.started.entriesBefore!("commitments", h.height, read as unknown as RowRead));
        expect(before, `before ${h.height}`).toBe(h.entriesBefore);
      }
      await one.builder.close();
      // A start at the head on an empty folder: the last file in one catch-up.
      const head = await startAt(dirs[1]!.path, FIXTURE_HEAD);
      await expectAt(head.file, fixture.heights.at(-1)!);
      await head.builder.close();
    } finally {
      await database.db.close();
      for (const d of dirs) d.done();
    }
  }, 120_000);
});
