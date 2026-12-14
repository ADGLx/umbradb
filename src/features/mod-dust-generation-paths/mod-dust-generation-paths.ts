/**
 * The `mod-dust-generation-paths` module: generation path PIR (layout C′), a submodule of `mod-dust`. A public module,
 * off by default: a configuration enables it with `MOD_DUST_GENERATION_PATHS.entry(...)` beside `mod-dust`,
 * `mod-dust-first-coins` and the core module `core-dust-generations`.
 *
 * - **What it gives**: both parts of `mod-dust`'s name `generation-paths`: the public file of the full groups' roots of
 *   the Dust generation tree (`file/generation-paths`, 32 bytes a group of 256 leaves, changed in place) and the PIR
 *   table of groups, each group's 256 leaves in one 8,192-byte record; and, at each height, the tree's `root` and the
 *   open group's `openRoot` for the manifest (with `changed`, which the table gives). A leaf is a generation record's
 *   hash (the Night's value, its owner's Dust public key, its initial nonce, its spent time), rewritten in place when
 *   the Night is spent. A wallet reads its first coin's group by one PIR request to pay a fee: the slot holds the leaf it
 *   hashes from its own first-coin record, the record gives the lower 8 siblings, the group roots and `openRoot` the
 *   upper 24 (`docs/private-sync/dust/generation-path.md`). It keeps no memo of upper nodes for this tree.
 * - **Its tree's size is `first-coins.entries`**: `generation-paths` is published only with `first-coins` (and so with
 *   `mod-dust-first-coins`); the sync module drops this submodule when its table's count is not that.
 * - **The era.** `mod-dust` serves the current ledger era: the tree starts empty at its first block, which the builder
 *   is told at each start; its file lives in the era's folder.
 * - **Nothing of its own is served or stored**: no route, no topic, no table, no migration. It registers its builder
 *   (the module library's `InPlacePathsBuilder`, `src/private-sync/tables/module/paths/in-place.ts`, over the rows of
 *   `./rows.ts`) with `mod-dust`'s registry from `on-start-api`; `mod-dust` calls it and serves what it gives.
 * - **The hash** is the ledger's, from the vendored `v9` package loaded on the main thread once
 *   (`src/ledger/tree-hash.ts`, shared with the other path modules). {@link modDustGenerationPaths} takes another, so a
 *   test passes a stand-in.
 * - **Requires** `mod-dust-registry` (so it runs only with `mod-dust`), `core-ledger-state`'s `ledger-state`
 *   (`core_ledger_state.dust_generation_tree`: the generation tree's size and root where they change) and `core-dust-generations`'
 *   `dust-generations` (each first coin's leaf and index, each update's new leaf). It starts mid-chain.
 */

import { z } from "zod";

import { DUST_GENERATIONS_ITEM } from "../../backbone/core-dust-generations/core-dust-generations.js";
import { LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { loadLedgerTreeHash } from "../../ledger/tree-hash.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import type { TreeHash } from "../../private-sync/merkle/index.js";
import { InPlacePathsBuilder, type InPlaceTreeRows } from "../../private-sync/tables/module/index.js";
import { dustRegistryOf, MOD_DUST_REGISTRY_ITEM } from "../mod-dust/mod-dust.js";
import { STORED_GENERATION_ROWS } from "./rows.js";

/** The module's id. */
export const MOD_DUST_GENERATION_PATHS_ID = "mod-dust-generation-paths";

/** The name this submodule gives, both its file and its table. */
export const GENERATION_PATHS_NAME = "generation-paths";

/** What {@link modDustGenerationPaths} may be given in place of its defaults (tests). */
export interface ModDustGenerationPathsOptions {
  /** The tree's hash: the ledger's from the `v9` package by default. */
  readonly hash?: () => TreeHash | Promise<TreeHash>;
  /** The stored rows: the core's tables by default. */
  readonly rows?: InPlaceTreeRows;
}

/** `mod-dust-generation-paths` with the hash and rows given (see the module comment). */
export function modDustGenerationPaths(options: ModDustGenerationPathsOptions = {}): DefinedModule<ModuleDeclaration> {
  const hash = options.hash ?? loadLedgerTreeHash;
  return defineModule({
    id: MOD_DUST_GENERATION_PATHS_ID,
    version: UMBRADB_VERSION,
    requires: [MOD_DUST_REGISTRY_ITEM, LEDGER_STATE_ITEM, DUST_GENERATIONS_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        const builder = new InPlacePathsBuilder({ id: MOD_DUST_GENERATION_PATHS_ID, name: GENERATION_PATHS_NAME, hash, rows: options.rows ?? STORED_GENERATION_ROWS });
        dustRegistryOf(p).register({ id: MOD_DUST_GENERATION_PATHS_ID, names: { [GENERATION_PATHS_NAME]: ["file", "table"] }, builder });
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** `mod-dust-generation-paths` over the ledger's hash and the core's stored rows. */
export const MOD_DUST_GENERATION_PATHS = modDustGenerationPaths();
