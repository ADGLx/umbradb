/**
 * The `mod-chain` module: transactions by hash, blocks and the head over the module API, read from core tables. A
 * feature module, not one of the core's: a configuration enables it with `MOD_CHAIN.entry(...)`, beside the entry of
 * `core-block-parsed`. The documentation is `docs/mod-chain.md`.
 *
 * - **Three routes**, under the module's namespace, registered with the core, which checks their inputs and outputs
 *   against their zod schemas (`./schemas.ts`):
 *   - `getTransaction`, `GET /mod-chain/v1/transaction?hash=`: every stored transaction with that hash, by height;
 *   - `getBlock`, `GET /mod-chain/v1/block?height=` or `?hash=`: a block's header and its transactions;
 *   - `getHead`, `GET /mod-chain/v1/head`: the committed height read at, its hash, time and protocol version.
 * - **Requires** the core's `blocks` (`core_block_commit.blocks` and `runtimes`), `chain-identity` (block S's parent
 *   hash) and `core-block-parsed`'s table item `block-parsed` (`core_block_parsed.transactions`, with each outcome).
 *   **May use** `core-ledger-state`'s `segment-results`: without it every `segments` is null.
 * - **The GraphQL path**, `POST` and `GET /api/:version/graphql` (raw HTTP handlers, `./graphql.ts`): every request
 *   is answered with one GraphQL error naming what to use instead, so a client built for the official indexer's
 *   GraphQL API fails at once with a plain message. An instance a wallet reports as its `indexerUri` runs this module.
 * - **One index** on a core table, declared through `tableIndexes`: `core_block_parsed.transactions (tx_hash)`, not
 *   unique, since one hash may be stored at two heights.
 * - **Holds no state**: no table, no migration, no setting, and it may start at any height. Below its own first height
 *   a block with no transaction row is answered with `transactions: null` (`./handlers.ts`).
 * - **Files by role**: `./schemas.ts` the request and answer schemas, `./routes.ts` the routes, `./handlers.ts` what
 *   each route answers, and `./sql.ts` every statement it sends.
 */

import { z } from "zod";
import { BLOCK_PARSED_ITEM } from "../../backbone/core-block-parsed/core-block-parsed.js";
import { SEGMENT_RESULTS_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { defineModule } from "../../modules/declaration.js";
import { registerGraphqlRefusal } from "./graphql.js";
import { routesOf } from "./routes.js";

/** The module's id. */
export const MOD_CHAIN_ID = "mod-chain";

/** The `mod-chain` module. */
export const MOD_CHAIN = defineModule({
  id: MOD_CHAIN_ID,
  version: UMBRADB_VERSION,
  requires: ["blocks", "chain-identity", BLOCK_PARSED_ITEM],
  mayUse: [SEGMENT_RESULTS_ITEM],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  tableIndexes: [{ item: BLOCK_PARSED_ITEM, table: "transactions", columns: ["tx_hash"] }],
  points: {
    async "on-start-api"(p, api) {
      const { getTransaction, getBlock, getHead } = routesOf({
        segments: p.provided(SEGMENT_RESULTS_ITEM),
        firstHeight: p.revisions[0]?.start ?? 0n,
      });
      api.route(getTransaction);
      api.route(getBlock);
      api.route(getHead);
      registerGraphqlRefusal(api);
    },
  },
});
