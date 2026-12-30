/**
 * The `mod-chain` module: transactions by hash, blocks, ranges of blocks and the head over the module API, read from
 * core tables. A feature module, not one of the core's: a configuration enables it with `MOD_CHAIN.entry(...)`, beside
 * the entry of `core-block-parsed`. The documentation is `docs/mod-chain.md`.
 *
 * - **Four routes**, in the area `chain`, registered with the core, which checks their inputs and outputs
 *   against their zod schemas (`./schemas.ts`):
 *   - `getTransaction`, `GET /chain/transaction?hash=` or `?identifier=`: every stored transaction with that
 *     hash or identifier, by height;
 *   - `getBlock`, `GET /chain/block?height=` or `?hash=`: a block's header and its transactions;
 *   - `getHead`, `GET /chain/head`: the committed height read at, its hash, time and protocol version;
 *   - `getBlocks`, `GET /chain/blocks?from=&to=&include=&contract=&skip=`: a range of blocks, each with its
 *     header, its transactions and the parts asked, bounded by the core's `apiRangeHeights` and `apiRangeBytes`
 *     (`./blocks.ts`, `./parts.ts`).
 * - **Requires** the core's `blocks` (`core_block_commit.blocks` and `runtimes`), `chain-identity` (block S's parent
 *   hash), `config` (the network, for unshielded addresses), `core-chain-events`' `chain-events` and
 *   `core-block-parsed`'s table item `block-parsed` (`core_block_parsed.transactions`, with each outcome). **May use**
 *   `core-ledger-state`'s `segment-results` (without it every `segments` is null), `ledger-state` and `ledger-events`,
 *   `core-contract-states`' `contract-states`, `core-contract-tx-states`' `contract-tx-states`, `core-unshielded`'s
 *   `unshielded-outputs` and `core-tx-identifiers`' `tx-identifiers` (without it a lookup by identifier is refused and
 *   every `identifiers` is null): `getBlocks` serves the part of each only where a part of the process provides it, and gives
 *   the contract states after each transaction only where `contract-tx-states` is provided.
 * - **The GraphQL path**, `POST` and `GET /api/:version/graphql` (raw HTTP handlers, `./graphql.ts`): every request
 *   is answered with one GraphQL error naming what to use instead, so a client built for the official indexer's
 *   GraphQL API fails at once with a plain message. An instance a wallet reports as its `indexerUri` runs this module.
 * - **Indexes** on core tables, declared through `tableIndexes` ({@link MOD_CHAIN_INDEXES}), each built only while a part
 *   provides its item: `core_block_parsed.transactions (tx_hash)`, not unique, since one hash may be stored at two
 *   heights; and the reads by height of `getBlocks` on tables keyed otherwise.
 * - **One setting**, `networkId`: the network identifier of unshielded addresses on a `custom` network, refused on a
 *   known one.
 * - **Holds no state**: no table, no migration, and it may start at any height. Below its own first height a block with
 *   no transaction row is answered with `transactions: null` (`./handlers.ts`), and `getBlocks` refuses a range there.
 * - **Holds no network rule**: no limit, queue or retry policy of its own; the bounds of a range are the core's.
 * - **Files by role**: `./schemas.ts` the request and answer schemas, `./routes.ts` the routes, `./handlers.ts` what
 *   the single-block routes answer, `./blocks.ts` what `getBlocks` answers, `./parts.ts` its parts' needs and the
 *   heights they cover, and `./sql.ts` every statement it sends.
 */

import { z } from "zod";
import { BLOCK_PARSED_ITEM } from "../../backbone/core-block-parsed/core-block-parsed.js";
import { CHAIN_EVENTS_ITEM } from "../../backbone/core-chain-events/core-chain-events.js";
import { CONTRACT_STATES_ITEM } from "../../backbone/core-contract-states/core-contract-states.js";
import { sharedContractStateReader } from "../../backbone/core-contract-states/read.js";
import { CONTRACT_TX_STATES_ITEM } from "../../backbone/core-contract-tx-states/core-contract-tx-states.js";
import { TX_IDENTIFIERS_ITEM } from "../../backbone/core-tx-identifiers/core-tx-identifiers.js";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM, SEGMENT_RESULTS_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UNSHIELDED_OUTPUTS_ITEM } from "../../backbone/core-unshielded/core-unshielded.js";
import { CORE_ENTRY_ID } from "../../config/entries.js";
import type { CheckedConfig } from "../../config/validate.js";
import type { ReadOnlyDatabase } from "../../db/api.js";
import { NETWORK_ID_PATTERN, unshieldedAddressPrefix } from "../../helpers/bech32m.js";
import { defineModule, type ProcessContext, type TableIndexDeclaration } from "../../modules/declaration.js";
import { registerGraphqlRefusal } from "./graphql.js";
import { routesOf } from "./routes.js";

/** The module's id. */
export const MOD_CHAIN_ID = "mod-chain";

/** The core's network setting for a network no build knows the identifier of. */
const CUSTOM_NETWORK = "custom";

/**
 * The module's settings: `networkId`, the network identifier the unshielded addresses `getBlocks` writes carry
 * (`mn_addr_<networkId>1…`), given on a `custom` network and only there. On the known networks the identifier is the
 * core's `network`.
 */
const settingsSchema = z.object({
  networkId: z.string().regex(NETWORK_ID_PATTERN, { error: "expected a network identifier: lowercase letters, digits and hyphens" }).optional().meta({ kind: "operational" }),
});

/**
 * The prefix of unshielded addresses for the core setting `network` and the module's setting `networkId`: the
 * network's own on a known network (`mn_addr` on mainnet, `mn_addr_<network>` on the others), `networkId`'s on a
 * `custom` one. Throws when a known network is given a `networkId`, and when a `custom` network has none while
 * `writesAddresses` (a part of the process provides `unshielded-outputs`); null for a `custom` network without one
 * otherwise.
 */
export function addressPrefix(network: string, networkId: string | undefined, writesAddresses: boolean): string | null {
  if (network === CUSTOM_NETWORK) {
    if (networkId !== undefined) return unshieldedAddressPrefix(networkId);
    if (!writesAddresses) return null;
    throw new Error(
      `${MOD_CHAIN_ID}: on a custom network that runs core-unshielded its setting networkId is required: the network identifier unshielded addresses carry (mn_addr_<networkId>1…)`,
    );
  }
  if (networkId !== undefined) {
    throw new Error(`${MOD_CHAIN_ID}: its setting networkId is given only with the network custom: the addresses of ${network} carry the network's own identifier`);
  }
  return unshieldedAddressPrefix(network);
}

/** The prefix of unshielded addresses in the process of `p`, from the core's `network` (the `config` item) and `networkId`. */
function addressPrefixOf(p: ProcessContext): string | null {
  const config = p.items.get("config") as Pick<CheckedConfig, "entries"> | undefined;
  const network = config?.entries.find((entry) => entry.id === CORE_ENTRY_ID && entry.buildVersion)?.settings?.network;
  if (typeof network !== "string") throw new Error(`${MOD_CHAIN_ID} ran without the core's network setting (the config item), which it requires`);
  const networkId = p.revisions.at(-1)?.settings.networkId;
  return addressPrefix(network, typeof networkId === "string" ? networkId : undefined, p.provided(UNSHIELDED_OUTPUTS_ITEM));
}

/**
 * The indexes the module declares on core tables (`tableIndexes`), each built only while a part provides its item:
 * transactions by hash, and `getBlocks`' reads by height of the tables whose keys do not start with the height.
 */
export const MOD_CHAIN_INDEXES: readonly TableIndexDeclaration[] = Object.freeze([
  { item: BLOCK_PARSED_ITEM, table: "transactions", columns: ["tx_hash"] },
  // The outputs a span created, and those it spent: `core_unshielded.outputs` is keyed by intent hash and output number.
  { item: UNSHIELDED_OUTPUTS_ITEM, table: "outputs", columns: ["height", "tx_index", "seq"] },
  { item: UNSHIELDED_OUTPUTS_ITEM, table: "outputs", columns: ["spent_height", "spent_tx_index"], where: "spent_height IS NOT NULL" },
  // The contracts a span touched: `core_contract_states.states` is keyed by contract, then height.
  { item: CONTRACT_STATES_ITEM, table: "states", columns: ["height", "contract_address"] },
  // The states after each transaction a span recorded: `core_contract_tx_states.states` is keyed by contract, then height.
  { item: CONTRACT_TX_STATES_ITEM, table: "states", columns: ["height"] },
]);

/** The `mod-chain` module. */
export const MOD_CHAIN = defineModule({
  id: MOD_CHAIN_ID,
  version: "0.10.0",
  requires: ["blocks", "chain-identity", BLOCK_PARSED_ITEM, CHAIN_EVENTS_ITEM, "config", "db"],
  mayUse: [
    SEGMENT_RESULTS_ITEM,
    LEDGER_STATE_ITEM,
    LEDGER_EVENTS_ITEM,
    CONTRACT_STATES_ITEM,
    CONTRACT_TX_STATES_ITEM,
    UNSHIELDED_OUTPUTS_ITEM,
    TX_IDENTIFIERS_ITEM,
  ],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  tableIndexes: [...MOD_CHAIN_INDEXES],
  points: {
    async "on-start-api"(p, api) {
      // The first point that sees the config item: a network the module cannot name addresses for stops the start here.
      const { getTransaction, getBlock, getHead, getBlocks } = routesOf({
        segments: p.provided(SEGMENT_RESULTS_ITEM),
        firstHeight: p.revisions[0]?.start ?? 0n,
        provided: (item) => p.provided(item),
        addressPrefix: addressPrefixOf(p),
        rebuildState: (ref, signal) => sharedContractStateReader().rebuild(p.items.get("db") as ReadOnlyDatabase, ref, signal),
      });
      api.route(getTransaction);
      api.route(getBlock);
      api.route(getHead);
      api.route(getBlocks);
      registerGraphqlRefusal(api);
    },
  },
});
