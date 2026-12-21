import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_ZSWAP_ROWS } from "../../../src/features/mod-shielded-paths/sql.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import { GROUP_SIZE } from "../../../src/private-sync/merkle/index.js";
import { IPIR_SP_1, type Manifest } from "../../../src/private-sync/tables/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { clientMasks } from "../../private-sync/tables/module/paths/group-table.js";
import { follow, pathsCore } from "./core.js";
import { ROWS_BACKENDS } from "./databases.js";
import { LedgerChain, ledgerHash } from "./ledger-chain.js";
import { PathWallet, serve } from "./wallet.js";

/**
 * The acceptance of `mod-shielded-paths` over the server's IPIR+SP add-on, with real requests and answers: a wallet
 * built with the client's WebAssembly reads a height's manifest, the group roots, the masks of every block of `paths`,
 * and its coin's group in a full padded call through UmbraDB's listener; decodes the row; cuts the record, checks its
 * slot and assembles the path against the manifest's root; the ledger's chain state takes the spend built from it. At
 * every height of the window, for a coin in a full group and one in the group still filling. On PGlite. Skipped without
 * the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backend = ROWS_BACKENDS[0]!;
const COUNTS = [0, 5, 120, 0, 140, 7, 250, 1, 60, 2, 0, 4, 190, 30] as const;

describe.skipIf(addon === undefined)(`mod-shielded-paths over the add-on${skip}`, () => {
  const folder = tempFolder();
  let chain: LedgerChain;
  beforeAll(() => {
    chain = new LedgerChain("paths over the add-on");
    chain.add(...COUNTS);
  }, 120_000);
  afterAll(() => folder.done());

  it("answers a wallet's padded call for its coin's group, whose decoded record gives a path the ledger accepts, at every height of the window", async () => {
    const db = await backend.database(chain);
    await db.write(chain);
    const run = pathsCore({ rows: STORED_ZSWAP_ROWS, hash: ledgerHash, folder: folder.path, reads: db.reads, profile: IPIR_SP_1, engine: addon!, chunks: { commitments: 2000, paths: 8 } });
    run.core.head(chain.head, 2);
    await run.core.idle();
    await follow(run.core, 3, chain.head);
    const http = await serve(run.core, IPIR_SP_1);
    try {
      const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash);
      let spends = 0;
      for (let h = 2; h <= chain.head; h++) {
        const manifest: Manifest = await wallet.manifest(h);
        await wallet.refreshRoots(manifest);
        const entry = manifest.names.paths!;
        const blocks = await wallet.downloadMasks(manifest);
        // The masks file a client takes: the header (the profile's magic and the setup identifier, which a table of the
        // same rows gives), then every block's first mask in order, then every block's second mask.
        const probe = await addon!.build({ rows: entry.rows!, capacity: 1, cells: new Uint16Array(entry.rows! * IPIR_SP_1.ring) });
        const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
        probe.table.release();
        const masks = clientMasks(header, blocks);
        const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`paths over the add-on at ${h}`).source });
        const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks });
        try {
          const size = chain.sizes[h]!;
          const full = Math.floor(size / GROUP_SIZE);
          const positions: number[] = [];
          if (full > 0) positions.push(chain.ownedIn(0, 100, 256));
          if (size % GROUP_SIZE > 1) positions.push(chain.ownedIn(1, full * GROUP_SIZE, size));
          for (const position of positions) {
            const { record } = await wallet.readGroup<IpirRequest>(manifest, position, { request: (_setup, row) => client.request(row) }, (read) =>
              client.decode(read.request.state, read.answer),
            );
            const path = wallet.assemble(manifest, position, record, chain.coins[position]!.commitment);
            expect(hex(path.root), `the path of ${position} at ${h}`).toBe(hex(chain.roots[h]!));
            expect(() => chain.spend(path), `the spend of ${position} at ${h}`).not.toThrow();
            spends++;
          }
        } finally {
          client.free();
        }
      }
      expect(spends).toBeGreaterThan(15);
    } finally {
      await http.server.close();
      await run.core.close();
      await db.close();
    }
  }, 600_000);
});
