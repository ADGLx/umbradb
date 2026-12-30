/**
 * The shapes of `mod-unshielded`'s two routes and of its topic's message, as zod schemas. The core checks every input
 * and writes every output and message with them, and the TypeScript types come from the same schemas.
 *
 * - **An address** is the unshielded address as Midnight writes it: Bech32m text, `mn_addr1…` on Mainnet and
 *   `mn_addr_<network>1…` elsewhere, lowercase ({@link addressOf}, {@link AddressText}). No route and no message
 *   takes or gives an address as hex.
 * - **Other bytes** are text on both sides, `0x` and lowercase hex: an intent hash and a token type are 32 bytes
 *   ({@link bytes32}).
 * - **Integers beyond 2^53** (a value, a height) are a `bigint` to the handler and digits in a string to a client
 *   (`uintText`). An output number and a transaction's index are JSON numbers.
 */

import { z } from "zod";
import { hashHex } from "../../config/core-settings.js";
import { decodeUnshieldedAddress } from "../../helpers/bech32m.js";
import { uintText } from "../../helpers/bigint-text.js";
import { DEFAULT_LIST_LIMIT } from "../../modules/route.js";

/** A page of outputs: `DEFAULT_LIMIT` unless the request's `limit` says, and never more than `MAX_LIMIT`. */
export const DEFAULT_LIMIT = DEFAULT_LIST_LIMIT;
export const MAX_LIMIT = 1_000;
/** The most changes one message of the topic carries; an address with more in a block gets a message without rows. */
export const MAX_MESSAGE_CHANGES = 256;
/** The most addresses one subscription's filter names, each as the message writes it (its Bech32m text). */
export const MAX_FILTER_ADDRESSES = 256;

/** 32 bytes: `0x` and 64 lowercase hex digits. */
export const bytes32 = () => hashHex().describe("32 bytes as 0x-prefixed lowercase hex");

/** The shape of an unshielded address of any network: the prefix, the separator, and Bech32m's alphabet. */
const ADDRESS_SHAPE = /^mn_addr(_[a-z0-9]+(-[a-z0-9]+)*)?1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{6,}$/;

/** An unshielded address of any network, by its shape: what a message's `address` is, and what a cursor holds. */
export const AddressText = () => z.string().regex(ADDRESS_SHAPE).describe("an unshielded address: Bech32m text, mn_addr1… on Mainnet and mn_addr_<network>1… elsewhere");

/**
 * An unshielded address of the network whose prefix is `prefix` (`mn_addr`, `mn_addr_preprod`, …), as a request
 * gives it: Bech32m text of that prefix over 32 bytes, checksum and all. Another network's address, another kind of
 * address, hex and an uppercase form are refused.
 */
export const addressOf = (prefix: string) =>
  z
    .string()
    .regex(ADDRESS_SHAPE, { error: `expected an unshielded address, ${prefix}1…` })
    .refine((text) => decodeUnshieldedAddress(prefix, text) !== undefined, { error: `expected an unshielded address of this network, ${prefix}1…` })
    .describe(`the owner's unshielded address: Bech32m text, ${prefix}1…`);
/** A block height. */
const height = () => uintText(64);
/** A value of an unshielded output: a `u128`. */
const value = () => uintText(128);
const count = () => z.int().min(0);
const cursor = () => z.string().regex(/^[A-Za-z0-9_-]{1,2048}$/, { error: "expected a cursor this route gave" });
const limit = () => z.int().min(1).max(MAX_LIMIT).describe(`rows a page, 1 to ${MAX_LIMIT}; ${DEFAULT_LIMIT} when absent`);

/** `getOutputs`' input on the network of `prefix`: the address, and a page's `limit` and `cursor`. */
export const outputsRequest = (prefix: string) =>
  z.strictObject({
    address: addressOf(prefix),
    limit: limit().optional(),
    cursor: cursor().optional(),
  });
export type OutputsRequest = z.output<ReturnType<typeof outputsRequest>>;

/** `getChanges`' input on the network of `prefix`: the address, the height the wallet is synced to, and a page's `limit` and `cursor`. */
export const changesRequest = (prefix: string) =>
  z.strictObject({
    address: addressOf(prefix),
    since: height().describe("the height the wallet holds the address's outputs at"),
    limit: limit().optional(),
    cursor: cursor().optional(),
  });
export type ChangesRequest = z.output<ReturnType<typeof changesRequest>>;

/**
 * One output, as both routes give it. A wallet keeps one copy per `intentHash` and `outputNo` and replaces it with the
 * row a later answer gives. `spentHeight` and `spentTxIndex` are null while the output is unspent at the answer's
 * height.
 */
export const Output = z.strictObject({
  intentHash: bytes32(),
  outputNo: count(),
  tokenType: bytes32(),
  value: value(),
  /** The block that created it, and the transaction's index in that block. */
  height: height(),
  txIndex: count(),
  /** That block's time, RFC 3339 in UTC, with milliseconds when it has any. */
  blockTime: z.string(),
  spentHeight: height().nullable(),
  spentTxIndex: count().nullable(),
  /** Whether it is registered for Dust generation; null where `core-dust-generations` does not run. */
  registeredForDustGeneration: z.boolean().nullable(),
});
export type Output = z.output<typeof Output>;

/**
 * Both routes' output: the committed height and block hash the rows were read at, the rows, and the cursor of the
 * next page (null on the last). Every page of one pass states the first page's height. A pass of `getChanges` gives
 * an output created and spent above `since` twice, the same row both times (`./handlers.ts`).
 */
export const OutputsResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  outputs: z.array(Output),
  nextCursor: z.string().nullable(),
});
export type OutputsResponse = z.output<typeof OutputsResponse>;

/** A place in creation order: the height, the transaction's index, the output's number among those it created. */
const CreatedKey = z.tuple([height(), count(), count()]);
/** A place among the spent outputs: where it was spent (height, transaction), then its place in creation order. */
const SpentKey = z.tuple([height(), count(), height(), count(), count()]);

/**
 * A `getOutputs` cursor, as JSON inside the opaque base64url text `nextCursor` gives: the address it pages (`a`), the
 * height the pass reads at (`h`) and the last place it gave (`k`).
 */
export const OutputsCursor = z.strictObject({ a: AddressText(), h: height(), k: CreatedKey });
export type OutputsCursor = z.output<typeof OutputsCursor>;

/**
 * A `getChanges` cursor: the address (`a`), the request's `since` (`s`), the height the pass reads at (`h`), and
 * where it is: after the place `k` among the outputs created after `since` (`p` `created`), or among those spent
 * after it (`p` `spent`; `k` null at their start). Neither route takes the other's cursor.
 */
export const ChangesCursor = z.union([
  z.strictObject({ a: AddressText(), s: height(), h: height(), p: z.literal("created"), k: CreatedKey }),
  z.strictObject({ a: AddressText(), s: height(), h: height(), p: z.literal("spent"), k: SpentKey.nullable() }),
]);
export type ChangesCursor = z.output<typeof ChangesCursor>;

/** An output a block created or spent, as the topic's message gives it, with the transaction that did. */
export const ChangeRow = z.strictObject({
  intentHash: bytes32(),
  outputNo: count(),
  tokenType: bytes32(),
  value: value(),
  txIndex: count(),
  /** Whether it is registered for Dust generation; null where `core-dust-generations` does not run. */
  registeredForDustGeneration: z.boolean().nullable(),
});
export type ChangeRow = z.output<typeof ChangeRow>;

/**
 * The topic's message: one address's changes of one block, in the ledger's order. `incompleteResponse` is in the
 * message, and `true`, only when the block has more than {@link MAX_MESSAGE_CHANGES} changes of the address: the
 * message then carries no row, and the
 * subscriber reads `getChanges` for the frame's height.
 */
export const ChangesMessage = z.strictObject({
  address: AddressText(),
  incompleteResponse: z.literal(true).optional(),
  spent: z.array(ChangeRow),
  created: z.array(ChangeRow),
});
export type ChangesMessage = z.output<typeof ChangesMessage>;
