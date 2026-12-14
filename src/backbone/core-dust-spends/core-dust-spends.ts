/**
 * The core module `core-dust-spends`: every Dust spend (`dust-spend-processed`) of ledger 9 or later, as values. For
 * each spend it stores one row of `core_dust_spends.spends`: the spent coin's nullifier, the time the spend declared,
 * the fee it paid, and the new coin's commitment and its position in the Dust commitment tree, which a wallet derives
 * its next coin from. No reader decodes ledger bytes: the ledger adapter reads the values from the event with the
 * block's own package (`LedgerEvent.dust`), and `core-ledger-state` puts them in its `ledger-events` item.
 *
 * It requires `ledger-events`, so it is off by default and cannot start mid-chain (`core-ledger-state` cannot). A block
 * of ledger 8 has no row: the fork to ledger 9 wiped the Dust state, so no spend of ledger 8 concerns a coin that still
 * exists (`../dust-events.ts`). Each stored spend is checked against what `core-ledger-state` extracted of the same
 * event.
 *
 * **At `on-compute`** it puts the `block` item `dust-spends`: the block's spends in emission order, each a frozen
 * {@link DustSpendRow}, read with {@link dustSpendsItemOf}. **At `on-db-write`** it writes them in one statement. **The
 * table** and the statement are in `./sql.ts`.
 *
 * The declaration ({@link CORE_DUST_SPENDS}) is a constant built over its rule. A negative control's build composes its
 * own with {@link coreDustSpends}.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { DustSpend } from "../../ledger/types.js";
import { type BlockContext, type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { LEDGER_EVENTS_ITEM } from "../core-ledger-state/core-ledger-state.js";
import { type DustRow, dustRowsOf } from "../dust-events.js";
import { DUST_SPENDS_MIGRATIONS, insertSpendRows } from "./sql.js";

/** The module's id. */
export const CORE_DUST_SPENDS_ID = "core-dust-spends";

/** The `block` (and `table`) item it provides. */
export const DUST_SPENDS_ITEM = "dust-spends";

/** A Dust spend as the module stores it: its values, its transaction and its number among the transaction's events. */
export type DustSpendRow = DustRow<DustSpend>;

/** Block `b`'s spends (see the module comment). */
export function dustSpendsOf(b: BlockContext): DustSpendRow[] {
  return dustRowsOf(b, CORE_DUST_SPENDS_ID, ["spend"]);
}

/** The `dust-spends` item of `b`; throws a `TypeError` when it has none. */
export function dustSpendsItemOf(b: BlockContext): readonly DustSpendRow[] {
  const rows = b.items.get(DUST_SPENDS_ITEM);
  if (!Array.isArray(rows)) {
    throw new TypeError(`the block at height ${b.height} has no dust-spends item: ${CORE_DUST_SPENDS_ID} puts it at on-compute`);
  }
  return rows as readonly DustSpendRow[];
}

/** Writes `rows`, block `height`'s, in one statement; none for no row. */
export async function writeSpendRows(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly DustSpendRow[]): Promise<void> {
  if (rows.length === 0) return;
  await insertSpendRows(w, height, rows);
}

/** The rule a negative control may replace (see the module comment). */
export interface CoreDustSpendsOptions {
  /** The block's rows: {@link dustSpendsOf}. */
  readonly rowsOf?: (b: BlockContext) => readonly DustSpendRow[];
}

/**
 * `core-dust-spends` with `options`' rule (see the module comment): a core module that requires `ledger-events` and
 * `ledger-version`, provides `dust-spends` and cannot start mid-chain.
 */
export function coreDustSpends(options: CoreDustSpendsOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_DUST_SPENDS_ID,
    version: UMBRADB_VERSION,
    requires: [LEDGER_EVENTS_ITEM, "ledger-version"],
    provides: [
      {
        name: DUST_SPENDS_ITEM,
        lifetimes: ["block", "table"],
        table: { schema: "core_dust_spends", tables: ["spends"], kind: "append-only" },
      },
    ],
    startsMidChain: false,
    configSchema: z.object({}),
    migrations: DUST_SPENDS_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-compute"(_p, b, _read, out) {
        out.put(DUST_SPENDS_ITEM, Object.freeze([...(options.rowsOf ?? dustSpendsOf)(b)]));
      },
      async "on-db-write"(_p, b, w) {
        await writeSpendRows(w, b.height, dustSpendsItemOf(b));
      },
    },
  });
}

/** `core-dust-spends` (see the module comment). */
export const CORE_DUST_SPENDS = coreDustSpends();
