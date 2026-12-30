/**
 * The routes of `mod-chain` (`../../modules/route.ts`): each an operation with a name, its input and output schemas
 * (`./schemas.ts`) and its handler (`./handlers.ts`), and no transport. The module registers them with the core from
 * `on-start-api` (`api.route`); `http` only says where HTTP serves each, under `/chain`.
 *
 * They are made for one process ({@link routesOf}): whether a part provides `segment-results` and the other items
 * `getBlocks` reads, the first height of the module's own entry, and the prefix of unshielded addresses.
 */

import { CHAIN_AREA } from "../../modules/areas.js";
import { defineRoute } from "../../modules/route.js";
import { selectBlocks } from "./blocks.js";
import { type ChainRouteOptions, selectBlock, selectHead, selectTransaction } from "./handlers.js";
import {
  BlockRequest,
  BlockResponse,
  BlocksRequest,
  BlocksResponse,
  HeadRequest,
  HeadResponse,
  TransactionRequest,
  TransactionResponse,
} from "./schemas.js";

/** The module's routes for `options`. */
export function routesOf(options: ChainRouteOptions) {
  /** `chain.getTransaction`, over HTTP `GET /chain/transaction?hash=` or `?identifier=`. */
  const getTransaction = defineRoute({
    area: CHAIN_AREA,
    name: "getTransaction",
    description:
      "Every stored transaction with a hash or an identifier (exactly one), by height then index, each with its hash, block, protocol version, kind, size, outcome, segment results and identifiers; an empty list when none is stored. A lookup by identifier needs core-tx-identifiers.",
    input: TransactionRequest,
    output: TransactionResponse,
    http: { method: "GET", path: "/transaction" },
    handle: (input, context) => selectTransaction(options, input, context),
  });

  /** `chain.getBlock`, over HTTP `GET /chain/block?height=` or `?hash=`. */
  const getBlock = defineRoute({
    area: CHAIN_AREA,
    name: "getBlock",
    description:
      "A block by its height or by its hash (exactly one): its hash, parent hash, time, protocol version and transactions by index.",
    input: BlockRequest,
    output: BlockResponse,
    http: { method: "GET", path: "/block" },
    handle: (input, context) => selectBlock(options, input, context),
  });

  /** `chain.getHead`, over HTTP `GET /chain/head`. */
  const getHead = defineRoute({
    area: CHAIN_AREA,
    name: "getHead",
    description: "The committed height a read sees, with its block hash, time and protocol version.",
    input: HeadRequest,
    output: HeadResponse,
    http: { method: "GET", path: "/head" },
    handle: (_input, context) => selectHead(context),
  });

  /** `chain.getBlocks`, over HTTP `GET /chain/blocks?from=&to=&include=&contract=&skip=`. */
  const getBlocks = defineRoute({
    area: CHAIN_AREA,
    name: "getBlocks",
    description:
      "A range of blocks in height order, each with its header and transactions and the parts include names, read at one committed height; it covers 10 heights at most without to, and the core's apiRangeHeights with it, stops after the block with which it reaches apiRangeBytes, and gives the height to ask from next. A contract state given without its bytes (refused) is read, when it is the state after the block, through mod-contracts' getState at the block's height; a refused state after an earlier transaction of the block has no other route yet.",
    input: BlocksRequest,
    output: BlocksResponse,
    http: { method: "GET", path: "/blocks" },
    handle: (input, context) => selectBlocks(options, input, context),
  });

  return { getTransaction, getBlock, getHead, getBlocks } as const;
}
