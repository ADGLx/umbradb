import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { NULLIFIERS, NullifierBuilder } from "../../../src/features/mod-shielded-nullifiers/builder.js";
import { MOD_SHIELDED_NULLIFIERS } from "../../../src/features/mod-shielded-nullifiers/mod-shielded-nullifiers.js";
import { IPIR_SP_1, nullifierMatches, requestsPerTable } from "../../../src/private-sync/tables/index.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import { committed, ingest } from "../../backbone/ingest-harness.js";
import { LEDGER_CORE } from "../../backbone/ledger-restart.js";
import { standInRequest } from "../../private-sync/tables/stand-in.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { ChainModel, ModelSubmodule } from "../../private-sync/tables/module/model.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { type FixtureChain, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { manifestReaches, parametersProvider, standInShielded, submoduleModule } from "../mod-shielded/harness.js";

/**
 * `mod-shielded-nullifiers` in the process, over the fixture chain's real ledger transactions: `core-ledger-state`
 * applies them and stores their `zswap-input` rows, `mod-shielded` (over the stand-in engine) starts at the head with
 * this module and a test submodule for `commitments` and `paths`. Through the module API's listener: the manifest's
 * `nullifiers`, its file (the three spends' first 7 bytes, in chain order), a call to its table and its masks, the date
 * map. Then each wallet's coins against the file: a spent coin's nullifier matches its one entry, an unspent coin's
 * none; and, at every height of the chain, the file a builder writes from the stored rows shows the spends made by
 * then and no later one.
 */

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));

let chain: FixtureChain;
beforeAll(async () => {
  chain = await fixtureChain();
}, 180_000);

/** Each wallet's coins left unspent after the chain's last block, with their nullifiers (hex). */
function unspent(): { wallet: string; nullifier: string }[] {
  const raw = RAW.v9;
  return (["A", "B"] as const).flatMap((name) => {
    const w = chain.wallets[name];
    return [...w.local.coins].map((coin) => ({ wallet: name, nullifier: raw.coinNullifier(coin as never, w.keys.coinSecretKey) as string }));
  });
}

describe.each(PROCESS_BACKENDS)("mod-shielded-nullifiers in the process on $name", (backend) => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  it("serves the fixture chain's nullifiers: the file, its entries and etag, a call and masks of its table, the date map", async () => {
    const db = await backend.database();
    const head = chain.scenario.head;
    const outputs = new ModelSubmodule(new ChainModel("nullifiers module"), { id: "test-shielded-outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
    const run = await ingest(db, chain.scenario.records, {
      start: 0n,
      core: LEDGER_CORE,
      user: [parametersProvider(), standInShielded(), MOD_SHIELDED_NULLIFIERS, submoduleModule(outputs)],
      configOf: (id) => (id === "mod-shielded" ? { folder: folder(), startWithin: 0, windowHeights: 3 } : {}),
      settings: { listen: { api: "127.0.0.1:0" } },
    });
    const expected = Buffer.concat(chain.spends.map((s) => fromHex(s.nullifier).subarray(0, 7)));
    let file: Uint8Array;
    try {
      await committed(run, head);
      const api = run.handle.listening().api!;
      const origin = `http://${api.host.includes(":") ? `[${api.host}]` : api.host}:${api.port}`;
      const manifest = await manifestReaches(origin, Number(head));
      expect(Object.keys(manifest).slice(8)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
      file = new Uint8Array(await (await fetch(`${origin}/shielded/file/nullifiers`)).arrayBuffer());
      expect(hex(file)).toBe(hex(expected));
      expect(manifest.nullifiers).toMatchObject({ fileBytes: 7, tableBytes: 33, entries: 3, tables: 1, etag: etagOf("mod-shielded", manifest, "nullifiers", file) });
      // One read through the table: a call of stand-in requests, and a block's masks.
      const genesis = manifest.genesis as string;
      const call = Buffer.concat(Array.from({ length: requestsPerTable(IPIR_SP_1, 1) }, () => standInRequest(IPIR_SP_1, manifest.nullifiers.rows as number, 0)));
      const answer = await fetch(`${origin}/shielded/${head}/query/nullifiers?genesis=${genesis}`, { method: "POST", body: call });
      expect(answer.status).toBe(200);
      expect((await answer.arrayBuffer()).byteLength).toBeGreaterThan(0);
      expect((await fetch(`${origin}/shielded/${head}/masks/nullifiers/0/0?genesis=${genesis}`)).status).toBe(200);
      expect((await fetch(`${origin}/shielded/file/date-map`)).status).toBe(200);
    } finally {
      await run.close();
    }
    // Spent and unspent, by the file: every spent coin matches its one entry, in chain order; no unspent coin matches.
    expect(chain.spends.map((s) => nullifierMatches(file, fromHex(s.nullifier)))).toEqual([[0], [1], [2]]);
    const left = unspent();
    expect(left.length).toBeGreaterThan(5);
    for (const coin of left) expect(nullifierMatches(file, fromHex(coin.nullifier)), `${coin.wallet}'s unspent coin`).toEqual([]);
    // At every height: the file from the stored rows shows the spends made by then, and none later.
    const read = { height: null, query: (sql: string, params?: unknown[]) => db.query(sql.replaceAll(/\$(\d)::/g, (_, i) => `${sqlLiteral(params![Number(i) - 1])}::`)) };
    for (let h = 0; h <= Number(head); h++) {
      const builder = new NullifierBuilder();
      const started = await builder.start({ module: "mod-shielded", height: h, first: 0, genesis: "00".repeat(32), read, reads: { read: (body) => body(read) }, folder: folder(), windowHeights: 3 });
      const at = await started.files[NULLIFIERS]!.snapshot();
      const bytes = await at.read(0, at.size);
      await builder.close();
      for (const s of chain.spends) {
        expect(nullifierMatches(bytes, fromHex(s.nullifier)), `the spend at ${s.height}, at height ${h}`).toEqual(s.height <= h ? [chain.spends.indexOf(s)] : []);
      }
    }
  }, 300_000);
});

/** A parameter written into a statement's text, for a database reached outside the process (numbers only). */
function sqlLiteral(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`not a whole number: ${String(value)}`);
  return String(value);
}
