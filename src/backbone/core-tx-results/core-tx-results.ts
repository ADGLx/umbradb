/**
 * The core module `core-tx-results`: each transaction's outcome as the chain recorded it (`success`, `partial` or
 * `failure`), as the `block` item `tx-results`. It has no table: `core_block_parsed.transactions` stores each outcome.
 * It is off by default and may start mid-chain.
 *
 * **The outcome** of each transaction is `block-parsed`'s, read from the chain event that placed it
 * (`../core-block-parsed/outcomes.ts`).
 *
 * **The item** `tx-results` holds the outcomes in transaction order: `tx-results[i]` belongs to
 * `block-parsed.transactions[i]`. It is a frozen array of `ChainOutcome` (`src/ledger/types.ts`), exactly what the
 * ledger's `apply` takes as `ApplyInput.outcomes`, so `core-ledger-state` passes it on unchanged.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { ChainOutcome } from "../../ledger/types.js";
import { type BlockContext, defineModule, type ItemSink } from "../../modules/declaration.js";
import { blockParsedItemOf } from "../core-block-parsed/core-block-parsed.js";

/** The module's id. */
export const CORE_TX_RESULTS_ID = "core-tx-results";

/** The `block` item it provides. */
export const TX_RESULTS_ITEM = "tx-results";

/** Block `b`'s `tx-results`: one outcome per transaction of `block-parsed`, in its order (see the module comment). */
export function txResultsOf(b: BlockContext): readonly ChainOutcome[] {
  const { transactions } = blockParsedItemOf(b, CORE_TX_RESULTS_ID);
  return Object.freeze(transactions.map((transaction) => transaction.outcome));
}

/** `core-tx-results`' `on-parse`: puts {@link txResultsOf}'s item. */
export async function coreTxResultsOnParse(b: BlockContext, out: ItemSink): Promise<void> {
  out.put(TX_RESULTS_ITEM, txResultsOf(b));
}

/** The `tx-results` item of `b`; throws a `TypeError` when it has none. */
export function txResultsItemOf(b: BlockContext): readonly ChainOutcome[] {
  const results = b.items.get(TX_RESULTS_ITEM);
  if (!Array.isArray(results)) {
    throw new TypeError(
      `the block at height ${b.height} has no tx-results item core-tx-results provides: it puts it at on-parse`,
    );
  }
  return results as readonly ChainOutcome[];
}

/**
 * `core-tx-results` (see the module comment): a core module that requires `block-parsed` and provides `tx-results`, a
 * `block` item with no table.
 */
export const CORE_TX_RESULTS = defineModule({
  id: CORE_TX_RESULTS_ID,
  version: UMBRADB_VERSION,
  requires: ["block-parsed"],
  provides: [{ name: TX_RESULTS_ITEM, lifetimes: ["block"] }],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  points: {
    async "on-parse"(_p, b, out) {
      await coreTxResultsOnParse(b, out);
    },
  },
});
