/**
 * The heights at which the ledger worker starts again from its state's key, the same in every process: block 0 and the
 * multiples of {@link RESET_INTERVAL}. After such a block the worker frees the state it holds and empties the ledger
 * packages' caches, so what it holds afterwards depends on the state alone (`./engine.ts`). A process that starts
 * between two of them loads the state after the last one and applies the blocks after it again
 * (`../../backbone/core-ledger-state/replay.ts`), and the states since then stay stored for that
 * (`../../backbone/core-ledger-state/run-reclaim.ts`).
 */

/** How many blocks apart the reset heights are. */
export const RESET_INTERVAL = 10n;

/** The last reset height at or below `height`. */
export function resetHeightOf(height: bigint, interval: bigint = RESET_INTERVAL): bigint {
  return height - (height % interval);
}
