import type { TranscriptLogReader } from "../../src/backbone/core-contract-logs-full/core-contract-logs-full.js";
import { LEDGERS_WITHOUT_LOGS } from "../../src/backbone/core-contract-logs-full/task.js";
import { logSitesOf } from "../../src/backbone/core-contract-logs-full/transcripts.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import type { LedgerName, LedgerPackage, LedgerPackageOptions } from "../../src/ledger/types.js";

/**
 * `core-contract-logs-full`'s reading in the calling thread, as the module did it before its reading moved into its
 * ledger task (`src/backbone/core-contract-logs-full/task.ts`):
 * - the adapter of the block's ledger is loaded here once (and again after a failed load);
 * - each calling transaction is deserialized here a second time, and its native objects are freed once read;
 * - a ledger without logs (v8) reads none.
 *
 * The tests use it to read a transaction's sites on this thread, and as the negative control of the ledger task's
 * parse count (a second parse on the main thread).
 */

/** What loads an adapter: `loadLedgerPackage`, or a test's. */
export type LoadAdapter = (ledger: LedgerName, options: LedgerPackageOptions) => Promise<LedgerPackage>;

/** A reader over adapters loaded in the calling thread, once per ledger version (see the module comment). */
export function mainThreadLogReader(load: LoadAdapter = loadLedgerPackage): TranscriptLogReader {
  const adapters = new Map<string, Promise<LedgerPackage>>();
  return Object.freeze({
    async read(ledger: string, transactions: readonly Uint8Array[]) {
      if (LEDGERS_WITHOUT_LOGS.includes(ledger)) return transactions.map(() => []);
      if (transactions.length === 0) return [];
      let adapter = adapters.get(ledger);
      if (adapter === undefined) {
        adapter = load(ledger as LedgerName, { networkId: "undeployed" });
        adapters.set(ledger, adapter);
        adapter.catch(() => adapters.delete(ledger));
      }
      const loaded = await adapter;
      const packages = loaded.rawPackages();
      return transactions.map((bytes) => {
        try {
          return logSitesOf(loaded.nativeTransaction(bytes), packages);
        } finally {
          loaded.forgetTransactions([bytes]);
        }
      });
    },
  });
}
