/**
 * The SQL of `holdings-passport`: its read of the ledger event tables `core-ledger-state` stores.
 */

import { ZSWAP_INPUTS_TABLE, ZSWAP_OUTPUTS_TABLE } from "../../backbone/core-ledger-state/sql.js";
import type { ReadHandle } from "../../db/api.js";

/**
 * The account `$1`'s outputs among the commitments `$3` and its inputs among the nullifiers `$4`, up to height `$2`:
 * each branch is served by the module's partial index on its table.
 */
export const PASSPORT_EVENTS_SQL = `SELECT 'zswap-output' AS kind, commitment, NULL::bytea AS nullifier FROM ${ZSWAP_OUTPUTS_TABLE}
    WHERE contract_address = $1 AND height <= $2 AND commitment = ANY($3::bytea[])
  UNION ALL
  SELECT 'zswap-input' AS kind, NULL::bytea AS commitment, nullifier FROM ${ZSWAP_INPUTS_TABLE}
    WHERE contract_address = $1 AND height <= $2 AND nullifier = ANY($4::bytea[])`;

/**
 * The rows of {@link PASSPORT_EVENTS_SQL} for the account `contract` (its 32 bytes) up to `height`: `kind`
 * (`zswap-output` or `zswap-input`) with its `commitment` or `nullifier`.
 */
export function passportEventRows(
  read: Pick<ReadHandle, "query">,
  contract: Uint8Array,
  height: bigint,
  commitments: readonly Uint8Array[],
  nullifiers: readonly Uint8Array[],
): Promise<Record<string, unknown>[]> {
  return read.query(PASSPORT_EVENTS_SQL, [contract, height, commitments, nullifiers]);
}
