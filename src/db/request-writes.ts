/**
 * The writes of module API requests: what a handler queued (`RequestWrites`), run once its read ended, in one
 * transaction of the writer under the module's role. Only tables declared `deterministic: false` may change: a write
 * that changed any other is rolled back, as no block would digest it. The capture triggers tell (`./change-capture.ts`):
 * between blocks their shadow tables are empty.
 */

import type { Database, QueuedWrite } from "./api.js";
import { type CapturedTable, capturedTables, tablesWithChanges } from "./change-capture.js";
import { deterministicRequestWrite, writeTimeout } from "./errors.js";
import { type SchemaPlan, setModuleRole } from "./roles.js";

/** Runs `module`'s queued writes; resolves once they committed, and rejects when none of them is kept. */
export type RequestWriter = (module: string, writes: readonly QueuedWrite[]) => Promise<void>;

/**
 * A {@link RequestWriter} over a started database. `timeoutMs` bounds the wait for the writer, then (on PostgreSQL
 * only) each statement, so that a request cannot hold up the chain for longer.
 */
export function requestWriter(db: Pick<Database, "transaction">, plan: SchemaPlan, timeoutMs: number): RequestWriter {
  let captured: readonly CapturedTable[] | undefined;
  return async (module, writes) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const waited = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(writeTimeout(timeoutMs, "waiting"));
      }, timeoutMs);
    });
    const written = db.transaction(
      async (tx) => {
        clearTimeout(timer);
        // The client was told nothing is written.
        if (expired) throw writeTimeout(timeoutMs, "waiting");
        await setModuleRole(tx, plan, module);
        for (const { sql, params } of writes) await tx.execute(sql, [...params]);
        await tx.execute("RESET ROLE");
        captured ??= await capturedTables(tx);
        const changed = await tablesWithChanges(tx, captured);
        if (changed.length > 0) throw deterministicRequestWrite(module, changed.map(({ schema, name }) => `${schema}.${name}`));
      },
      { statementTimeoutMs: timeoutMs },
    );
    try {
      await Promise.race([written, waited]);
    } finally {
      clearTimeout(timer);
    }
  };
}
