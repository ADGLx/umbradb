/**
 * `getStateFields`: single values of a contract's state by their paths, for a client that needs a counter or one entry
 * of a map and not the whole state. Its schemas and its handler; `./routes.ts` has the route.
 *
 * It follows `midnight_queryContractState` of midnight-node pull request 2348 (commit 26d27861): a path's keys and the
 * values are `AlignedValue`s as `0x` hex of their tagged serialization (`../../ledger/aligned-value.ts`), a path that
 * leads to no value is an error of its own beside the other paths' answers, and the limits are the same: {@link
 * MAX_PATHS}, {@link MAX_PATH_KEYS} and {@link MAX_KEY_BYTES}. Every limit is the input check's, a `400` for the request.
 *
 * It reads, at the asked height (the committed one without it): the asked block and where the contract's state is, as
 * `getState` does; and the nodes on the paths, in the request's own read (`readStateFields`). It neither rebuilds the
 * state nor needs the ledger package, so it answers states of ledger 8 too. Nodes, or values, of more than the module's
 * `maxStateBytes` are `state-too-large`.
 */

import { z } from "zod";
import { hexBytes } from "../../config/core-settings.js";
import { type AlignedValue, readAlignedValue } from "../../ledger/aligned-value.js";
import { type RouteContext, RouteError } from "../../modules/route.js";
import { bytesOf, contractNotFound, heightAhead, heightNotStored, hex0x, type StateSource } from "./handlers.js";
import { StateRequest, StateResponse } from "./schemas.js";
import { blockAt } from "./sql.js";

/** The most paths a request has. */
export const MAX_PATHS = 100;
/** The most keys a path has; it has one at least. */
export const MAX_PATH_KEYS = 16;
/** The most bytes a key's serialization has, its tag included. */
export const MAX_KEY_BYTES = 512;

/** A path's key: an `AlignedValue` to the handler, `0x` hex of its tagged serialization on the wire, of either case. */
const key = () =>
  z
    .string()
    .regex(/^0x(?:[0-9a-fA-F]{2})+$/, { error: "expected bytes as 0x-prefixed hex, two digits a byte", abort: true })
    .max(2 + 2 * MAX_KEY_BYTES, { error: `expected a key of at most ${MAX_KEY_BYTES} bytes`, abort: true })
    .transform((hex, context): AlignedValue => {
      const value = readAlignedValue(bytesOf(hex));
      if (value !== undefined) return value;
      context.issues.push({ code: "custom", message: "expected the tagged serialization of an AlignedValue", input: hex });
      return z.NEVER;
    });

/** `getStateFields`' input: the contract's address, the height to read at, the committed height without it, and the paths. */
export const StateFieldsRequest = z.strictObject({
  address: StateRequest.shape.address,
  height: StateRequest.shape.height,
  paths: z
    .array(
      z
        .array(key().describe("an AlignedValue as 0x-prefixed hex of its tagged serialization: an array index, a map key or a Merkle tree position"))
        .min(1)
        .max(MAX_PATH_KEYS)
        .describe("the keys from the state's root to a value"),
    )
    .max(MAX_PATHS)
    .describe("the values to read, each by its path"),
});
export type StateFieldsRequest = z.output<typeof StateFieldsRequest>;

/** `getStateFields`' answer: the two blocks as `getState` gives them, and one result for each path, in the paths' order. */
export const StateFieldsResponse = z.strictObject({
  block: StateResponse.shape.block,
  state: StateResponse.shape.state.omit({ bytes: true }).describe("the block the contract's state was recorded at"),
  results: z
    .array(
      z.union([
        z.strictObject({ value: hexBytes().nullable().describe("the value as an AlignedValue's tagged serialization; null for an absent map key or an empty value") }),
        z.strictObject({ error: z.string().describe("why the path leads to no value") }),
      ]),
    )
    .describe("one for each path, in the same order"),
});
export type StateFieldsResponse = z.output<typeof StateFieldsResponse>;

/** The handler of `getStateFields` (see the module comment). */
export async function selectStateFields(states: StateSource, input: StateFieldsRequest, { read, height }: RouteContext): Promise<StateFieldsResponse> {
  const at = input.height ?? height;
  if (at > height) throw heightAhead();
  const asked = await blockAt(read, at);
  if (asked === undefined) throw heightNotStored("block");
  const ref = await states.locate(read, bytesOf(input.address), at);
  if (ref === null) throw contractNotFound("no block at or below the height touched the contract");
  const recorded = ref.height === at ? asked : await blockAt(read, ref.height);
  if (recorded === undefined) throw new Error(`the contract's state is recorded at height ${ref.height}, where no block is stored`);
  let results: StateFieldsResponse["results"];
  try {
    results = (await states.fields(read, ref, input.paths)).map((result) =>
      "error" in result ? { error: result.error } : { value: result.value === null ? null : hex0x(result.value) },
    );
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new RouteError("resource-exhausted", "state-too-large", "the paths take more bytes of the contract's state than this server's maxStateBytes");
  }
  return {
    block: { height: at, hash: hex0x(asked.hash), protocolVersion: asked.specVersion },
    state: { height: ref.height, hash: hex0x(recorded.hash), protocolVersion: recorded.specVersion },
    results,
  };
}
