import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { modDust } from "../../../src/features/mod-dust/mod-dust.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  assembleCall,
  IPIR_SP_1,
  masksToDownload,
  parseManifest,
  placeRecord,
  planCalls,
  recordOfRow,
  splitAnswers,
} from "../../../src/private-sync/tables/index.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { ALL_DUST_NAMES, DustModel, DustSubmodule, dustFolder, UNSPENT } from "../../private-sync/tables/module/dust-model.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { manifestReaches, startRun } from "./harness.js";

/**
 * `mod-dust` over the server's IPIR+SP add-on, in the process, served by its listener: a wallet built with the client's
 * WebAssembly reads a height's manifest, downloads the masks of `first-coins` at that height, sends a padded call and
 * decodes a first coin's record as it was, at every height of the window, across the height that rewrote the record
 * in place (its Night spent). Skipped without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;
const RECORD_BYTES = 64;

describe.skipIf(addon === undefined)(`mod-dust over the add-on${skip}`, () => {
  const folder = dustFolder();
  beforeAll(() => backend.start(), 120_000);
  afterAll(async () => {
    await backend.stop();
    folder.done();
  });

  it("answers a wallet's call for a first coin's record, as it was, at every height of the window across its change", async () => {
    const model = new DustModel("dust over the add-on", { eras: [2] });
    const head = 12;
    // A first coin of the era at the start whose record a later block rewrites, within the window.
    let changedAt: number | undefined;
    let key = -1;
    for (let h = head + 1; h <= head + 15 && changedAt === undefined; h++) {
      const update = model.block(2, h).updates.find((u) => u.index < model.state(2, head).coins.length);
      if (update !== undefined) [changedAt, key] = [h, update.index];
    }
    expect(changedAt, "a first coin of the start rewritten within 15 heights").toBeDefined();
    const run = await startRun(await backend.database(), {
      head,
      fork: 2,
      folder: folder.path,
      serve: true,
      module: modDust(() => addon!) as never,
      // Started at the head: the window then runs from it.
      settings: { chunks: { paths: 8, "first-coins": 2000, "generation-paths": 8 }, startWithin: 0 },
      submodules: [new DustSubmodule(model, { id: "test-dust-all", names: ALL_DUST_NAMES })],
    });
    try {
      const origin = run.origin!;
      await manifestReaches(origin, head);
      const latest = changedAt! + 1;
      for (let h = head + 1; h <= latest; h++) {
        run.source.finalize(BigInt(h));
        await manifestReaches(origin, h);
      }
      const spent: number[] = [];
      for (let height = head; height <= latest; height++) {
        const text = await (await fetch(`${origin}/dust/${height}/manifest`)).text();
        const manifest = parseManifest("mod-dust", text);
        expect([manifest.height, manifest.oldestHeight, manifest.eraFirstHeight]).toEqual([height, head, 2]);
        const entry = manifest.names["first-coins"]!;
        const blocks: Uint8Array[] = [];
        for (const part of masksToDownload(manifest, ["first-coins"])) {
          const response = await fetch(`${origin}/dust/${part.route}?genesis=${manifest.genesis}`);
          expect(response.status).toBe(200);
          blocks.push(new Uint8Array(await response.arrayBuffer()));
        }
        const probe = await addon!.build({ rows: entry.rows!, capacity: 1, cells: new Uint16Array(entry.rows! * IPIR_SP_1.ring) });
        const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
        probe.table.release();
        const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`mod-dust over the add-on at ${height}`).source });
        const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks: Buffer.concat([header, ...blocks]) });
        const layout = { rows: entry.rows!, tables: entry.tables! };
        const place = placeRecord(IPIR_SP_1, RECORD_BYTES, layout, key);
        const [plan] = planCalls(manifest, "first-coins", [{ table: place.table, row: place.row }], "full");
        const call = await assembleCall<IpirRequest>(plan!, { request: (_setup, r) => client.request(r) });
        const response = await fetch(`${origin}/dust/${height}/query/first-coins?genesis=${manifest.genesis}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: call.body as Uint8Array<ArrayBuffer>,
        });
        expect(response.status, `the call at ${height}`).toBe(200);
        const answers = splitAnswers(plan!, new Uint8Array(await response.arrayBuffer()));
        const real = answers.findIndex((a) => a.real);
        const cells = client.decode(call.requests[real]!.state, answers[real]!.answer);
        const record = recordOfRow(IPIR_SP_1, RECORD_BYTES, layout, key, cells);
        expect(Buffer.from(record).toString("hex"), `the record at ${height}`).toBe(Buffer.from(model.record(model.state(2, height).coins[key]!)).toString("hex"));
        spent.push(Buffer.from(record).readUInt32LE(60));
        client.free();
      }
      // Unspent before the change, its spent time from it on: the past heights answered from the current table.
      expect(spent[0]).toBe(UNSPENT);
      expect(spent.at(-1)).toBe(800_000_000 + changedAt!);
    } finally {
      await run.handle.stop();
    }
  }, 300_000);
});
