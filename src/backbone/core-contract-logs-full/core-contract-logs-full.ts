/**
 * The core module `core-contract-logs-full`: the MIP-0002 events of every block, as the shared item `contract-logs`
 * (`../contract-logs/`) and its tables `contract_logs.logs` and `contract_logs.unresolved`. It takes them one of two
 * ways, chosen by whether `core-ledger-state` runs at the block:
 *
 * - **With `core-ledger-state`** (its `vm-logs`, which the module may use): exactly as the ledger emitted them while
 *   applying the block, the contract logs of the applied segments only, so none from a fallible segment that failed.
 *   `core-ledger-state` cannot start mid-chain, so a database that enables it starts at 0 or from a restored backup.
 * - **Without it**: read from the block's transcripts, with no ledger state (`./transcripts.ts`), so the module may
 *   start at any height. A log site it cannot read exactly is an unresolved site: it is recorded, with its reason, and
 *   never turned into a log.
 *
 * It is off by default. Ledger v8 has no MIP-0002 logs, so no v8 block has a row.
 *
 * **Its ledger task** (`./task.ts`) runs in the ledger worker on the block's one parse. It reads each transaction's
 * `log` sites, in the ledger's emission order; there are none on ledger v8. The result is the module's `block` item
 * `contract-log-sites`, put before the module's own `on-parse` (`src/ledger/tasks.ts`). It runs with or without
 * `core-ledger-state`, since a declaration's tasks are fixed; with it, the sites are not read.
 *
 * **At `on-compute`** (after `core-ledger-state`'s when it runs, and after `core-block-parsed`'s and
 * `core-chain-events`') it puts `contract-logs`:
 * - with `vm-logs` ({@link ledgerLogsOf}): each `VmLog` of the block as a {@link ContractLog}, with its transaction,
 *   its number in the block, the contract, the entry point, the logical segment, the version, the event type and the
 *   data, as the ledger gave them, and no unresolved site;
 * - without ({@link transcriptLogsOf}): the sites of each transaction, with its chain outcome from the event that
 *   placed it (`chain-events`, read as `core-tx-results` reads it: `outcomeOf`), in the block's order
 *   ({@link transcriptLogsFrom}):
 *   - a chain failure: nothing, since the ledger never ran it;
 *   - a full success: each site in emission order. A literal gives its log (from `decodeLogItem`); an oversized literal
 *     gives none; any other site is unresolved (`not-a-literal`, `conditional`);
 *   - a partial success: its guaranteed section ran, so its guaranteed sites are read as a full success's. Its fallible
 *     sites are taken as failed and give nothing: the chain's `TxPartialSuccess` does not say which fallible segments
 *     failed, so the module keeps only what it knows the ledger applied.
 *
 *   Logs and unresolved sites are numbered by one count in the block from 0, in emission order (`../contract-logs/`):
 *   every site that gives a log or is unresolved takes the next number. So a block without unresolved sites or
 *   partial successes has the ledger's numbers.
 *
 *   The logical segment of every contract log is 0 in the ledger ({@link LOGICAL_SEGMENT}).
 *
 * **At `on-db-write`** it writes the item's logs and its unresolved sites, one statement each (none for none).
 *
 * The declaration ({@link CORE_CONTRACT_LOGS_FULL}) is a constant over its readers and rule; a negative control's build
 * composes its own with {@link coreContractLogsFull}.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { ChainOutcome, VmLog } from "../../ledger/types.js";
import { type BlockContext, type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import {
  type ContractLog,
  contractLogsBlock,
  type ContractLogsBlock,
  contractLogsItem,
  contractLogsItemOf,
  contractLogsMigrations,
  CONTRACT_LOGS_ITEM,
  type UnresolvedLogSite,
  unresolvedLogSitesOf,
  writeLogRows,
  writeUnresolvedRows,
} from "../contract-logs/contract-logs.js";
import { type BlockTransaction, blockParsedItemOf } from "../core-block-parsed/core-block-parsed.js";
import { chainEventsItemOf } from "../core-chain-events/core-chain-events.js";
import { VM_LOGS_ITEM } from "../core-ledger-state/core-ledger-state.js";
import { outcomeOf } from "../core-tx-results/core-tx-results.js";
import { CONTRACT_LOG_SITES_ITEM, CONTRACT_LOG_SITES_TASK, CORE_CONTRACT_LOGS_FULL_ID } from "./task.js";
import type { LogSite } from "./transcripts.js";

export { CONTRACT_LOG_SITES_ITEM, CONTRACT_LOG_SITES_TASK, CORE_CONTRACT_LOGS_FULL_ID, LEDGERS_WITHOUT_LOGS } from "./task.js";

/** Block `b`'s `vm-logs` (from `core-ledger-state`), or undefined when `core-ledger-state` does not run at it. */
export function vmLogsOf(b: BlockContext): readonly VmLog[] | undefined {
  const logs = b.items.get(VM_LOGS_ITEM);
  if (logs === undefined) return undefined;
  if (!Array.isArray(logs)) throw new TypeError(`the block at height ${b.height} has a vm-logs item that is not an array`);
  return logs as readonly VmLog[];
}

/** `vm-logs`, each as a {@link ContractLog} (see the module comment). */
export function ledgerLogsOf(logs: readonly VmLog[]): readonly ContractLog[] {
  return logs.map((log) => ({
    transaction: log.transaction,
    index: log.index,
    address: log.address,
    entryPoint: log.entryPoint,
    logicalSegment: log.logicalSegment,
    version: log.version,
    eventType: log.eventType,
    data: log.data,
  }));
}

/**
 * Reads the `log` sites of a block's transactions somewhere else than the module's ledger task: a negative control's
 * seam (its main-thread reading, a second parse, `test/backbone/main-thread-log-reader.ts`).
 */
export interface TranscriptLogReader {
  /** Each of `transactions`' sites, in its order; none for a ledger without MIP-0002 logs. */
  read(ledger: string, transactions: readonly Uint8Array[]): Promise<readonly (readonly LogSite[])[]>;
}

/**
 * The logical segment of every contract log: the ledger's event source for a contract call's events is segment 0 in
 * the guaranteed section and `GUARANTEED_SEGMENT` (0) in a fallible one (`midnight-ledger` 9.1.0.0-rc.5
 * `ledger/src/semantics.rs` `apply_section`), as `vm-logs` carry it.
 */
export const LOGICAL_SEGMENT = 0;

/** The rule from a block's transactions, outcomes and sites to its item, as {@link transcriptLogsFrom} has it. */
export type TranscriptLogsRule = (
  height: bigint,
  transactions: readonly BlockTransaction[],
  outcomes: readonly ChainOutcome[],
  sites: readonly (readonly LogSite[])[],
) => ContractLogsBlock;

/**
 * Block `height`'s logs and unresolved log sites from its `transactions` (`block-parsed`'s), their chain `outcomes` and
 * each one's log `sites` (see the module comment). Throws when the three do not have one entry per transaction.
 */
export function transcriptLogsFrom(
  height: bigint,
  transactions: readonly BlockTransaction[],
  outcomes: readonly ChainOutcome[],
  sites: readonly (readonly LogSite[])[],
): ContractLogsBlock {
  if (outcomes.length !== transactions.length) throw new Error(`block ${height}: ${outcomes.length} outcomes for ${transactions.length} transactions`);
  if (sites.length !== transactions.length) throw new Error(`block ${height}: ${transactions.length} transactions and ${sites.length} readings`);
  const logs: ContractLog[] = [];
  const unresolved: UnresolvedLogSite[] = [];
  let index = 0;
  transactions.forEach((transaction, i) => {
    const outcome = outcomes[i];
    if (outcome === "failure") return;
    for (const site of sites[i] as readonly LogSite[]) {
      // A partial success's fallible sites are taken as failed.
      if (outcome === "partial" && site.fallible) continue;
      const literal = "literal" in site.read ? site.read.literal : undefined;
      // An oversized literal gives no log.
      if (literal === null) continue;
      const where = { transaction: transaction.index, index: index++, address: site.address, entryPoint: site.entryPoint };
      if ("unsure" in site.read) {
        unresolved.push({ ...where, reason: site.read.unsure, segment: site.segment, fallible: site.fallible, call: site.call, op: site.op });
      } else if (literal !== undefined) {
        logs.push({ ...where, logicalSegment: LOGICAL_SEGMENT, version: literal.version, eventType: literal.eventType, data: literal.data });
      }
    }
  });
  return { logs, unresolved };
}

/** What {@link coreContractLogsFull} reads with, and its rules a negative control may replace. */
export interface CoreContractLogsFullOptions {
  /** The block's logs from `vm-logs`: {@link ledgerLogsOf} unless given. */
  readonly ledgerLogs?: (logs: readonly VmLog[], b: BlockContext) => readonly ContractLog[] | Promise<readonly ContractLog[]>;
  /** Where the transcripts are read: the module's ledger task (its `contract-log-sites` item) unless given. */
  readonly reader?: TranscriptLogReader;
  /** The rule from the sites to the item: {@link transcriptLogsFrom} unless given. */
  readonly rule?: TranscriptLogsRule;
}

/** Block `b`'s `log` sites: its `contract-log-sites` item (the ledger task's), or `reader`'s; one list per transaction. */
async function sitesOf(b: BlockContext, transactions: readonly BlockTransaction[], ledger: string, reader?: TranscriptLogReader): Promise<readonly (readonly LogSite[])[]> {
  if (reader === undefined) {
    const sites = b.items.get(CONTRACT_LOG_SITES_ITEM) as readonly (readonly LogSite[])[] | undefined;
    if (sites === undefined) throw new Error(`block ${b.height}: ${CORE_CONTRACT_LOGS_FULL_ID} has no ${CONTRACT_LOG_SITES_ITEM} item, its ledger task's`);
    return sites;
  }
  const calling = transactions.filter((transaction) => transaction.segments.some((segment) => segment.calls.length > 0));
  const read = await reader.read(ledger, calling.map((transaction) => transaction.bytes));
  if (read.length !== calling.length) throw new Error(`block ${b.height}: the reader read ${read.length} of ${calling.length} transactions`);
  const byIndex = new Map(calling.map((transaction, k) => [transaction.index, read[k] as readonly LogSite[]]));
  return transactions.map((transaction) => byIndex.get(transaction.index) ?? []);
}

/** Block `b`'s logs and unresolved log sites from its transcripts (see the module comment). */
export async function transcriptLogsOf(b: BlockContext, options: CoreContractLogsFullOptions = {}): Promise<ContractLogsBlock> {
  const { ledger, transactions } = blockParsedItemOf(b, CORE_CONTRACT_LOGS_FULL_ID);
  const events = chainEventsItemOf(b, CORE_CONTRACT_LOGS_FULL_ID);
  const outcomes = transactions.map((transaction) => outcomeOf(b.height, transaction, events));
  const sites = await sitesOf(b, transactions, ledger, options.reader);
  return (options.rule ?? transcriptLogsFrom)(b.height, transactions, outcomes, sites);
}

/** Block `b`'s `contract-logs` item: from `vm-logs` when `core-ledger-state` runs at it, else from its transcripts. */
export async function contractLogsOf(b: BlockContext, options: CoreContractLogsFullOptions = {}): Promise<ContractLogsBlock> {
  const vmLogs = vmLogsOf(b);
  if (vmLogs === undefined) return transcriptLogsOf(b, options);
  return { logs: await (options.ledgerLogs ?? ledgerLogsOf)(vmLogs, b), unresolved: [] };
}

/**
 * `core-contract-logs-full` with `options` (see the module comment): a core module that requires `chain-events` and
 * `block-parsed`, may use `vm-logs` (`core-ledger-state`'s), provides the shared `contract-logs` and its ledger task's
 * `contract-log-sites`, and may start mid-chain.
 */
export function coreContractLogsFull(options: CoreContractLogsFullOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_CONTRACT_LOGS_FULL_ID,
    version: UMBRADB_VERSION,
    requires: ["chain-events", "block-parsed"],
    mayUse: [VM_LOGS_ITEM],
    provides: [contractLogsItem(), { name: CONTRACT_LOG_SITES_ITEM, lifetimes: ["block"] }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: contractLogsMigrations(),
    ledgerTasks: [CONTRACT_LOG_SITES_TASK],
    points: {
      async "on-compute"(_p, b, _read, out) {
        const { logs, unresolved } = await contractLogsOf(b, options);
        out.put(CONTRACT_LOGS_ITEM, contractLogsBlock(logs, unresolved));
      },
      async "on-db-write"(_p, b, w) {
        await writeLogRows(w, b.height, contractLogsItemOf(b, CORE_CONTRACT_LOGS_FULL_ID));
        await writeUnresolvedRows(w, b.height, unresolvedLogSitesOf(b, CORE_CONTRACT_LOGS_FULL_ID));
      },
    },
  });
}

/** `core-contract-logs-full` (see the module comment). */
export const CORE_CONTRACT_LOGS_FULL = coreContractLogsFull();
