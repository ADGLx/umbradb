/**
 * The `mod-dust-paths` module: Dust commitment PIR (layout C′), a submodule of `mod-dust`. A module, off by
 * default: a configuration enables it with `MOD_DUST_PATHS.entry(...)` beside `mod-dust` and the Dust core modules.
 *
 * - **What it gives**: both parts of `mod-dust`'s name `paths`: the public file of the full groups' roots of the Dust
 *   commitment tree (`file/paths`, 32 bytes a group of 256 commitments) and the PIR table of groups, each group's 256
 *   commitments in one 8,192-byte record; and, at each height, the tree's size (`leaves`), its `root` and the open
 *   group's `openRoot` for the manifest. At every sync a wallet reads, in one padded call, the group of every coin its
 *   walk reached: each record's slot checks a coin (its commitment, which the wallet computes), the chain ending at
 *   the coin reached through coins that passed, and the same record gives that coin's lower 8 siblings to pay a fee;
 *   the group roots and `openRoot` give the upper 24 (`docs/private-sync/dust/commitment-path.md`). `paths` depends on
 *   no other name.
 * - **The era.** `mod-dust` serves the current ledger era: the tree starts empty at its first block, which the builder
 *   is told at each start; its file lives in the era's folder.
 * - **Nothing of its own is served or stored**: no route, no topic, no table, no migration. It registers its builder
 *   (the module library's `PathsBuilder`, `src/private-sync/tables/module/paths/`, over the Dust commitment tree's rows
 *   of `./rows.ts`) with `mod-dust`'s registry from `on-start-api`; `mod-dust` calls it and serves what it gives. Its
 *   state is its file and the tree in memory, restored at each start.
 * - **The hash** is the ledger's, from the vendored `v9` package loaded on the main thread at its first start
 *   (`src/ledger/tree-hash.ts`, shared with `mod-shielded-paths`): a leaf is a commitment's bytes 0 to 30, the record
 *   keeps all 32. {@link modDustPaths} takes another, so a test passes a stand-in.
 * - **Requires** `mod-dust-registry` (so it runs only with `mod-dust`), and the tables it reads: `core-ledger-state`'s
 *   `ledger-state` (`core_ledger_state.dust_commitment_tree`: the Dust commitment tree's size and root where they
 *   change),
 *   `core-dust-generations`' `dust-generations` (each first coin's commitment and position) and `core-dust-spends`'
 *   `dust-spends` (each spend's new coin's). It starts mid-chain: added to a database synced from 0, it reads what the
 *   core stored.
 */

import { z } from "zod";

import { DUST_GENERATIONS_ITEM } from "../../backbone/core-dust-generations/core-dust-generations.js";
import { DUST_SPENDS_ITEM } from "../../backbone/core-dust-spends/core-dust-spends.js";
import { LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { loadLedgerTreeHash } from "../../ledger/tree-hash.js";
import { type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import type { TreeHash } from "../../private-sync/merkle/index.js";
import { PathsBuilder, type TreeRows } from "../../private-sync/tables/module/index.js";
import { dustRegistryOf, MOD_DUST_REGISTRY_ITEM } from "../mod-dust/mod-dust.js";
import { STORED_DUST_COMMITMENT_ROWS } from "./rows.js";

/** The module's id. */
export const MOD_DUST_PATHS_ID = "mod-dust-paths";

/** The name this submodule gives, both its file and its table. */
export const DUST_PATHS_NAME = "paths";

/** What {@link modDustPaths} may be given in place of its defaults (tests). */
export interface ModDustPathsOptions {
  /** The tree's hash: the ledger's from the `v9` package by default. */
  readonly hash?: () => TreeHash | Promise<TreeHash>;
  /** The stored rows: the core's tables by default. */
  readonly rows?: TreeRows;
}

/** `mod-dust-paths` with the hash and rows given (see the module comment). */
export function modDustPaths(options: ModDustPathsOptions = {}): DefinedModule<ModuleDeclaration> {
  const hash = options.hash ?? loadLedgerTreeHash;
  return defineModule({
    id: MOD_DUST_PATHS_ID,
    version: UMBRADB_VERSION,
    requires: [MOD_DUST_REGISTRY_ITEM, LEDGER_STATE_ITEM, DUST_GENERATIONS_ITEM, DUST_SPENDS_ITEM],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        const builder = new PathsBuilder({ id: MOD_DUST_PATHS_ID, name: DUST_PATHS_NAME, hash, rows: options.rows ?? STORED_DUST_COMMITMENT_ROWS, leaves: true });
        dustRegistryOf(p).register({ id: MOD_DUST_PATHS_ID, names: { [DUST_PATHS_NAME]: ["file", "table"] }, builder });
      },
    },
  }) as DefinedModule<ModuleDeclaration>;
}

/** `mod-dust-paths` over the ledger's hash and the core's stored rows. */
export const MOD_DUST_PATHS = modDustPaths();
