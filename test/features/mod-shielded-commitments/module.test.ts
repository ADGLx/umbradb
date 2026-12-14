import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { littleEndian, littleEndianBytes } from "../../ledger/evidence-checks.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../../runner/process-backends.js";
import { standInShielded } from "../mod-shielded/harness.js";
import { FIXTURE_COUNTS, FIXTURE_HEAD, type FixtureChain, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { type ChainRun, manifestAt, startChain, storedTablePart } from "./chain-harness.js";
import { padZero, scan } from "./scan.js";

/**
 * `mod-shielded-commitments` in the process over the fixture chain (`../mod-shielded/fixture-chain.ts`, real v9
 * transactions applied by `core-ledger-state`), on both backends, with `mod-shielded` over the stand-in engine and a
 * stand-in of the name's table part (`./chain-harness.ts`): the file served at the head equal to a reference written
 * from the stored rows, and each height's manifest naming its prefix; a wallet's reference scan of the served file
 * finding exactly the outputs the chain gave it, every candidate kept; and `commitments` absent without its table part.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

let chain: FixtureChain;
beforeAll(async () => {
  chain = await fixtureChain();
}, 300_000);

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

/** The stored outputs in chain order, with the reference entry: the ciphertext's first 36 bytes, or 36 zero bytes. */
async function storedOutputs(db: ProcessDatabase): Promise<{ height: number; position: number; commitment: string; evidence: string; ciphertext: Uint8Array | null; entry: Uint8Array }[]> {
  const rows = await db.query(
    `SELECT height::int AS height, tree_index::int AS position, commitment, evidence, ciphertext FROM core_ledger_state.zswap_outputs
     ORDER BY height, tx_index, event_index`,
  );
  return rows.map((row) => {
    const ciphertext = row.ciphertext === null ? null : Uint8Array.from(row.ciphertext as Uint8Array);
    return {
      height: Number(row.height),
      position: Number(row.position),
      commitment: hex(row.commitment as Uint8Array),
      evidence: row.evidence as string,
      ciphertext,
      entry: ciphertext === null ? new Uint8Array(36) : ciphertext.slice(0, 36),
    };
  });
}

const SETTINGS = { chunks: { commitments: 2000 } };

describe.each(PROCESS_BACKENDS)("mod-shielded-commitments over the fixture chain on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const served: Record<string, Uint8Array> = {};

  it("stores the chain its comment lists, serves file/commitments as the stored rows give it, and a wallet's scan finds its outputs", async () => {
    const db = await backend.database();
    const run: ChainRun = await startChain(db, chain.scenario.records, [standInShielded(), MOD_SHIELDED_COMMITMENTS, storedTablePart()], {
      "mod-shielded": { folder: folder(), ...SETTINGS },
    });
    try {
      const manifest = await manifestAt(run, FIXTURE_HEAD);
      // The stored rows (`./fixture-chain.test.ts` checks them against the chain's comment).
      const outputs = await storedOutputs(db);
      expect(outputs.map((o) => o.position)).toEqual(Array.from({ length: FIXTURE_COUNTS.outputs }, (_, i) => i));
      // The file at the head: the reference, 36 bytes a position of the tree.
      const reference = Buffer.concat(outputs.map((o) => o.entry));
      const [state] = await db.query(`SELECT first_free::int AS size FROM core_ledger_state.zswap_tree WHERE height <= ${FIXTURE_HEAD} ORDER BY height DESC LIMIT 1`);
      expect(reference.length).toBe(36 * Number(state!.size));
      const file = await run.get("/mod-shielded/file/commitments");
      expect(file.status).toBe(200);
      expect(hex(file.bytes)).toBe(hex(reference));
      expect(manifest.commitments).toMatchObject({ fileBytes: 36, entries: FIXTURE_COUNTS.outputs, etag: etagOf("mod-shielded", manifest, "commitments", reference) });
      served.commitments = file.bytes;
      // Each height of the window: its manifest names the prefix of its height.
      const sizes = new Map((await db.query(`SELECT s.height::int AS h, (SELECT t.first_free FROM core_ledger_state.zswap_tree t WHERE t.height <= s.height ORDER BY t.height DESC LIMIT 1)::int AS n FROM core_ledger_state.states s`)).map((r) => [Number(r.h), Number(r.n)]));
      for (let h = manifest.oldestHeight as number; h <= FIXTURE_HEAD; h++) {
        const at = await run.get(`/mod-shielded/${h}/manifest`);
        expect(at.status, `the manifest of ${h}`).toBe(200);
        const n = sizes.get(h)!;
        expect([at.json.commitments.entries, at.json.commitments.etag], `the manifest of ${h}`).toEqual([n, etagOf("mod-shielded", at.json, "commitments", reference.subarray(0, 36 * n))]);
      }
      // A range, as a wallet reads it from a date mark's pointer.
      const range = await run.get("/mod-shielded/file/commitments", { headers: { Range: "bytes=180-359" } });
      expect([range.status, hex(range.bytes)]).toEqual([206, hex(reference.subarray(180, 360))]);
      // The scan: each wallet finds exactly the outputs the chain gave it; the contract's output, zeros, matches no key.
      const owned = (name: "A" | "B"): number[] => outputs.filter((o) => chain.received[name].includes(o.commitment)).map((o) => o.position);
      expect(owned("A").length + owned("B").length).toBe(FIXTURE_COUNTS.outputs - FIXTURE_COUNTS.withoutCiphertext);
      for (const name of ["A", "B"] as const) {
        const found = scan(file.bytes, chain.wallets[name].secret);
        expect(found, `wallet ${name}`).toEqual(owned(name));
        for (const p of found) {
          // A match's pad 0 is the whole of element 0 its ciphertext holds: the scan computed the ledger's pad.
          const pad = padZero(file.bytes.subarray(36 * p, 36 * p + 32), chain.wallets[name].secret)!;
          expect(hex(littleEndianBytes(pad)), `wallet ${name}, position ${p}`).toBe(hex(outputs[p]!.ciphertext!.subarray(32, 64)));
        }
      }
      expect(hex(file.bytes.subarray(36 * 5, 36 * 7)).includes("00".repeat(36))).toBe(true);
      // Every candidate is kept: an entry forged with B's point and the 4 bytes A's pad 0 gives for it matches beside
      // A's own; the whole of element 0 (here; a wallet reads the output's record) settles it as not A's.
      const A = chain.wallets.A;
      const mine = outputs.find((o) => chain.received.A.includes(o.commitment))!;
      const other = outputs.find((o) => chain.received.B.includes(o.commitment))!;
      const forged = other.entry.slice();
      forged.set(littleEndianBytes(padZero(other.entry.subarray(0, 32), A.secret)!).subarray(0, 4), 32);
      expect(scan(Buffer.concat([mine.entry, forged, other.entry]), A.secret)).toEqual([0, 1]);
      const settles = (o: typeof mine): boolean => littleEndian(o.ciphertext!.subarray(32, 64)) === padZero(o.entry.subarray(0, 32), A.secret);
      expect([settles(mine), settles(other)]).toEqual([true, false]);
      // None is the wallet's: B's entries alone.
      expect(scan(Buffer.concat(outputs.filter((o) => chain.received.B.includes(o.commitment)).map((o) => o.entry)), A.secret)).toEqual([]);
    } finally {
      await run.close();
    }
  }, 600_000);

  it("leaves commitments out without its table part: the file route answers 404", async () => {
    const db = await backend.database();
    const run = await startChain(db, chain.scenario.records, [standInShielded(), MOD_SHIELDED_COMMITMENTS], { "mod-shielded": { folder: folder(), ...SETTINGS } });
    try {
      const manifest = await manifestAt(run, FIXTURE_HEAD);
      expect(Object.keys(manifest)).not.toContain("commitments");
      const file = await run.get("/mod-shielded/file/commitments");
      expect([file.status, file.json?.error?.code]).toEqual([404, "not-found"]);
    } finally {
      await run.close();
    }
  }, 600_000);

  afterAll(() => {
    const kept = (globalThis as { commitmentsServed?: Record<string, Record<string, Uint8Array>> }).commitmentsServed ?? {};
    kept[backend.kind] = served;
    (globalThis as { commitmentsServed?: unknown }).commitmentsServed = kept;
  });
});

describe("the two backends", () => {
  // Skipped when one backend is configured; with two, a backend that served no file (its test failed first) fails it.
  it.skipIf(PROCESS_BACKENDS.length < 2)("served byte-equal commitments files", () => {
    const kept = (globalThis as { commitmentsServed?: Record<string, Record<string, Uint8Array>> }).commitmentsServed ?? {};
    const files = PROCESS_BACKENDS.map((backend) => kept[backend.kind]?.commitments);
    expect(files.map((file) => file !== undefined), "each backend served its file").toEqual(PROCESS_BACKENDS.map(() => true));
    for (const file of files.slice(1)) expect(hex(file!)).toBe(hex(files[0]!));
  });
});

describe("the reference scan", () => {
  const tape = JSON.parse(readFileSync(new URL("../../private-sync/vectors/commitments-file/preprod-0-10000.json", import.meta.url), "utf8")) as { file: string };

  it("finds nothing of the fixture's wallets in the tape's 34 Preprod outputs", () => {
    const file = Uint8Array.from(Buffer.from(tape.file, "hex"));
    expect(scan(file, chain.wallets.A.secret)).toEqual([]);
    expect(scan(file, chain.wallets.B.secret)).toEqual([]);
  }, 120_000);
});
