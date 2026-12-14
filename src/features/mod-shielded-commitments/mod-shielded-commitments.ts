/**
 * The `mod-shielded-commitments` module: the file part of `mod-shielded`'s name `commitments`, the public file a wallet
 * scans for its outputs, 36 bytes per shielded output in tree order (`docs/private-sync/shielded/commitments-file.md`),
 * and the first column of `mod-shielded`'s date map. A module, off by default: a configuration enables it with
 * `MOD_SHIELDED_COMMITMENTS.entry(...)` beside `MOD_SHIELDED`.
 *
 * - **It serves nothing itself.** It has no table, no migration, no route and no topic: it requires `mod-shielded`'s
 *   `process` item `mod-shielded-registry` and registers its builder (`./builder.ts`) from its `on-start-api`; the
 *   sync module calls it at its start and at each height, and serves the file, its manifest fields and its bytes in the
 *   `generations` topic's message.
 * - **`commitments` needs its table too** (`mod-shielded-outputs`): until a submodule gives the table, the name is not
 *   published, and `paths` and `date-map` with it.
 * - **Requires** `mod-shielded-registry`, `ledger-events` (the stored `zswap-output` rows with their ciphertexts) and
 *   `ledger-state` (the Zswap tree's size after each block). It starts mid-chain, as `mod-shielded` does.
 * - Its folder is `mod-shielded`'s `<folder>/mod-shielded-commitments/`: `commitments` and its record `commitments.json`.
 */

import { z } from "zod";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { MOD_SHIELDED_REGISTRY_ITEM, shieldedRegistryOf } from "../mod-shielded/mod-shielded.js";
import { COMMITMENTS_NAME, CommitmentsBuilder, type CommitmentsBuilderOptions } from "./builder.js";

/** The module's id. */
export const MOD_SHIELDED_COMMITMENTS_ID = "mod-shielded-commitments";

/** `mod-shielded-commitments` whose builder works in the sizes `options` gives (the module's constants by default). */
export function modShieldedCommitments(options: CommitmentsBuilderOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: MOD_SHIELDED_COMMITMENTS_ID,
    version: UMBRADB_VERSION,
    requires: [MOD_SHIELDED_REGISTRY_ITEM, LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        shieldedRegistryOf(p).register({
          id: MOD_SHIELDED_COMMITMENTS_ID,
          names: { [COMMITMENTS_NAME]: ["file"] },
          builder: new CommitmentsBuilder(options),
        });
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** `mod-shielded-commitments` (see the module comment). */
export const MOD_SHIELDED_COMMITMENTS = modShieldedCommitments();
