/**
 * The shapes of `mod-contracts`' routes, as zod schemas. The core checks every input and writes every output with
 * them, and the TypeScript types come from the same schemas.
 *
 * - **Bytes** are text on both sides, `0x` and lowercase hex: a contract address, a block hash and a transaction hash
 *   are 32 bytes ({@link bytes32}); a state and the parameters are of any length (`hexBytes()`). Midnight writes these
 *   values as hex and has no Bech32m form for them, so none is taken or given.
 * - **Heights** are a `bigint` to the handler and digits in a string to a client (`uintText`); a transaction's index,
 *   a segment and a protocol version are JSON integers.
 */

import { z } from "zod";
import { hashHex, hexBytes } from "../../config/core-settings.js";
import { uintText } from "../../helpers/bigint-text.js";

/** 32 bytes: `0x` and 64 lowercase hex digits. */
export const bytes32 = () => hashHex().describe("32 bytes as 0x-prefixed lowercase hex");
/** A contract address: 32 bytes as hex. */
const address = () => bytes32().describe("the contract's address: 32 bytes as 0x-prefixed lowercase hex");
/** A block height; 63 bits, as the database stores it. */
export const height = () => uintText(63);
/** A protocol version: the spec version of the runtime in force at a height. */
export const protocolVersion = () => z.int().min(0).describe("the spec version of the runtime in force at the height");
const index = () => z.int().min(0);

/** `getState`'s input: the contract's address and the height to read at, the committed height without it. */
export const StateRequest = z.strictObject({
  address: address(),
  height: height().optional().describe("the height to read the state at; the committed height when absent"),
});
export type StateRequest = z.output<typeof StateRequest>;

/** A block: its height, its hash and its protocol version. */
const Block = z.strictObject({ height: height(), hash: bytes32(), protocolVersion: protocolVersion() });

/**
 * `getState`'s answer: the committed height and block hash read at; the asked block; the contract's state after the
 * last block at or below it that touched the contract, with that block's height, hash and protocol version; and the ledger
 * parameters in force after the asked block.
 */
export const StateResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  block: Block.describe("the asked block: the request's height, or the committed one"),
  state: z
    .strictObject({
      height: height().describe("the last block at or below the asked one that touched the contract"),
      hash: bytes32().describe("that block's hash"),
      protocolVersion: protocolVersion(),
      bytes: hexBytes().describe("the contract's state as ContractState.serialize gives it, for ContractState.deserialize"),
    })
    .describe("the contract's state after the block it was recorded at"),
  parameters: hexBytes().describe("the ledger parameters in force after the asked block, the ledger's tagged serialization, for LedgerParameters.deserialize"),
});
export type StateResponse = z.output<typeof StateResponse>;

/** `getDeploy`'s input: the contract's address. */
export const DeployRequest = z.strictObject({ address: address() });
export type DeployRequest = z.output<typeof DeployRequest>;

/** A transaction's outcome, as `core-block-parsed` stores it: every segment applied, some of them, or none. */
export const Outcome = z.enum(["success", "partial", "failure"]);

/** `getDeploy`'s answer: the committed height and block hash read at, and where the contract was deployed. */
export const DeployResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  deploy: z.strictObject({
    height: height(),
    blockHash: bytes32(),
    blockTime: z.string().describe("the block's time, RFC 3339 in UTC, with milliseconds when it has any"),
    txIndex: index().describe("the deploying transaction's index in its block"),
    txHash: bytes32(),
    outcome: Outcome.describe("the deploying transaction's outcome"),
    segment: index().describe("the deploy's logical segment in its transaction"),
  }),
});
export type DeployResponse = z.output<typeof DeployResponse>;
