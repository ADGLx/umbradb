import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CommitmentsBuilder } from "../../../src/features/mod-shielded-commitments/builder.js";
import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { modShielded } from "../../../src/features/mod-shielded/mod-shielded.js";
import { OutputsBuilder } from "../../../src/features/mod-shielded-outputs/builder.js";
import { MOD_SHIELDED_OUTPUTS } from "../../../src/features/mod-shielded-outputs/mod-shielded-outputs.js";
import type { IpirSpAddon } from "../../../src/private-sync/ipir-sp/index.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  assembleCall,
  blocksHolding,
  IPIR_SP_1,
  type Manifest,
  masksToDownload,
  placeKey,
  planCalls,
  recordOfRow,
  splitAnswers,
} from "../../../src/private-sync/tables/index.js";
import { SubmoduleRegistry, SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { BACKENDS } from "../../db/backends.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { follow, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ChainModel } from "../../private-sync/tables/module/model.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { patched, shieldedMainnet } from "../../private-sync/tables/manifests.js";
import { type ChainRun, manifestAt, startChain } from "../mod-shielded-commitments/chain-harness.js";
import { LEDGER_TABLES_SQL, readsOf } from "../mod-shielded-commitments/stored-rows.js";
import { FIXTURE_HEAD, type FixtureChain, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { StoredOutputs } from "./stored-outputs.js";
import { fixtureOutputs, readHeight, sendCalls } from "./sync.js";
import { type SettledCoin, settle } from "./wallet.js";
import { STORED_HEIGHT } from "../../backbone/ledger-state-rows.js";

/**
 * `mod-shielded-outputs` over the server's IPIR+SP add-on, with real requests built and answers decoded by the client's
 * WebAssembly:
 *
 * - the fixture chain in the process (PGlite), with `mod-shielded` over the add-on and `mod-shielded-commitments`: at
 *   every height of the window each wallet reads the height's manifest, the file to its entries and the masks of every
 *   block of `commitments`, sends full and short calls for every candidate through the query route, decodes each row,
 *   cuts each record, decrypts it and checks its commitment: its coins are exactly the outputs the chain gave it below
 *   the height's entries;
 * - a table two column blocks wide (more than 83,968 records) in `mod-shielded`'s core over stored rows, the add-on
 *   answering: at every height of the window, before and after the table grows into its second block, records of both
 *   blocks decode to the stored ones, the masks file being the header, every block's first mask, then every block's
 *   second mask.
 *
 * Skipped without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The masks file a client takes: the header (a table of the same rows gives it), every block's first mask, then every block's second. */
async function masksFile(engine: IpirSpAddon, rows: number, blocks: readonly Uint8Array[]): Promise<Buffer> {
  const probe = await engine.build({ rows, capacity: 1, cells: new Uint16Array(rows * IPIR_SP_1.ring) });
  const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
  probe.table.release();
  const half = (first: boolean) => blocks.map((b) => (first ? b.subarray(0, b.length / 2) : b.subarray(b.length / 2)));
  return Buffer.concat([header, ...half(true), ...half(false)]);
}

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

describe.skipIf(addon === undefined)(`mod-shielded-outputs over the add-on${skip}`, () => {
  describe("over the fixture chain, in the process", () => {
    const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;
    let chain: FixtureChain;
    beforeAll(async () => {
      await backend.start();
      chain = await fixtureChain();
    }, 300_000);
    afterAll(() => backend.stop(), 60_000);

    it("decrypts each wallet's coins read by PIR at every height of the window, in full and short calls", async () => {
      const db = await backend.database();
      const run: ChainRun = await startChain(db, chain.scenario.records, [modShielded(() => addon!) as never, MOD_SHIELDED_COMMITMENTS, MOD_SHIELDED_OUTPUTS], {
        "mod-shielded": { folder: folder(), chunks: { commitments: 2000 } },
      });
      try {
        const head = await manifestAt(run, FIXTURE_HEAD);
        const outputs = await fixtureOutputs(db);
        const owned = (name: "A" | "B", below: number): number[] => outputs.filter((o) => o.position < below && chain.received[name].includes(o.commitment)).map((o) => o.position);
        for (let h = head.oldestHeight as number; h <= FIXTURE_HEAD; h++) {
          for (const name of ["A", "B"] as const) {
            const wallet = chain.wallets[name];
            const keys = { secret: wallet.secret, coinPublicKey: wallet.keys.coinPublicKey };
            const read = await readHeight(run, h, wallet.secret);
            const entry = read.manifest.names.commitments!;
            const mine = owned(name, entry.entries!);
            expect(read.matches, `${name}'s matches at ${h}`).toEqual(mine);
            const candidates = [...read.matches, ...owned(name === "A" ? "B" : "A", entry.entries!)];
            // An empty table: no block holds records, so the wallet downloads no masks and has nothing to read.
            if (entry.entries === 0) {
              expect([read.masks.length, candidates.length], `at ${h}`).toEqual([0, 0]);
              continue;
            }
            const masks = await masksFile(addon!, entry.rows!, read.masks.map((m) => m.bytes));
            const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`outputs over the add-on ${name} ${h}`).source });
            const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks });
            try {
              for (const call of ["full", "short"] as const) {
                const sent = await sendCalls<IpirRequest>(run, read.manifest, candidates, call, { request: (_setup, row) => client.request(row) });
                // Each real request's row, decoded.
                const decoded = new Map<number, Uint16Array>();
                for (const s of sent) {
                  s.answers.forEach((a, i) => {
                    if (a.real) decoded.set(a.row, client.decode(s.requests[i]!.state, a.answer));
                  });
                }
                const coins = new Map<number, SettledCoin>();
                for (const p of candidates) {
                  const place = placeKey(read.manifest, "commitments", p);
                  const cells = decoded.get(place.row);
                  expect(cells, `${name}'s row of ${p} at ${h}, ${call}`).toBeDefined();
                  const record = recordOfRow(IPIR_SP_1, 98, { rows: entry.rows!, tables: entry.tables! }, p, cells!);
                  const settled = settle(read.file.subarray(36 * p, 36 * p + 36), record, keys);
                  if ("coin" in settled) coins.set(p, settled);
                }
                expect([...coins.keys()], `${name}'s coins at ${h}, ${call} call`).toEqual(mine);
                for (const p of mine) expect(coins.get(p)!.commitment).toBe(outputs[p]!.commitment);
              }
            } finally {
              client.free();
            }
          }
        }
        expect(FIXTURE_HEAD - (head.oldestHeight as number)).toBeGreaterThanOrEqual(1);
      } finally {
        await run.close();
      }
    }, 600_000);
  });

  describe("a table two column blocks wide, in mod-shielded's core over stored rows", () => {
    const backend = BACKENDS.find((b) => b.singleQueue) ?? BACKENDS[0]!;
    beforeAll(() => backend.start(), 180_000);
    afterAll(() => backend.stop(), 60_000);

    it("decodes records of both blocks at every height of the window, before and after the table grows into its second block", async () => {
      // 83,000 records at the start (one block of 83,968), then blocks that cross into the second.
      const outputs = new StoredOutputs("outputs two blocks wide", [40_000, 40_000, 3_000, 500, 0, 600, 30, 1]);
      const database = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
      try {
        await outputs.write(database.db);
        const model = new ChainModel("outputs two blocks wide");
        const registry = new SubmoduleRegistry("mod-shielded");
        registry.register({ id: "mod-shielded-commitments", names: { commitments: ["file"] }, builder: new CommitmentsBuilder() });
        registry.register({ id: "mod-shielded-outputs", names: { commitments: ["table"] }, builder: new OutputsBuilder() });
        const logs: string[] = [];
        const core = new SyncModuleCore({
          module: "mod-shielded",
          prefix: "/shielded",
          genesis: model.genesis,
          folder: folder(),
          engine: addon!,
          registry,
          reads: readsOf(database.db),
          chain: model.chain(),
          profile: IPIR_SP_1,
          chunks: { commitments: 2000 },
          log: (line) => logs.push(line),
        });
        const start = 2;
        core.head(outputs.head, start);
        await core.idle();
        await follow(core, start + 1, outputs.head);
        const widths = new Set<number>();
        for (let h = start; h <= outputs.head; h++) {
          const manifest: Manifest = core.published().manifestAt(h)!.manifest;
          const entry = manifest.names.commitments!;
          expect(entry.entries, `entries at ${h}`).toBe(outputs.sizes[h]);
          const blocks = entry.cols! / IPIR_SP_1.ring;
          widths.add(blocks);
          const masks: Uint8Array[] = [];
          for (let b = 0; b < blocks; b++) masks.push(await core.masks.masks({ name: "commitments", table: 0, block: b, height: h }));
          const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`two blocks wide at ${h}`).source });
          const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks: await masksFile(addon!, entry.rows!, masks) });
          try {
            const size = outputs.sizes[h]!;
            const keys = [...new Set([0, 41, Math.min(83_967, size - 1), ...(size > 83_968 ? [83_968] : []), size - 1])];
            const reads = keys.map((k) => placeKey(manifest, "commitments", k));
            const [plan] = planCalls(manifest, "commitments", reads, "full");
            const call = await assembleCall<IpirRequest>(plan!, { request: (_setup, row) => client.request(row) });
            const answer = await core.answerer.answer({ name: "commitments", table: 0, height: h }, call.body);
            const answers = splitAnswers(plan!, answer);
            // Each real request's row, decoded once: keys 0 and 83,968 share row 0, in blocks 0 and 1.
            const decoded = new Map<number, Uint16Array>();
            answers.forEach((a, i) => {
              if (a.real) decoded.set(a.row, client.decode(call.requests[i]!.state, a.answer));
            });
            for (const [i, key] of keys.entries()) {
              const cells = decoded.get(reads[i]!.row)!;
              const record = recordOfRow(IPIR_SP_1, 98, { rows: entry.rows!, tables: 1 }, key, cells);
              expect(hex(record), `record ${key} at ${h}`).toBe(hex(outputs.record(key)));
            }
          } finally {
            client.free();
          }
        }
        expect([...widths].sort()).toEqual([1, 2]);
        expect(logs.filter((line) => /dropped|stopped/.test(line))).toEqual([]);
        await core.close();
      } finally {
        await database.db.close();
      }
    }, 600_000);
  });
});

describe.skipIf(addon === undefined)(`the masks a wallet downloads, over the add-on${skip}`, () => {
  it("decode each table of a name whose table 0 holds a block of records more than table 1: every block served, in every table", async () => {
    // Two tables of 2,048 rows, 83,968 records a block: 167,937 records put 83,969 in table 0 (two blocks) and 83,968
    // in table 1 (one). Every table serves the fullest table's two blocks, table 1's second holding zeros, as a server
    // compiles a block newly served; every answer is 4,096 columns wide.
    const rows = 2048;
    const manifest = patched(shieldedMainnet(), { names: { commitments: { entries: 167_937, tables: 2, rows, cols: 4096 } } });
    expect([0, 1].map((k) => blocksHolding(manifest, "commitments", k))).toEqual([2, 1]);
    const listed = masksToDownload(manifest, ["commitments"]);
    expect(listed.map((p) => `${p.table}/${p.block}`)).toEqual(["0/0", "0/1", "1/0", "1/1"]);
    // Each table's cells, column-major: a pattern where records lie, zeros in table 1's second block.
    const cellsOf = (k: number): Uint16Array => {
      const cells = new Uint16Array(rows * 4096);
      const filled = k === 0 ? cells.length : rows * 2048;
      for (let i = 0; i < filled; i++) cells[i] = (Math.imul(i + 1, 2654435761 + k) >>> 16) & 0xffff;
      return cells;
    };
    const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom("two tables, table 0 a block ahead").source });
    for (const k of [0, 1]) {
      const cells = cellsOf(k);
      const { table } = await addon!.build({ rows, capacity: 2, cells });
      try {
        const blocks = listed.filter((p) => p.table === k).map((p) => table.masks(p.block).bytes);
        const client = ipir.client({ rows, cols: 4096, masks: await masksFile(addon!, rows, blocks) });
        try {
          for (const row of [0, 1234, rows - 1]) {
            const request = client.request(row);
            const answer = (await table.answer(request.bytes)).answers;
            const decoded = client.decode(request.state, answer);
            const want = Uint16Array.from({ length: 4096 }, (_, col) => cells[col * rows + row]!);
            expect(Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength).equals(Buffer.from(want.buffer)), `table ${k}, row ${row}`).toBe(true);
          }
        } finally {
          client.free();
        }
      } finally {
        table.release();
      }
    }
  }, 300_000);
});
