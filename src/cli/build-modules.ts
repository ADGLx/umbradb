/**
 * The modules the `umbradb` command's build carries: UmbraDB's own (its backbone parts and core modules), and the user
 * modules the configuration file exports (`export const modules = [stats]`, `src/config/load.ts`'s
 * `LoadedConfig.modules`). For the command, the configuration file is the host program: it imports the modules it
 * ships, and nothing is loaded by name at run time.
 *
 * **How the file's modules join the build** ({@link commandBuild}). They are the build's user modules, in the order
 * the file lists them, after UmbraDB's own backbone parts and core modules. They are validated with them, as every
 * host's user modules are (`validateDeclarations`), so a fault names the user module by its position:
 * - a list element that is no declaration (`invalid-declaration`);
 * - a module listed twice, or with the id of another (`duplicate-id`);
 * - a user module with an id of UmbraDB's own (`core`, `core-…`: `reserved-prefix`, which user modules are refused).
 *
 * The command never drops or merges a listed module: what the file lists is what runs.
 *
 * **The backbone and the core modules.**
 * - The backbone: `core-chain`, `core-block-fetch` (the node source and the block items), `core-block-commit`,
 *   `core-digest`, and the admin parts `core-health`, `core-status`, `core-config`.
 * - The core modules, each off unless a configuration enables it, in the fixed order of the core modules:
 *   `core-chain-events`, `core-block-parsed`, `core-tx-results`, `core-ledger-state`, `core-contract-states`,
 *   `core-contract-tx-states`, `core-contract-logs-full`, the development-only `core-contract-logs-fast`,
 *   `core-dust-generations`, `core-dust-spends`, `core-ledger-parameters` and `core-unshielded`.
 */

import { CORE_BLOCK_COMMIT } from "../backbone/core-block-commit/core-block-commit.js";
import { CORE_BLOCK_FETCH } from "../backbone/core-block-fetch/core-block-fetch.js";
import { CORE_BLOCK_PARSED } from "../backbone/core-block-parsed/core-block-parsed.js";
import { CORE_CHAIN } from "../backbone/core-chain/index.js";
import { CORE_CHAIN_EVENTS } from "../backbone/core-chain-events/core-chain-events.js";
import { CORE_CONFIG } from "../backbone/core-config/core-config.js";
import { CORE_CONTRACT_LOGS_FAST } from "../backbone/core-contract-logs-fast/core-contract-logs-fast.js";
import { CORE_CONTRACT_LOGS_FULL } from "../backbone/core-contract-logs-full/core-contract-logs-full.js";
import { CORE_CONTRACT_STATES } from "../backbone/core-contract-states/core-contract-states.js";
import { CORE_CONTRACT_TX_STATES } from "../backbone/core-contract-tx-states/core-contract-tx-states.js";
import { CORE_DIGEST } from "../backbone/core-digest/index.js";
import { CORE_DUST_GENERATIONS } from "../backbone/core-dust-generations/core-dust-generations.js";
import { CORE_DUST_SPENDS } from "../backbone/core-dust-spends/core-dust-spends.js";
import { CORE_HEALTH } from "../backbone/core-health/core-health.js";
import { CORE_LEDGER_PARAMETERS } from "../backbone/core-ledger-parameters/core-ledger-parameters.js";
import { CORE_LEDGER_STATE } from "../backbone/core-ledger-state/core-ledger-state.js";
import { CORE_STATUS } from "../backbone/core-status/core-status.js";
import { CORE_TX_RESULTS } from "../backbone/core-tx-results/core-tx-results.js";
import { CORE_UNSHIELDED } from "../backbone/core-unshielded/core-unshielded.js";
import type { ModuleDeclaration } from "../modules/declaration.js";
import type { DeclarationSet } from "../modules/validation.js";

/** The backbone parts (see the module comment). */
export const BACKBONE: readonly ModuleDeclaration[] = Object.freeze([
  CORE_CHAIN,
  CORE_BLOCK_FETCH,
  CORE_BLOCK_COMMIT,
  CORE_DIGEST,
  CORE_HEALTH,
  CORE_STATUS,
  CORE_CONFIG,
]);

/** The core modules the command's build ships, each off unless a configuration enables it. */
export const CORE_MODULES: readonly ModuleDeclaration[] = Object.freeze([
  CORE_CHAIN_EVENTS,
  CORE_BLOCK_PARSED,
  CORE_TX_RESULTS,
  CORE_LEDGER_STATE,
  CORE_CONTRACT_STATES,
  CORE_CONTRACT_TX_STATES,
  CORE_CONTRACT_LOGS_FULL,
  CORE_CONTRACT_LOGS_FAST,
  CORE_DUST_GENERATIONS,
  CORE_DUST_SPENDS,
  CORE_LEDGER_PARAMETERS,
  CORE_UNSHIELDED,
]);

/**
 * The command's build, with `user` — the configuration file's `modules` — as its user modules, not validated: the
 * resolver validates it (`resolveDeclarations`, `src/runner/resolve.ts`), the only caller outside the tests; see the
 * module comment.
 */
export function commandBuild(user: readonly unknown[] = []): DeclarationSet {
  return { backbone: [...BACKBONE], core: [...CORE_MODULES], user: [...user] };
}
