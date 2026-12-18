/**
 * Whether an unshielded output is registered for Dust generation: whether `core-dust-generations` stored a first coin
 * whose `initial_nonce` is the output's Dust initial nonce. The ledger inserts a nonce into its generation index only
 * together with that first coin's event, as midnight-indexer's flag reads it. Only ledger-9 records are stored, so an
 * output created under ledger 8 reads false, as on midnight-indexer.
 *
 * Only first coins of the current Dust era count: a fork that wipes the Dust state (`DUST_WIPING_FORKS`) stops every
 * earlier record generating. A first coin is stored at its output's height, so the bound is on the coin's height.
 */

import { createHash } from "node:crypto";
import { LedgerEras } from "../../backbone/core-block-commit/ledger-eras.js";
import type { ReadHandle } from "../../db/api.js";
import { firstCoinNonces } from "./sql.js";

/** The ledger's `dustInitialNonce(outputNo, intentHash)`: SHA-256 of the intent hash, then the output number as a little-endian u32. */
export function dustInitialNonce(intentHash: Uint8Array, outputNo: number): Uint8Array {
  const no = Buffer.allocUnsafe(4);
  no.writeUInt32LE(outputNo);
  return createHash("sha256").update(intentHash).update(no).digest();
}

/** The first height of the Dust era of committed height `at`, from the stored blocks. */
export async function dustEraStart(read: Pick<ReadHandle, "query">, at: bigint): Promise<bigint> {
  const start = (await LedgerEras.read(read, at)).eraStart(at);
  if (start === undefined) throw new Error(`mod-unshielded: no stored block holds height ${at}`);
  return start;
}

const keyOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * For each of `outputs`, whether it is registered for Dust generation in the era starting at `eraStart`, in one read.
 * `known` are nonces already known to have a first coin in that era (a block's own, before they are stored), which
 * are not read.
 */
export async function dustRegistrations(
  read: Pick<ReadHandle, "query">,
  outputs: readonly { readonly intentHash: Uint8Array; readonly outputNo: number }[],
  eraStart: bigint,
  known: readonly Uint8Array[] = [],
): Promise<boolean[]> {
  const nonces = outputs.map((output) => keyOf(dustInitialNonce(output.intentHash, output.outputNo)));
  const registered = new Set(known.map(keyOf));
  const unread = [...new Set(nonces.filter((nonce) => !registered.has(nonce)))];
  if (unread.length > 0) {
    for (const nonce of await firstCoinNonces(read, unread.map((key) => Buffer.from(key, "hex")), eraStart)) registered.add(keyOf(nonce));
  }
  return nonces.map((nonce) => registered.has(nonce));
}
