/**
 * The blocks since the last reset height, applied again in the ledger worker (`./core-ledger-state.ts`). Core.
 *
 * **Why.** At each reset height the worker starts again from its state's key and holds nothing else
 * (`../../ledger/worker/reset-heights.ts`). Between two of them it holds what the blocks since then loaded and made. A
 * worker that holds no state, in a restarted process or a new thread, is brought to the same point: it loads the state
 * after the last reset height at or below the block before the next one, and applies the blocks after it again. So the
 * worker holds the same ledger nodes at a height whether or not the process was restarted before it.
 *
 * **What it does.** {@link applyAgain} reads the stored states and blocks from the reset height to the block before the
 * next one. For each block after the reset height it takes the block's items again (`../../runner/blocks-again.ts`: at
 * most nine blocks, asked of the chain by their stored hashes, together), has the worker apply it, and requires the
 * state's key and root to be the stored ones: a difference fails the block being processed. It writes nothing, publishes
 * nothing and hands nothing to the reclamation: every node the worker flushes is stored, since reclamation keeps the
 * states since the last reset height whole (`./run-reclaim.ts`, **The states kept**). The input releases no state: the
 * releases were stored with the block, and they change no node the worker holds.
 *
 * **When it does not run.** The state is loaded by its key alone, as at a reset height, when one of those states is not
 * stored: the cursor is a reset height, or the database is of a build that kept fewer states, until its next reset
 * height.
 *
 * **What still differs after a restart,** with no effect on what is stored: the worker's node cache and the contracts'
 * zswap state keys it keeps start empty, and a node that only a module's ledger task had loaded is not loaded. The next
 * reads of those take a round trip to the database.
 *
 * A failure (a node that cannot be reached, a lost connection) fails the block being processed, and the next attempt
 * starts again from the reset height.
 */

import type { ReadHandle } from "../../db/api.js";
import type { ApplyBlock } from "../../ledger/worker/engine.js";
import type { LedgerHost } from "../../ledger/worker/host.js";
import type { BlockContext } from "../../modules/declaration.js";
import type { BlockRef } from "../../runner/block-source.js";
import { STATES_TABLE, type StoredBlockState, statesFrom } from "./sql.js";

/** What {@link applyAgain} works with. */
export interface AppliedAgain {
  readonly host: Pick<LedgerHost, "load" | "apply" | "commit" | "release">;
  readonly read: Pick<ReadHandle, "query">;
  /** The last reset height at or below `to`. */
  readonly from: bigint;
  /** The height whose state the worker is to hold: the block before the one being processed. */
  readonly to: bigint;
  /** The context of a committed block with its `on-fetch` and `on-parse` items (`../../runner/blocks-again.ts`). */
  blockAgain(block: BlockRef): Promise<BlockContext>;
  /** What the block of `b` is applied with on the state after `parent`, as when it was applied first. */
  inputOf(b: BlockContext, parent: StoredBlockState): Promise<ApplyBlock>;
}

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

/**
 * Has the worker load the state after block `from` and apply the blocks after it up to `to` again (see the module
 * comment). Resolves with how many it applied, or with null, the worker told nothing, when one of the states is not
 * stored.
 */
export async function applyAgain(again: AppliedAgain): Promise<number | null> {
  const { host, read, from, to } = again;
  const states = await statesFrom(read, from, to);
  if (states.length !== Number(to - from) + 1 || states.some((state) => !state.stored)) return null;
  const [first, ...rest] = states as [StoredBlockState, ...StoredBlockState[]];
  // The blocks are asked for together, and applied one after another; a failure of a later one is thrown at its turn.
  const blocks = rest.map((state, index) =>
    again.blockAgain({ height: state.height, hash: state.hash, parentHash: (states[index] as StoredBlockState).hash }),
  );
  for (const block of blocks) block.catch(() => undefined);

  const requireSame = (what: string, state: StoredBlockState, given: Uint8Array, stored: Uint8Array): void => {
    if (same(given, stored)) return;
    throw new Error(
      `the ledger state after block ${state.height}, made again from the state after block ${from}, has the ${what} ` +
        `${hex(given)}, and ${STATES_TABLE} stores ${hex(stored)} for it`,
    );
  };
  const loaded = await host.load({ ledger: first.ledger, height: first.height, hash: first.hash, stateKey: first.stateKey }, read);
  requireSame("root", first, loaded.stateRoot, first.stateRoot);
  let parent = first;
  for (const [index, state] of rest.entries()) {
    const block = { height: state.height, hash: state.hash };
    const applied = await host.apply(await again.inputOf(await (blocks[index] as Promise<BlockContext>), parent), read);
    requireSame("key", state, applied.stateKey, state.stateKey);
    requireSame("root", state, applied.stateRoot, state.stateRoot);
    await host.commit(block);
    await host.release({ upTo: state.height });
    parent = state;
  }
  return rest.length;
}
