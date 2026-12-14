/**
 * The `mod-dust-spends` module: the file part of `mod-dust`'s name `spends`, the Dust spend file a wallet walks to
 * follow its Dust coins, every Dust spend of the ledger era as an entry of about 9 bytes in chunks of 4,096
 * (`docs/private-sync/dust/spend-file.md`), with its index `spends-chunks`, and the first column of `mod-dust`'s date
 * map. A module, off by default: a configuration enables it with `MOD_DUST_SPENDS.entry(...)` beside `MOD_DUST`
 * and `CORE_DUST_SPENDS`.
 *
 * - **It serves nothing itself.** It has no table, no migration, no route, no topic and no setting: it requires
 *   `mod-dust`'s `process` item `mod-dust-registry` and registers its builder (`./builder.ts`) from its
 *   `on-start-api`; the sync module calls it at its start and at each height, and serves both files
 *   (`GET /mod-dust/file/spends`, `GET /mod-dust/file/spends-chunks`), the name's manifest fields and the block's
 *   entries in the `generations` topic's message.
 * - **`date-map` needs it**, and the first-coins submodule: without both, the date map is not published.
 * - **Requires** `mod-dust-registry`, `dust-spends` (the stored spends, `core-dust-spends`) and `ledger-state` (the two
 *   Dust trees' counts after each block). It starts mid-chain, as `mod-dust` does.
 * - Its folder is the ledger era's in `mod-dust`'s: `<folder>/era-<first block>/mod-dust-spends/`, with `spends`, its
 *   tail's two slots and its record, and `spends-chunks` with its record.
 */

import { z } from "zod";
import { DUST_SPENDS_ITEM } from "../../backbone/core-dust-spends/core-dust-spends.js";
import { LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { dustRegistryOf, MOD_DUST_REGISTRY_ITEM } from "../mod-dust/mod-dust.js";
import { SPENDS_NAME, SpendsBuilder, type SpendsBuilderOptions } from "./builder.js";

/** The module's id. */
export const MOD_DUST_SPENDS_ID = "mod-dust-spends";

/** `mod-dust-spends` whose builder works in the sizes `options` gives (the module's constants by default). */
export function modDustSpends(options: SpendsBuilderOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: MOD_DUST_SPENDS_ID,
    version: UMBRADB_VERSION,
    requires: [MOD_DUST_REGISTRY_ITEM, DUST_SPENDS_ITEM, LEDGER_STATE_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        dustRegistryOf(p).register({ id: MOD_DUST_SPENDS_ID, names: { [SPENDS_NAME]: ["file"] }, builder: new SpendsBuilder(options) });
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** `mod-dust-spends` (see the module comment). */
export const MOD_DUST_SPENDS = modDustSpends();
