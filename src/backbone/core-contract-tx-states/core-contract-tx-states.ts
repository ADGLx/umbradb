/**
 * The core module `core-contract-tx-states`. For every contract a block touched it stores one row of
 * `core_contract_tx_states.states` per transaction that touched it, keyed by `(contract_address, height, tx_index)`,
 * with the key of the contract's state after that transaction. A dApp that follows a contract then reads one state per
 * transaction that changed it, in transaction order, where `core-contract-states` keeps one per block.
 *
 * It is off by default. It requires `ledger-state` and `contract-states`, whose providers cannot start mid-chain; it
 * can, since each of its rows depends only on the state before the block, which `core-ledger-state` holds. So the
 * requirement graph admits a start at h above 0 only where both providers were active at h − 1, and its rows start
 * at h.
 *
 * **Touched**: a transaction touches a contract when one of its actions on the contract applied. A call applied when
 * its guaranteed transcript ran (segment 0 succeeded) or its intent's segment succeeded; a deploy or a maintenance
 * update when its intent's segment succeeded. A transaction whose outcome is `failure`, and a system transaction,
 * touch nothing.
 *
 * **The keys** come from `core-ledger-state`. While this module is active at h, `core-ledger-state`'s `on-compute`
 * gives the ledger worker, for each transaction of the block, the contracts it calls, deploys or maintains. The worker
 * takes the key of each one the transaction touched on the state after it, checks each contract's last key against
 * the contract's key after the block, and persists the keys, never released, in the block's own batch. So each key
 * loads from the stored nodes like an end-of-block key; the block's last row for a contract has the key
 * `core_contract_states.states` holds and writes no node, and a transaction that changed nothing repeats the key
 * before it. The `ledger-state` item carries them (`transactionKeys`), ordered by address bytes, then transaction
 * index.
 *
 * **At `on-compute`** it puts the `block` item `contract-tx-states` (the rows, frozen); **at `on-db-write`** it writes
 * them in one statement. Its points run for every block it is active at. **The table** and every statement are in
 * `./sql.ts`; the read of one contract's states at one height, `contractTxStatesAt`, is in `./read.ts`.
 *
 * The declaration ({@link CORE_CONTRACT_TX_STATES}) is a constant built over its rule. A negative control's build
 * composes its own with {@link coreContractTxStates}.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { TransactionContractKey } from "../../ledger/types.js";
import { type BlockContext, type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { CONTRACT_STATES_ITEM } from "../core-contract-states/core-contract-states.js";
import { CORE_CONTRACT_TX_STATES_ID, LEDGER_STATE_ITEM } from "../core-ledger-state/core-ledger-state.js";
import { CONTRACT_TX_STATES_MIGRATIONS, type ContractTxStateRow, insertTxStateRows } from "./sql.js";

export { CORE_CONTRACT_TX_STATES_ID };

/** The `block` (and `table`) item it provides. */
export const CONTRACT_TX_STATES_ITEM = "contract-tx-states";

/** Block `b`'s rows: the keys the `ledger-state` item carries, in its order. */
export function contractTxStatesOf(b: BlockContext): ContractTxStateRow[] {
  const item = b.items.get(LEDGER_STATE_ITEM) as { readonly transactionKeys?: readonly TransactionContractKey[] } | undefined;
  if (!Array.isArray(item?.transactionKeys)) {
    throw new TypeError(
      `the block at height ${b.height} has no ledger-state item ${CORE_CONTRACT_TX_STATES_ID} can read: core-ledger-state ` +
        "puts it at on-compute",
    );
  }
  return (item.transactionKeys as readonly TransactionContractKey[]).map(({ address, txIndex, stateKey }) => ({ address, txIndex, stateKey }));
}

/** The `contract-tx-states` item of `b`; throws a `TypeError` when it has none. */
export function contractTxStatesItemOf(b: BlockContext): readonly ContractTxStateRow[] {
  const rows = b.items.get(CONTRACT_TX_STATES_ITEM);
  if (!Array.isArray(rows)) {
    throw new TypeError(
      `the block at height ${b.height} has no contract-tx-states item: ${CORE_CONTRACT_TX_STATES_ID} puts it at on-compute`,
    );
  }
  return rows as readonly ContractTxStateRow[];
}

/** Writes `rows`, block `height`'s, in one statement; none for no row. */
export async function writeTxStateRows(w: Pick<BlockWriteHandle, "execute">, height: bigint, rows: readonly ContractTxStateRow[]): Promise<void> {
  if (rows.length === 0) return;
  await insertTxStateRows(w, height, rows);
}

/** The rule a negative control may replace (see the module comment). */
export interface CoreContractTxStatesOptions {
  /** The block's rows: {@link contractTxStatesOf}, one per contract and transaction that touched it. */
  readonly rowsOf?: (b: BlockContext) => readonly ContractTxStateRow[];
}

/**
 * `core-contract-tx-states` with `options`' rule (see the module comment): a core module that requires `ledger-state`
 * and `contract-states`, provides `contract-tx-states` and can start mid-chain.
 */
export function coreContractTxStates(options: CoreContractTxStatesOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_CONTRACT_TX_STATES_ID,
    version: UMBRADB_VERSION,
    requires: [LEDGER_STATE_ITEM, CONTRACT_STATES_ITEM],
    provides: [
      {
        name: CONTRACT_TX_STATES_ITEM,
        lifetimes: ["block", "table"],
        table: { schema: "core_contract_tx_states", tables: ["states"], kind: "append-only" },
      },
    ],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: CONTRACT_TX_STATES_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-compute"(_p, b, _read, out) {
        out.put(CONTRACT_TX_STATES_ITEM, Object.freeze((options.rowsOf ?? contractTxStatesOf)(b).map((row) => Object.freeze({ ...row }))));
      },
      async "on-db-write"(_p, b, w) {
        await writeTxStateRows(w, b.height, contractTxStatesItemOf(b));
      },
    },
  });
}

/** `core-contract-tx-states` (see the module comment). */
export const CORE_CONTRACT_TX_STATES = coreContractTxStates();
