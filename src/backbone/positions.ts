/**
 * A position stored in an `integer` column of a core table: a transaction's index in its block, an event's index in its
 * block or in its transaction, a log site's index, an extrinsic's index. The columns are `integer` with
 * `CHECK (… >= 0)`, so they hold 0 to 2^31 − 1, while the chain gives some of these as a `u32`. Every writer passes each
 * position through {@link checkedPosition} before it binds it, so a value outside that range stops the block with
 * `position-out-of-range` and a message naming the column, not with a database error that names neither.
 */

import { UmbraError } from "../db/errors.js";

/** The largest position an `integer` column holds: 2^31 − 1. */
export const MAX_POSITION = 2_147_483_647;

/**
 * `value` as a number, when it is an integer from 0 to {@link MAX_POSITION}; else throws `position-out-of-range`, whose
 * message and `details.column` name `column` (`schema.table.column`) and whose `details.value` is the value as text.
 */
export function checkedPosition(column: string, value: number | bigint): number {
  const inRange =
    typeof value === "bigint"
      ? value >= 0n && value <= BigInt(MAX_POSITION)
      : Number.isInteger(value) && value >= 0 && value <= MAX_POSITION;
  if (!inRange) {
    throw new UmbraError(
      "position-out-of-range",
      `${column} would be ${String(value)}, outside the 0 to ${MAX_POSITION} its integer column holds: the block cannot ` +
        "be stored, and processing halts at it",
      { column, value: String(value) },
    );
  }
  return Number(value);
}

/** Each of `values` through {@link checkedPosition} with `column`, in order. */
export function checkedPositions(column: string, values: Iterable<number | bigint>): number[] {
  return Array.from(values, (value) => checkedPosition(column, value));
}
