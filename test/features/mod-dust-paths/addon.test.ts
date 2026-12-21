import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STORED_DUST_COMMITMENT_ROWS } from "../../../src/features/mod-dust-paths/sql.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import { IPIR_SP_1, type Manifest } from "../../../src/private-sync/tables/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { ROWS_BACKENDS } from "../../private-sync/tables/module/paths/databases.js";
import { clientMasks } from "../../private-sync/tables/module/paths/group-table.js";
import { PathWallet, serve } from "../../private-sync/tables/module/paths/path-wallet.js";
import { dustPathsCore, follow } from "./core.js";
import { blockSeconds, type DustChain, ledgerHash, rootBytes, testChain } from "./dust-chain.js";
import { walkChains } from "./dust-wallet.js";

/**
 * The acceptance of `mod-dust-paths` over the server's IPIR+SP add-on, with real requests and answers: a wallet built
 * with the client's WebAssembly reads each height's manifest and the masks of every block of `paths` (a table two
 * column blocks wide, so its masks file is the header, every block's first mask, then every block's second mask), walks
 * its chains and checks every coin its walk reached in one padded call through UmbraDB's listener, at every height of
 * the window; at the head it pays a fee with the path of a coin in a full group and one in the group still filling,
 * from the groups that sync's call read, the ledger's local state reaching both stored roots. On PGlite. Skipped
 * without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backend = ROWS_BACKENDS[0]!;

describe.skipIf(addon === undefined)(`mod-dust-paths over the add-on${skip}`, () => {
  const folder = tempFolder();
  let chain: DustChain;
  beforeAll(() => {
    chain = testChain("dust paths over the add-on");
  }, 120_000);
  afterAll(() => folder.done());

  it("answers each chain's check at every height of the window, and gives paths whose local state has the stored roots", async () => {
    const db = await backend.database(chain);
    await db.write(chain);
    const run = dustPathsCore({ rows: STORED_DUST_COMMITMENT_ROWS, hash: ledgerHash, folder: folder.path, reads: db.reads, profile: IPIR_SP_1, first: chain.first, engine: addon!, chunks: { paths: 8 } });
    run.core.head(chain.head, chain.first);
    await run.core.idle();
    await follow(run.core, chain.first + 1, chain.head);
    const http = await serve(run.core, IPIR_SP_1);
    try {
      const wallet = new PathWallet(http.base, IPIR_SP_1, ledgerHash, "mod-dust");
      /** A reader of groups at a manifest's height, with that height's masks and a client of its own. */
      const readerAt = async (manifest: Manifest) => {
        const entry = manifest.names.paths!;
        expect(entry.cols!).toBeGreaterThanOrEqual(2 * IPIR_SP_1.ring);
        const blocks = await wallet.downloadMasks(manifest);
        expect(blocks.length).toBe(entry.cols! / IPIR_SP_1.ring);
        // The header of the masks file (the profile's magic and the setup identifier) as a table of the same rows gives it.
        const probe = await addon!.build({ rows: entry.rows!, capacity: 1, cells: new Uint16Array(entry.rows! * IPIR_SP_1.ring) });
        const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
        probe.table.release();
        const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`dust paths over the add-on at ${manifest.height}`).source });
        const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks: clientMasks(header, blocks) });
        const read = async (_m: Manifest, positions: readonly number[]) =>
          (
            await wallet.readGroups<IpirRequest>(manifest, positions, { request: (_setup, row) => client.request(row) }, (r) =>
              client.decode(r.request.state, r.answer),
            )
          ).groups;
        return { read, free: () => client.free() };
      };
      const latest = await wallet.manifest(chain.head);
      const names = (h: number): string[] => ["A", "B", "C", "D"].filter((n) => chain.coins[chain.chains.get(n)![0]!]!.height <= h);
      let checked = 0;
      for (let h = chain.first; h <= chain.head; h++) {
        const manifest = await wallet.manifest(h);
        const at = await readerAt(manifest);
        try {
          const walk = await walkChains(chain, names(h), manifest, at.read);
          expect(walk.calls).toHaveLength(1);
          for (const c of walk.chains) {
            expect(hex(chain.coins[c.position]!.commitment), `${c.name} at ${h}`).toBe(hex(chain.lastCoin(c.name, h).commitment));
            expect(c.status, `${c.name} at ${h}`).toBe("checked");
            checked++;
          }
          if (h >= 6) expect(walk.chains[0]!.dropped, `A's dropped at ${h}`).toContain(200);
        } finally {
          at.free();
        }
      }
      expect(checked).toBeGreaterThan(30);

      // At the head: a fee paid with the path of A2 (group 2, full) and of B2 (group 3, still filling), each from the
      // group the sync's one call read.
      await wallet.refreshRoots(latest);
      const at = await readerAt(latest);
      try {
        const walk = await walkChains(chain, names(chain.head), latest, at.read);
        for (const name of ["A", "B"]) {
          const stored = chain.lastCoin(name, chain.head);
          const position = Number(stored.coin.mtIndex);
          const group = walk.chains.find((c) => c.name === name)!.read;
          const path = wallet.assemble(latest, position, group!.record, stored.commitment);
          const local = chain.localState(stored, path, chain.head);
          expect(hex(rootBytes(local.commitmentTreeRoot())), name).toBe(hex(chain.roots[chain.head]!));
          expect(hex(rootBytes(local.generatingTreeRoot())), name).toBe(hex(chain.generationRoots[chain.head]!));
          const ctime = new Date(blockSeconds(chain.head) * 1000);
          const paid = chain.payFee(local, stored, ctime);
          expect(() => chain.wellFormed(paid.transaction, ctime), name).not.toThrow();
        }
      } finally {
        at.free();
      }
    } finally {
      await http.server.close();
      await run.core.close();
      await db.close();
    }
  }, 600_000);
});
