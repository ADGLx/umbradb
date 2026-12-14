/**
 * The `mod-shielded-nullifiers` module: a submodule of `mod-shielded` that gives both parts of its name `nullifiers`.
 * A module, off by default: a configuration enables it with `MOD_SHIELDED_NULLIFIERS.entry(...)` beside
 * `MOD_SHIELDED`.
 *
 * - **The file** `nullifiers`: 7 bytes a shielded nullifier, one entry per nullifier in chain order. A wallet compares
 *   them with its coins' nullifiers and collects every entry that matches: a match is a spend, with no request to the
 *   server. Its entries before each day's first block are the date map's second column.
 * - **The table**, optional for a wallet and never needed to sync or to spend: record i is entry i's, 33 bytes (the
 *   nullifier's bytes 7 to 31, the height it was spent at, the transaction's index), read by the entry's position,
 *   for a spend's details. A wallet reads the records at every position its coin's nullifier matched and keeps the
 *   one that completes the nullifier.
 *
 * It has no table in the database, no route, no topic and no setting of its own: it registers a builder with
 * `mod-shielded`'s registry from its `on-start-api`, and `mod-shielded` calls it, serves the file, follows the table
 * (its chunk is `mod-shielded`'s `chunks.nullifiers`) and publishes the name. It reads the `zswap-input` rows
 * `core-ledger-state` stores (`./rows.ts`) through `mod-shielded`'s reads. The client documents are
 * `docs/private-sync/shielded/nullifier-file.md` and `nullifier-record.md`.
 */

import { z } from "zod";

import { LEDGER_EVENTS_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { MOD_SHIELDED_REGISTRY_ITEM, shieldedRegistryOf } from "../mod-shielded/mod-shielded.js";
import { NULLIFIERS, NullifierBuilder } from "./builder.js";

/** The module's id. */
export const MOD_SHIELDED_NULLIFIERS_ID = "mod-shielded-nullifiers";

/** `mod-shielded-nullifiers` (see the module comment). */
export const MOD_SHIELDED_NULLIFIERS: DefinedModule<ModuleDeclaration> = defineModule({
  id: MOD_SHIELDED_NULLIFIERS_ID,
  version: UMBRADB_VERSION,
  requires: [MOD_SHIELDED_REGISTRY_ITEM, LEDGER_EVENTS_ITEM],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  points: {
    async "on-start-api"(p) {
      shieldedRegistryOf(p).register({ id: MOD_SHIELDED_NULLIFIERS_ID, names: { [NULLIFIERS]: ["file", "table"] }, builder: new NullifierBuilder() });
    },
  },
}) as DefinedModule<ModuleDeclaration>;
