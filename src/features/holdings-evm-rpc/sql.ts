/** Every statement `holdings-evm-rpc` sends to the database; the functions below only bind and map. */

import type { ReadHandle } from "../../db/api.js";
import type { BlockSummary } from "./rpc.js";

const BLOCK_SQL = `SELECT height, hash, parent_hash, floor(extract(epoch FROM block_time))::bigint AS time
  FROM core_block_commit.blocks WHERE height = $1`;
const EARLIEST_SQL = "SELECT min(height) AS height FROM core_block_commit.blocks";

/** The committed block at `height`, or null when there is none. */
export async function blockAt(read: ReadHandle, height: bigint): Promise<BlockSummary | null> {
  const [row] = await read.query(BLOCK_SQL, [height]);
  if (row === undefined) return null;
  return { height: row.height as bigint, hash: row.hash as Uint8Array, parentHash: row.parent_hash as Uint8Array, time: row.time as bigint };
}

/** The lowest committed height, or null when no block is committed. */
export async function earliestHeight(read: ReadHandle): Promise<bigint | null> {
  return ((await read.query(EARLIEST_SQL))[0]?.height as bigint | null | undefined) ?? null;
}
