/**
 * What `mod-shielded` reads of the chain through the core: the genesis hash and the database's first height
 * (`core_chain.identity`), a block's hash and time (`core_block_commit.blocks`), and `global_ttl` in force at a height
 * (`core-ledger-parameters`' reader). The sync module's core (`src/private-sync/tables/module/`) takes them as
 * `ChainFacts`; it imports nothing of the core.
 */

import type { LedgerParameterReader } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import { blockHashAndSeconds } from "../../backbone/core-block-commit/sql.js";
import { readIdentity } from "../../backbone/core-chain/sql.js";
import type { ReadHandle } from "../../db/api.js";
import type { ChainFacts, RowRead } from "../../private-sync/tables/module/index.js";

const hex = (bytes: unknown): string => Buffer.from(bytes as Uint8Array).toString("hex");

/** The chain's identity, or null on a database whose identity is not recorded yet. */
export async function chainIdentity(read: Pick<ReadHandle, "query">): Promise<{ readonly genesis: string; readonly start: number } | null> {
  const identity = await readIdentity(read);
  if (identity === null) return null;
  return { genesis: hex(identity.genesisHash), start: Number(identity.start) };
}

/**
 * `mod-shielded`'s chain facts over the stored blocks and the parameters' reader, taken when first needed: a `process`
 * item is read from `on-start-api` on.
 */
export function shieldedChainFacts(parametersOf: () => LedgerParameterReader): ChainFacts {
  return {
    async block(height: number, read: RowRead) {
      // Whole seconds since 1970 rounded down, as `core-ledger-state` reads a block's time.
      const block = await blockHashAndSeconds(read, height);
      if (block === null) throw new Error(`mod-shielded: no block of height ${height} is stored`);
      return { hash: hex(block.hash), time: Number(block.seconds) };
    },
    async globalTtl(height: number, read: RowRead) {
      // From the maps in memory; read from the table when they do not cover the height.
      const parameters = parametersOf();
      const known = parameters.governanceAt(BigInt(height));
      const ttl = known?.globalTtl ?? (await parameters.at(BigInt(height), read as unknown as ReadHandle))?.globalTtl;
      if (ttl === undefined) throw new Error(`mod-shielded: no ledger parameters are stored for height ${height}`);
      return Number(ttl);
    },
  };
}
