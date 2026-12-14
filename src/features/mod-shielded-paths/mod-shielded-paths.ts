/**
 * The `mod-shielded-paths` module: shielded Merkle path PIR (layout C′), a submodule of `mod-shielded`. A public
 * module, off by default: a configuration enables it with `MOD_SHIELDED_PATHS.entry(...)` beside `mod-shielded`.
 *
 * - **What it gives**: both parts of `mod-shielded`'s name `paths`: the public file of the full groups' roots
 *   (`file/paths`, 32 bytes a group of 256 commitments) and the PIR table of groups, each group's 256 commitments in
 *   one 8,192-byte record; and, at each height, the tree's `root` and the open group's `openRoot` for the manifest. A
 *   wallet reads its coin's group by one PIR request, the group roots by byte range and the root from the manifest
 *   (`docs/private-sync/shielded/path.md`). `paths` is published only while `commitments`, whose `entries` is the
 *   tree's size, is published too.
 * - **Nothing of its own is served or stored**: no route, no topic, no table, no migration. It registers its builder
 *   (the module library's `PathsBuilder`, `src/private-sync/tables/module/paths/`, over the Zswap tree's rows of
 *   `./rows.ts`) with `mod-shielded`'s registry from `on-start-api`; `mod-shielded` calls it and serves what it gives.
 *   Its state is its file in `mod-shielded`'s folder and the tree in memory, restored at each start.
 * - **The hash** is the ledger's, from the vendored `v9` package loaded on the main thread at its first start
 *   (`src/ledger/tree-hash.ts`, shared with `mod-dust-paths`). {@link modShieldedPaths} takes another, so a test
 *   passes a stand-in.
 * - **Requires** `mod-shielded-registry` (so it runs only with `mod-shielded`), and the tables it reads:
 *   `core-ledger-state`'s `ledger-state` (`core_ledger_state.zswap_tree`: the Zswap tree's size and root where they
 *   change) and `ledger-events` (`core_ledger_state.zswap_outputs`: each shielded output's commitment and tree
 *   position). It starts
 *   mid-chain: added to a database synced from 0, it reads what the core stored.
 */

import { z } from "zod";

import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { loadLedgerTreeHash } from "../../ledger/tree-hash.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import type { TreeHash } from "../../private-sync/merkle/index.js";
import { PathsBuilder, type TreeRows } from "../../private-sync/tables/module/index.js";
import { MOD_SHIELDED_REGISTRY_ITEM, shieldedRegistryOf } from "../mod-shielded/mod-shielded.js";
import { STORED_ZSWAP_ROWS } from "./rows.js";

/** The module's id. */
export const MOD_SHIELDED_PATHS_ID = "mod-shielded-paths";

/** The name this submodule gives, both its file and its table. */
export const PATHS_NAME = "paths";

/** What {@link modShieldedPaths} may be given in place of its defaults (tests). */
export interface ModShieldedPathsOptions {
  /** The tree's hash: the ledger's from the `v9` package by default. */
  readonly hash?: () => TreeHash | Promise<TreeHash>;
  /** The stored rows: `core-ledger-state`'s tables by default. */
  readonly rows?: TreeRows;
}

/** `mod-shielded-paths` with the hash and rows given (see the module comment). */
export function modShieldedPaths(options: ModShieldedPathsOptions = {}): DefinedModule<ModuleDeclaration> {
  const hash = options.hash ?? loadLedgerTreeHash;
  return defineModule({
    id: MOD_SHIELDED_PATHS_ID,
    version: UMBRADB_VERSION,
    requires: [MOD_SHIELDED_REGISTRY_ITEM, LEDGER_STATE_ITEM, LEDGER_EVENTS_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        const builder = new PathsBuilder({ id: MOD_SHIELDED_PATHS_ID, name: PATHS_NAME, hash, rows: options.rows ?? STORED_ZSWAP_ROWS });
        shieldedRegistryOf(p).register({ id: MOD_SHIELDED_PATHS_ID, names: { [PATHS_NAME]: ["file", "table"] }, builder });
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** `mod-shielded-paths` over the ledger's hash and `core-ledger-state`'s rows. */
export const MOD_SHIELDED_PATHS = modShieldedPaths();
