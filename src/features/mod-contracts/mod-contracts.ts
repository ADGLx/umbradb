/**
 * The `mod-contracts` module: a contract's state, its deploy record and its MIP-0002 events over the module API, read
 * from core tables. A feature module, not one of the core's: a configuration enables it with
 * `MOD_CONTRACTS.entry(...)`, beside the core modules it needs. The documentation is `docs/mod-contracts.md`.
 *
 * - **Routes**, under the module's namespace, registered with the core, which checks their inputs and outputs against
 *   their zod schemas (`./schemas.ts`):
 *   - `getState`, `GET /mod-contracts/v1/state`: a contract's state at a height, with the block it was recorded at,
 *     the asked block's hash and protocol version, and the ledger parameters in force after it;
 *   - `getDeploy`, `GET /mod-contracts/v1/deploy`: where a contract was deployed;
 *   - `getEvents`, `GET /mod-contracts/v1/events`: a contract's MIP-0002 events a page at a time, each with its data
 *     decoded into its type's fields (`./decode.ts`).
 * - **One index** on a core table, `contract_logs.logs (contract_address, height, tx_index, log_index)` ({@link
 *   EVENTS_INDEX}), which UmbraDB builds at startup. The deploy and state reads use the tables' own keys.
 * - **Requires** `contract-states` (`core_contract_states.states`), `ledger-state` (the stored nodes a state is read
 *   from), `ledger-parameters` (its process item), `ledger-events` (`contract_deploys`), `contract-logs`,
 *   `block-parsed` (each transaction's hash and outcome) and `blocks` (hashes, times and the runtimes). Startup
 *   refuses it where a provider is missing. `core-contract-states`, `core-ledger-state` and the contract log modules
 *   are off by default and cannot start mid-chain: an instance serves contracts only if it synced with them from
 *   genesis, or was restored from a backup that did.
 * - **One setting**, `maxStateBytes` (operational): the most bytes of nodes one state read may take, 16 MiB by
 *   default. The module reads states with its own `ContractStateReader`, built with it.
 * - **Holds no state**: no table and no migration, and no callback but `on-start-api`. It may start at any height.
 *   Its routes only read, and it holds no admission, queueing or retry rule.
 * - **Files by role**: `./schemas.ts` the request and answer schemas, `./routes.ts` the routes, `./handlers.ts` what
 *   each route answers, `./sql.ts` the statements it sends, and `./decode.ts` the decoder of an event's fields.
 */

import { z } from "zod";
import { CONTRACT_LOGS_ITEM } from "../../backbone/contract-logs/contract-logs.js";
import { BLOCK_PARSED_ITEM } from "../../backbone/core-block-parsed/core-block-parsed.js";
import { CONTRACT_STATES_ITEM } from "../../backbone/core-contract-states/core-contract-states.js";
import { ContractStateReader } from "../../backbone/core-contract-states/read.js";
import { LEDGER_PARAMETERS_ITEM, ledgerParameterReaderOf } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { defineModule, type ProcessContext } from "../../modules/declaration.js";
import { routesOf } from "./routes.js";

/** The module's id. */
export const MOD_CONTRACTS_ID = "mod-contracts";

/** The default of `maxStateBytes`: 16 MiB. */
export const DEFAULT_MAX_STATE_BYTES = 16 * 1024 * 1024;

/** The module's settings: `maxStateBytes`, the most bytes of nodes one state read may take. */
export const settingsSchema = z.object({
  maxStateBytes: z.int().min(1).default(DEFAULT_MAX_STATE_BYTES).meta({ kind: "operational" }),
});
export type ModContractsSettings = z.output<typeof settingsSchema>;

/** The settings of the module's last revision in `p`. */
export function settingsOf(p: ProcessContext): ModContractsSettings {
  return settingsSchema.parse(p.revisions.at(-1)?.settings ?? {});
}

/** The index `getEvents` reads a contract's logs in order with: `contract_logs.logs (contract_address, height, tx_index, log_index)`. */
export const EVENTS_INDEX = Object.freeze({ item: CONTRACT_LOGS_ITEM, table: "logs", columns: ["contract_address", "height", "tx_index", "log_index"] });

/** The `mod-contracts` module. */
export const MOD_CONTRACTS = defineModule({
  id: MOD_CONTRACTS_ID,
  version: UMBRADB_VERSION,
  requires: [CONTRACT_STATES_ITEM, LEDGER_STATE_ITEM, LEDGER_PARAMETERS_ITEM, LEDGER_EVENTS_ITEM, CONTRACT_LOGS_ITEM, BLOCK_PARSED_ITEM, "blocks"],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  tableIndexes: [EVENTS_INDEX],
  points: {
    async "on-start-api"(p, api) {
      const states = new ContractStateReader({ maxBytes: settingsOf(p).maxStateBytes });
      const { getState, getDeploy, getEvents } = routesOf({
        states,
        parametersAt: (height, read) => ledgerParameterReaderOf(p).at(height, read),
      });
      api.route(getState);
      api.route(getDeploy);
      api.route(getEvents);
    },
  },
});
