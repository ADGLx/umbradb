import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_FIRST_COIN_ROWS } from "../../../src/features/mod-dust-first-coins/sql.js";
import { GENERATION_PATHS_NAME } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { STORED_GENERATION_ROWS } from "../../../src/features/mod-dust-generation-paths/sql.js";
import { GROUP_SIZE, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import { IPIR_SP_1, type Manifest, pathOf } from "../../../src/private-sync/tables/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { bytesOf, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ROWS_BACKENDS } from "../../private-sync/tables/module/paths/databases.js";
import { clientMasks } from "../../private-sync/tables/module/paths/group-table.js";
import { serve } from "../../private-sync/tables/module/paths/path-wallet.js";
import { ledgerHash } from "../mod-dust-paths/dust-chain.js";
import { follow, generationCore } from "./core.js";
import { type GenerationChain, generationChain } from "./generation-chain.js";
import { GenerationWallet } from "./generation-wallet.js";

/**
 * The acceptance of `mod-dust-generation-paths` over the server's IPIR+SP add-on, with real requests and answers, beside
 * the real first-coins submodule: the group table is two column blocks wide (a group's two halves), and Nights are spent
 * in both halves within the window, so a leaf is rewritten in each block. At every height of the window a wallet built
 * with the client's WebAssembly, holding the file it read at that height, reads the manifest and every block's masks
 * (the masks file the header, every block's first mask, then every block's second mask) and its first coins' groups in
 * one padded call through UmbraDB's listener: each decoded record is the group's leaves of that height (a rewritten leaf
 * earlier before its block, later from it), its slot the leaf the wallet hashes from its own first-coin record, and its
 * path leads to the stored root. On PGlite. Skipped without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backend = ROWS_BACKENDS[0]!;
const NAME = GENERATION_PATHS_NAME;
const WINDOW = 8;
const OWN = [5, 10, 100, 200, 300, 400, 600, 650, 701];

describe.skipIf(addon === undefined)(`mod-dust-generation-paths over the add-on${skip}`, () => {
  const folder = tempFolder();
  let chain: GenerationChain;
  beforeAll(() => {
    chain = generationChain("generation paths over the add-on");
  }, 120_000);
  afterAll(() => folder.done());

  it("reads each first coin's group at every height of the window, across rewrites in both column blocks, and its path leads to the stored root", async () => {
    const db = await backend.database(chain);
    await db.write(chain);
    const run = generationCore({
      chain,
      folder: folder.path,
      profile: IPIR_SP_1,
      hash: ledgerHash,
      rows: STORED_GENERATION_ROWS,
      firstCoinRows: STORED_FIRST_COIN_ROWS,
      reads: db.reads,
      engine: addon!,
      windowHeights: WINDOW,
    });
    const files = new Map<number, Uint8Array>();
    run.core.head(chain.head, chain.first);
    await run.core.idle();
    files.set(chain.first, await bytesOf(run.core.published().file(NAME)));
    await follow(run.core, chain.first + 1, chain.head, async (h) => {
      files.set(h, await bytesOf(run.core.published().file(NAME)));
    });
    const http = await serve(run.core, IPIR_SP_1);
    try {
      const latest = await new GenerationWallet(http.base, IPIR_SP_1, ledgerHash).manifest(chain.head);
      const oldest = latest.oldestHeight;
      // Nights spent in both halves of a group (both column blocks) within the window.
      const blocks = new Set(chain.coins.nightSpends.filter((u) => u.height > oldest).map((u) => pathOf(latest, NAME, u.index).leafBlock));
      expect([...blocks].sort()).toEqual([0, 1]);
      let reads = 0;
      for (let h = oldest; h <= chain.head; h++) {
        const wallet = new GenerationWallet(http.base, IPIR_SP_1, ledgerHash);
        wallet.roots = files.get(h)!;
        const manifest: Manifest = await wallet.manifest(h);
        const entry = manifest.names[NAME]!;
        expect(entry.cols!, `the table's width at ${h}`).toBeGreaterThanOrEqual(2 * IPIR_SP_1.ring);
        const masks = await wallet.downloadMasks(manifest);
        expect(masks.length).toBe(entry.cols! / IPIR_SP_1.ring);
        // The header of the masks file (the profile's magic and the setup identifier) as a table of the same rows gives it.
        const probe = await addon!.build({ rows: entry.rows!, capacity: 1, cells: new Uint16Array(entry.rows! * IPIR_SP_1.ring) });
        const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
        probe.table.release();
        const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`generation paths over the add-on at ${h}`).source });
        const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks: clientMasks(header, masks) });
        try {
          const own = OWN.filter((i) => i < chain.size(h));
          const { groups, calls } = await wallet.readGroups<IpirRequest>(manifest, own, { request: (_setup, row) => client.request(row) }, (r) => client.decode(r.request.state, r.answer));
          expect(calls).toBe(1);
          for (const group of groups) {
            const i = group.position;
            const g = Math.floor(i / GROUP_SIZE);
            expect(hex(group.record), `group ${g} decoded at ${h}`).toBe(hex(chain.record(g, h)));
            const slot = group.record.subarray((i % GROUP_SIZE) * NODE_BYTES, (i % GROUP_SIZE + 1) * NODE_BYTES);
            expect(hex(slot), `${i}'s leaf at ${h}`).toBe(hex(chain.leafAt(i, h)));
            const path = wallet.path(manifest, i, group.record, chain.coins.recordAt(i, h), chain.owner(i));
            expect(hex(path.root), `${i}'s path at ${h}`).toBe(hex(chain.roots[h]!));
            reads++;
          }
        } finally {
          client.free();
        }
      }
      expect(reads).toBeGreaterThan(50);
    } finally {
      await http.server.close();
      await run.core.close();
      await db.close();
    }
  }, 600_000);
});
