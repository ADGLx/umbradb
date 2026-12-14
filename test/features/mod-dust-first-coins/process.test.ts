import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { MOD_DUST_FIRST_COINS, modDustFirstCoins } from "../../../src/features/mod-dust-first-coins/mod-dust-first-coins.js";
import { startUmbraDB } from "../../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import { IPIR_SP_1, requestsPerTable } from "../../../src/private-sync/tables/index.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { libraryData } from "../../library/library-fixtures.js";
import { standInRequest } from "../../private-sync/tables/stand-in.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { DustModel, DustSubmodule, dustFolder } from "../../private-sync/tables/module/dust-model.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { GENESIS_MS, get, hex, manifestReaches, parametersProvider, standInDust, submoduleModule } from "../mod-dust/harness.js";
import { FirstCoinChain } from "./chain.js";

/**
 * `mod-dust-first-coins` started in the real process (`startUmbraDB`) beside `mod-dust` (on the stand-in engine) and a
 * test submodule of `spends`, on both backends, over an in-memory chain that changes from ledger 8 to 9 at the era's
 * first block. The in-memory blocks hold no ledger, so a test module provides the items it requires (`dust-generations`,
 * `ledger-state`) and the submodule reads the first-coin chain's rows through its stand-in. Through the module API's
 * listener: the manifest's two names, both files byte-equal to the rows', a call and masks of `first-coins` answered,
 * the date map present with its two columns.
 */

const FORK = 6;
const CHUNKS = { paths: 8, "first-coins": 2000, "generation-paths": 8 };

/** A provider of the items the submodule requires, which the in-memory chain's core cannot give. */
function rowsProvider(): ModuleDeclaration {
  return defineModule({
    id: "test-dust-rows",
    version: "1.0.0",
    requires: ["blocks"],
    provides: [
      { name: "dust-generations", lifetimes: ["process"] },
      { name: "ledger-state", lifetimes: ["process"] },
    ],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-db"(p) {
        p.publish("dust-generations", Object.freeze({}));
        p.publish("ledger-state", Object.freeze({}));
      },
    },
  }) as ModuleDeclaration;
}

describe.each(PROCESS_BACKENDS)("mod-dust-first-coins in the process on $name", (backend) => {
  beforeAll(() => backend.start(), 120_000);
  afterAll(() => backend.stop(), 60_000);

  it("starts, and serves the map, the change log and the table at each height through the listener", async () => {
    const folder = dustFolder();
    const chain = new FirstCoinChain(`first coins in the process on ${backend.name}`, FORK);
    chain.grow(30);
    const head = 24;
    const model = new DustModel("first coins in the process, spends", { eras: [FORK] });
    const spends = new DustSubmodule(model, { id: "test-dust-spends", names: { spends: ["file"] } });
    const modules = [parametersProvider(), rowsProvider(), standInDust(), modDustFirstCoins({ rows: chain }), submoduleModule(spends)];
    const db = await backend.database();
    const data = libraryData(db.setting, [], {}, 0);
    const entries = [
      ...data.entries,
      ...modules.map((m) => ({
        id: m.id,
        start: 0,
        version: m.id === "mod-dust" || m.id === "mod-dust-first-coins" ? UMBRADB_VERSION : m.version,
        config: m.id === "mod-dust" ? { folder: folder.path, chunks: CHUNKS, startWithin: 1000 } : {},
      })),
    ];
    const source = new InMemoryBlockSource({
      head: BigInt(head),
      items: (block) => ({ timestampMs: GENESIS_MS + block.height * 3_600_000n, ledger: block.height < BigInt(FORK) ? "v8" : "v9" }),
    });
    const handle = startUmbraDB({ config: { data: { entries } }, modules, source, network: { api: { port: 0 } } });
    try {
      await handle.started;
      const api = handle.status().listening.api!;
      const origin = `http://${api.host.includes(":") ? `[${api.host}]` : api.host}:${api.port}`;
      for (const height of [head, head + 3, chain.head]) {
        if (height > head) source.finalize(BigInt(height));
        const manifest = await manifestReaches(origin, height);
        // The manifest's names are its keys after the top fields, in the module's order.
        const names = manifest as Record<string, any>;
        const dust = ["spends", "paths", "first-coins", "first-coins-changes", "generation-paths", "date-map"];
        expect(Object.keys(names).filter((key) => dust.includes(key))).toEqual(["spends", "first-coins", "first-coins-changes", "date-map"]);
        expect(manifest.eraFirstHeight).toBe(FORK);
        expect(names["first-coins"].entries).toBe(chain.count(height));
        expect(names["first-coins-changes"].entries).toBe(chain.changesAt(height).length / 8);
        for (const [name, want] of [
          ["first-coins", chain.mapAt(height)],
          ["first-coins-changes", chain.changesAt(height)],
        ] as const) {
          const file = await get(`${origin}/mod-dust/file/${name}`);
          expect(file.status, name).toBe(200);
          expect(hex(file.bytes), `${name} at ${height}`).toBe(hex(want));
          const etag = etagOf("mod-dust", manifest, name, file.bytes);
          expect([names[name].etag, file.headers.get("etag")]).toEqual([etag, `"${etag}"`]);
        }
        const entry = names["first-coins"];
        const masks = await get(`${origin}/mod-dust/${height}/masks/first-coins/0/0?genesis=${manifest.genesis}`);
        expect(masks.status).toBe(200);
        const call = Buffer.concat(Array.from({ length: requestsPerTable(IPIR_SP_1, entry.tables) }, () => standInRequest(IPIR_SP_1, entry.rows, 0)));
        const answer = await get(`${origin}/mod-dust/${height}/query/first-coins?genesis=${manifest.genesis}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: call,
        });
        expect(answer.status, `the call at ${height}`).toBe(200);
      }
      expect(MOD_DUST_FIRST_COINS.id).toBe("mod-dust-first-coins");
    } finally {
      await handle.stop();
      folder.done();
    }
  }, 180_000);
});
