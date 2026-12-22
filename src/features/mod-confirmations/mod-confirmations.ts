import { z } from "zod";
import { blockParsedItemOf, type BlockTransaction } from "../../backbone/core-block-parsed/core-block-parsed.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { hashHex, hexBytes } from "../../config/core-settings.js";
import { CHAIN_AREA } from "../../modules/areas.js";
import { defineModule } from "../../modules/declaration.js";
import { defineTopic } from "../../modules/topic.js";

const hex = (value: Uint8Array) => "0x" + Buffer.from(value).toString("hex");
const message = z.strictObject({
  identifier: hexBytes().min(4),
  hash: hashHex(),
  outcome: z.enum(["success", "partial", "failure"]),
  txIndex: z.int().nonnegative(),
});

/** Wake a wallet by its submitted identifier even when merging changed the hash.
 * Catch up via mod-chain after subscribing. Segment checks belong to the consumer. */
export const confirmations = defineTopic(CHAIN_AREA, "confirmations", message, {
  filter: { identifier: { max: 256 } },
  indexBy: "identifier",
});

export function* confirmationMessages(transactions: readonly Pick<BlockTransaction, "identifiers" | "hash" | "index" | "outcome">[]) {
  for (const tx of transactions) {
    if (!Array.isArray(tx.identifiers)) throw Error("Unread transaction identifiers");
    for (const identifier of new Set(tx.identifiers.map(hex))) {
      yield { identifier, hash: hex(tx.hash), txIndex: tx.index, outcome: tx.outcome };
    }
  }
}

export const MOD_CONFIRMATIONS = defineModule({
  id: "mod-confirmations",
  version: UMBRADB_VERSION,
  requires: ["block-parsed", "tx-identifiers"],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  topics: [confirmations],
  points: {
    async "on-db-write"(_p, block, _writer, topics) {
      const parsed = blockParsedItemOf(block, "mod-confirmations");
      for (const value of confirmationMessages(parsed.transactions)) topics.emit(confirmations, value);
    },
  },
});
