/**
 * The `mod-dust-first-coins` module: `mod-dust`'s first coins. It gives both parts of the name `first-coins` (the map,
 * `file/first-coins`, 4 bytes a first coin, and the table of 64-byte first-coin records a wallet reads by PIR) and the
 * change log `file/first-coins-changes` (8 bytes a record changed in place). `docs/private-sync/dust/first-coins.md`
 * is the client document. A module, off by default: a configuration enables it with
 * `MOD_DUST_FIRST_COINS.entry(...)` beside `MOD_DUST` and the Dust core module `core-dust-generations`.
 *
 * - **It serves nothing itself.** It has no table in the database, no migration, no route, no topic and no option of
 *   its own (the table's chunk is `mod-dust`'s): it requires `mod-dust`'s `process` item `mod-dust-registry` and
 *   registers its builder (`./builder.ts`) from its `on-start-api`; the sync module calls it at its start and at each
 *   height, builds the table from its source, and serves the files, the table, the manifest's fields and the bytes in
 *   the `generations` topic's message.
 * - **Both names or neither**: `first-coins` and `first-coins-changes` are published together; without this module
 *   (or after it is dropped) both are absent, with `generation-paths` (its tree's size is `first-coins.entries`) and
 *   `date-map` (its second column counts first coins).
 * - **Requires** `mod-dust-registry`, `dust-generations` (the stored first coins and generation updates) and
 *   `ledger-state` (the generation tree's size after each block). It starts mid-chain, as `mod-dust` does.
 * - Its folder is `mod-dust`'s era folder's `mod-dust-first-coins/`: `first-coins`, `first-coins-changes` and their
 *   records.
 */

import { z } from "zod";
import { DUST_GENERATIONS_ITEM } from "../../backbone/core-dust-generations/core-dust-generations.js";
import { LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { dustRegistryOf, MOD_DUST_REGISTRY_ITEM } from "../mod-dust/mod-dust.js";
import { FIRST_COIN_CHANGES_NAME, FIRST_COINS_NAME, FirstCoinsBuilder, type FirstCoinsBuilderOptions } from "./builder.js";

/** The module's id. */
export const MOD_DUST_FIRST_COINS_ID = "mod-dust-first-coins";

/** `mod-dust-first-coins` whose builder reads `options`' rows in its sizes (the module's own by default). */
export function modDustFirstCoins(options: FirstCoinsBuilderOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: MOD_DUST_FIRST_COINS_ID,
    version: UMBRADB_VERSION,
    requires: [MOD_DUST_REGISTRY_ITEM, DUST_GENERATIONS_ITEM, LEDGER_STATE_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        dustRegistryOf(p).register({
          id: MOD_DUST_FIRST_COINS_ID,
          names: { [FIRST_COINS_NAME]: ["file", "table"], [FIRST_COIN_CHANGES_NAME]: ["file"] },
          builder: new FirstCoinsBuilder(options),
        });
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** `mod-dust-first-coins` (see the module comment). */
export const MOD_DUST_FIRST_COINS = modDustFirstCoins();
