/**
 * The `mod-shielded-outputs` module: the table part of `mod-shielded`'s name `commitments`, the read records a wallet
 * reads by PIR for each match of its scan of `file/commitments`: per tree position, the output's commitment's first
 * 16 bytes and its ciphertext's elements 1 to 5 shortened (`docs/private-sync/shielded/read-record.md`). A public
 * module, off by default: a configuration enables it with `MOD_SHIELDED_OUTPUTS.entry(...)` beside `MOD_SHIELDED` and
 * `MOD_SHIELDED_COMMITMENTS`.
 *
 * - **It serves nothing itself.** It has no table in the database, no migration, no file, no route and no topic: it
 *   requires `mod-shielded`'s `process` item `mod-shielded-registry` and registers its builder (`./builder.ts`) from its
 *   `on-start-api`; the sync module's follower builds and follows the PIR table, and the module's query and masks routes
 *   serve it.
 * - **`commitments` needs its file too** (`mod-shielded-commitments`): until both parts run, the name is not published,
 *   and `paths` and `date-map` with it. The table's records must be the file's entries at every height.
 * - **Requires** `mod-shielded-registry`, `ledger-events` (the stored `zswap-output` rows with their commitments and
 *   ciphertexts) and `ledger-state` (the Zswap tree's size after each block). It starts mid-chain, as `mod-shielded`
 *   does. Its table's chunk is `mod-shielded`'s setting `chunks.commitments`.
 * - It keeps nothing in the database or on disk: the table is built again from the stored rows at each start.
 */

import { z } from "zod";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { MOD_SHIELDED_REGISTRY_ITEM, shieldedRegistryOf } from "../mod-shielded/mod-shielded.js";
import { OUTPUTS_NAME, OutputsBuilder } from "./builder.js";
import type { OutputSourceOptions } from "./source.js";

/** The module's id. */
export const MOD_SHIELDED_OUTPUTS_ID = "mod-shielded-outputs";

/** `mod-shielded-outputs` whose source reads in the sizes `options` gives (the module's constant by default). */
export function modShieldedOutputs(options: OutputSourceOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: MOD_SHIELDED_OUTPUTS_ID,
    version: UMBRADB_VERSION,
    requires: [MOD_SHIELDED_REGISTRY_ITEM, LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        shieldedRegistryOf(p).register({
          id: MOD_SHIELDED_OUTPUTS_ID,
          names: { [OUTPUTS_NAME]: ["table"] },
          builder: new OutputsBuilder(options),
        });
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** `mod-shielded-outputs` (see the module comment). */
export const MOD_SHIELDED_OUTPUTS = modShieldedOutputs();
