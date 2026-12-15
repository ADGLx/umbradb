/**
 * The core module `core-unshielded`: every unshielded output the chain created, one row each in
 * `core_unshielded.outputs`, with where it was created and, once it is spent, where it was spent. A reader of the
 * table gets an address's outputs, and which of them are unspent, without a ledger package.
 *
 * **What a block changes.** The ledger adapter reads each transaction's unshielded changes with the block's own
 * package (`ParsedTransaction.unshielded`, `../../ledger/adapter.ts`): every spend and output of its unshielded
 * offers, and the output a claim creates. Which of them took effect is decided here ({@link unshieldedChangesOf}):
 * - an offer's change when the segment that decides it succeeded, by `core-ledger-state`'s `segment-results`: every
 *   guaranteed offer under segment 0, an intent's fallible offer under the intent's own segment;
 * - a claim's change when the transaction's outcome is `success`, by `core-tx-results`' `tx-results`.
 * They keep the ledger's order: transactions in block order, and within one the adapter's order, so an output created
 * and spent in one block is created first.
 *
 * **At `on-compute`** it puts the `block` item `unshielded-changes`: the block's applied changes in that order, each a
 * frozen {@link UnshieldedBlockChange}, read with {@link unshieldedChangesItemOf}.
 *
 * **At `on-db-write`** ({@link writeUnshieldedBlock}) it inserts the created outputs and marks the spent ones. A block
 * is refused, with nothing of it stored, when:
 * - a transaction's changes were not read (the adapter gives the reason);
 * - a created output's intent hash and output number are stored already, or two of the block's are the same;
 * - a spend does not match exactly one unspent row with its intent hash, output number, owner, token type and value.
 * A transaction index outside 0 to 2^31 − 1, which its `integer` column cannot hold, halts the block with
 * `position-out-of-range` instead, naming `tx_index` or `spent_tx_index` (`./sql.ts`).
 *
 * It requires `block-parsed`, `tx-results` and `segment-results`, so it is off by default and
 * cannot start mid-chain (`core-ledger-state` cannot): the table covers the chain from height 0. Its points run for
 * every block, whatever the sync mode. Its table item `unshielded-outputs` is `mutable`: a spend updates a row of any
 * earlier height, so the table is not partitioned by height.
 *
 * The declaration ({@link CORE_UNSHIELDED}) is a constant built over its rule. A negative control's build composes its
 * own with {@link coreUnshielded}.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { TransactionResult } from "../../ledger/types.js";
import { type BlockContext, type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { BLOCK_PARSED_ITEM, blockParsedItemOf } from "../core-block-parsed/core-block-parsed.js";
import { SEGMENT_RESULTS_ITEM } from "../core-ledger-state/core-ledger-state.js";
import { TX_RESULTS_ITEM, txResultsItemOf } from "../core-tx-results/core-tx-results.js";
import { type CreatedRow, insertOutputs, markSpent, type SpentRow, storedBefore, UNSHIELDED_MIGRATIONS, unmatchedSpend } from "./sql.js";

/** The module's id. */
export const CORE_UNSHIELDED_ID = "core-unshielded";

/** The `table` item it provides: `core_unshielded.outputs`. */
export const UNSHIELDED_OUTPUTS_ITEM = "unshielded-outputs";

/** The `block` item it provides: the block's applied changes. */
export const UNSHIELDED_CHANGES_ITEM = "unshielded-changes";

/** An output a block created or spent: one applied change of the `unshielded-changes` item. */
export interface UnshieldedBlockChange {
  readonly kind: "created" | "spent";
  /** The output's intent hash (32 bytes). */
  readonly intentHash: Uint8Array;
  /** The output's number among the outputs of its offer, from 0; a claim's is 0. */
  readonly outputNo: number;
  /** The owner's address (32 bytes). */
  readonly owner: Uint8Array;
  /** The token type (32 bytes); NIGHT is 32 zero bytes. */
  readonly tokenType: Uint8Array;
  /** The value, in the token's smallest unit (a `u128`). */
  readonly value: bigint;
  /** The transaction of the block that created or spent it. */
  readonly txIndex: number;
  /** A created output's number among the outputs its transaction created, from 0; null for a spend. */
  readonly seq: number | null;
}

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const keyOf = (change: { intentHash: Uint8Array; outputNo: number }): string => `${hex(change.intentHash)}:${change.outputNo}`;
/** The `segment-results` item of `b`; throws a `TypeError` when it has none. */
function segmentResultsOf(b: BlockContext): readonly TransactionResult[] {
  const results = b.items.get(SEGMENT_RESULTS_ITEM);
  if (!Array.isArray(results)) {
    throw new TypeError(`the block at height ${b.height} has no segment-results item ${CORE_UNSHIELDED_ID} can read: core-ledger-state puts it at on-compute`);
  }
  return results as readonly TransactionResult[];
}

/** Block `b`'s applied unshielded changes, in the ledger's order (see the module comment). */
export function unshieldedChangesOf(b: BlockContext): UnshieldedBlockChange[] {
  const { transactions } = blockParsedItemOf(b, CORE_UNSHIELDED_ID);
  const segments = segmentResultsOf(b);
  const outcomes = txResultsItemOf(b);
  if (segments.length !== transactions.length || outcomes.length !== transactions.length) {
    throw new Error(
      `${CORE_UNSHIELDED_ID}: block ${b.height} has ${transactions.length} transactions, ${segments.length} segment results and ${outcomes.length} outcomes`,
    );
  }
  const changes: UnshieldedBlockChange[] = [];
  transactions.forEach((transaction, at) => {
    const { unshielded } = transaction;
    if (!Array.isArray(unshielded)) {
      const reason = (unshielded as { unread?: unknown } | undefined)?.unread;
      throw new Error(
        `${CORE_UNSHIELDED_ID}: block ${b.height}, transaction ${transaction.index}: the ledger adapter did not read its unshielded changes: ` +
          (typeof reason === "string" ? reason : "the parsed transaction carries none"),
      );
    }
    const succeeded = new Set((segments[at] as TransactionResult).segments.filter((segment) => segment.success).map((segment) => segment.segment));
    let seq = 0;
    for (const change of unshielded) {
      const applies = change.source === "claim" ? outcomes[at] === "success" : succeeded.has(change.segment);
      if (!applies) continue;
      changes.push(
        Object.freeze({
          kind: change.kind,
          intentHash: change.intentHash,
          outputNo: change.outputNo,
          owner: change.owner,
          tokenType: change.tokenType,
          value: change.value,
          txIndex: transaction.index,
          seq: change.kind === "created" ? seq++ : null,
        }),
      );
    }
  });
  return changes;
}

/** The `unshielded-changes` item of `b`; throws a `TypeError` when it has none. */
export function unshieldedChangesItemOf(b: BlockContext): readonly UnshieldedBlockChange[] {
  const changes = b.items.get(UNSHIELDED_CHANGES_ITEM);
  if (!Array.isArray(changes)) {
    throw new TypeError(`the block at height ${b.height} has no unshielded-changes item: ${CORE_UNSHIELDED_ID} puts it at on-compute`);
  }
  return changes as readonly UnshieldedBlockChange[];
}

/**
 * Writes block `height`: `changes`' created outputs, then its spends. Throws, naming the block and what differs, for each refusal of the
 * module comment; the block's transaction then stores nothing.
 */
export async function writeUnshieldedBlock(
  w: Pick<BlockWriteHandle, "execute" | "query">,
  height: bigint,
  changes: readonly UnshieldedBlockChange[],
): Promise<void> {
  const refused = (what: string): Error => new Error(`${CORE_UNSHIELDED_ID}: block ${height} is refused: ${what}`);
  const created = changes.filter((change) => change.kind === "created") as (UnshieldedBlockChange & CreatedRow)[];
  const spent: SpentRow[] = changes.filter((change) => change.kind === "spent");

  if (created.length > 0) {
    const keys = new Set<string>();
    for (const output of created) {
      if (keys.has(keyOf(output))) {
        throw refused(`it creates the output ${keyOf(output)} twice (the second in transaction ${output.txIndex})`);
      }
      keys.add(keyOf(output));
    }
    const inserted = await insertOutputs(w, height, created);
    if (inserted !== created.length) {
      const before = await storedBefore(w, height, created);
      throw refused(
        `it creates ${created.length} outputs and ${inserted} were inserted: ` +
          (before === undefined ? "the others' keys are stored already" : `the output ${keyOf(before)} is stored already, created at block ${before.height}`),
      );
    }
  }

  if (spent.length > 0) {
    const keys = new Set<string>();
    for (const spend of spent) {
      if (keys.has(keyOf(spend))) throw refused(`it spends the output ${keyOf(spend)} twice (the second in transaction ${spend.txIndex})`);
      keys.add(keyOf(spend));
    }
    const marked = await markSpent(w, height, spent);
    if (marked !== spent.length) {
      const unmatched = await unmatchedSpend(w, height, spent);
      const spend = unmatched === undefined ? undefined : spent[unmatched.at];
      const why =
        unmatched === undefined || spend === undefined
          ? "no single spend is found unmatched"
          : `transaction ${spend.txIndex} spends the output ${keyOf(spend)} (owner ${hex(spend.owner)}, token type ${hex(spend.tokenType)}, value ${spend.value}), ` +
            (unmatched.stored === null
              ? "and the table has no row with that key"
              : !unmatched.stored.sameFields
                ? `and the row with that key, created at block ${unmatched.stored.height}, has another owner, token type or value`
                : `and the row with that key was spent at block ${unmatched.stored.spentHeight}`);
      throw refused(`it has ${spent.length} spends and ${marked} unspent rows matched: ${why}`);
    }
  }
}

/** The rule a negative control may replace (see the module comment). */
export interface CoreUnshieldedOptions {
  /** The block's applied changes: {@link unshieldedChangesOf}. */
  readonly changesOf?: (b: BlockContext) => readonly UnshieldedBlockChange[];
}

/**
 * `core-unshielded` with `options`' rule (see the module comment): a core module that requires `block-parsed`,
 * `tx-results` and `segment-results`, provides `unshielded-outputs` and `unshielded-changes`, and
 * cannot start mid-chain.
 */
export function coreUnshielded(options: CoreUnshieldedOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_UNSHIELDED_ID,
    version: UMBRADB_VERSION,
    requires: [BLOCK_PARSED_ITEM, TX_RESULTS_ITEM, SEGMENT_RESULTS_ITEM],
    provides: [
      {
        name: UNSHIELDED_OUTPUTS_ITEM,
        lifetimes: ["table"],
        table: { schema: "core_unshielded", tables: ["outputs"], kind: "mutable" },
      },
      { name: UNSHIELDED_CHANGES_ITEM, lifetimes: ["block"] },
    ],
    startsMidChain: false,
    configSchema: z.object({}),
    migrations: UNSHIELDED_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-compute"(_p, b, _read, out) {
        out.put(UNSHIELDED_CHANGES_ITEM, Object.freeze([...(options.changesOf ?? unshieldedChangesOf)(b)]));
      },
      async "on-db-write"(_p, b, w) {
        await writeUnshieldedBlock(w, b.height, unshieldedChangesItemOf(b));
      },
    },
  });
}

/** `core-unshielded` (see the module comment). */
export const CORE_UNSHIELDED = coreUnshielded();
