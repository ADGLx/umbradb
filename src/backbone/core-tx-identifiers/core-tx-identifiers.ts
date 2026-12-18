/**
 * The core module `core-tx-identifiers`: every identifier of every stored transaction, one row each in
 * `core_tx_identifiers.identifiers`, so a client finds a transaction by an identifier it holds. A wallet watches its
 * pending transaction by an identifier, not by its hash: a transaction merged with another keeps its identifiers but
 * changes its hash. The ledger adapter reads them with the block's own package (`ParsedTransaction.identifiers`,
 * `Transaction.identifiers()`); a system transaction has none.
 *
 * It requires `block-parsed`, is off by default, and may start mid-chain: each block's rows are its own, so a
 * transaction below its first height has no row. **At `on-db-write`** it writes the block's rows in one statement, and
 * refuses a block whose identifiers the adapter did not read, with the adapter's reason. **The table** and the
 * statement are in `./sql.ts`.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import { defineModule } from "../../modules/declaration.js";
import type { BlockParsed } from "../core-block-parsed/core-block-parsed.js";
import { BLOCK_PARSED_ITEM, blockParsedItemOf } from "../core-block-parsed/core-block-parsed.js";
import { type IdentifierRow, insertIdentifierRows, TX_IDENTIFIERS_MIGRATIONS } from "./sql.js";

/** The module's id. */
export const CORE_TX_IDENTIFIERS_ID = "core-tx-identifiers";

/** The `table` item it provides: `core_tx_identifiers.identifiers`. */
export const TX_IDENTIFIERS_ITEM = "tx-identifiers";

/** The rows of block `height`'s transactions; throws on a transaction whose identifiers were not read. */
export function identifierRowsOf(height: bigint, parsed: Pick<BlockParsed, "transactions">): IdentifierRow[] {
  const rows: IdentifierRow[] = [];
  for (const transaction of parsed.transactions) {
    const { identifiers } = transaction;
    if (!Array.isArray(identifiers)) {
      const reason = (identifiers as { unread?: unknown } | undefined)?.unread;
      throw new Error(
        `${CORE_TX_IDENTIFIERS_ID}: block ${height}, transaction ${transaction.index}: the ledger adapter did not read its identifiers: ` +
          (typeof reason === "string" ? reason : "the parsed transaction carries none"),
      );
    }
    identifiers.forEach((identifier: Uint8Array, seq: number) => rows.push({ txIndex: transaction.index, seq, identifier }));
  }
  return rows;
}

/** `core-tx-identifiers` (see the module comment): requires `block-parsed`, provides `tx-identifiers`, starts mid-chain. */
export const CORE_TX_IDENTIFIERS = defineModule({
  id: CORE_TX_IDENTIFIERS_ID,
  version: UMBRADB_VERSION,
  requires: [BLOCK_PARSED_ITEM],
  provides: [
    {
      name: TX_IDENTIFIERS_ITEM,
      lifetimes: ["table"],
      table: { schema: "core_tx_identifiers", tables: ["identifiers"], kind: "append-only" },
    },
  ],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: TX_IDENTIFIERS_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
  points: {
    async "on-db-write"(_p, b, w) {
      const rows = identifierRowsOf(b.height, blockParsedItemOf(b, CORE_TX_IDENTIFIERS_ID));
      if (rows.length > 0) await insertIdentifierRows(w, b.height, rows);
    },
  },
});
