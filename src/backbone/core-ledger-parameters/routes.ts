/**
 * The route of `core-ledger-parameters` (`./core-ledger-parameters.ts`): `getParameters`, over HTTP
 * `GET /chain/parameters`, the parameters in force after the block at a height, the latest
 * committed one when the query names none. It is the route the core names for the fee prices a wallet prices a
 * transaction with (`docs/private-sync/common/parameters.md`).
 *
 * The answer: `height`; `globalTtl`, `shieldedRootTtl` and the Dust parameters, integers as digits in a string; the
 * fee prices as the ledger package gives them to JavaScript (numbers); and `parameters`, the whole parameters in the
 * ledger's tagged serialization as `0x` hexadecimal, which a wallet deserializes with its ledger package
 * (`LedgerParameters.deserialize`) to compute a fee (`Transaction.feesWithMargin`).
 *
 * A height above the committed one is refused `out-of-range` (`height-ahead`); one the module stores nothing for
 * (before its entry started, or after it stopped) `not-found` (`height-not-stored`); a malformed one is refused by the
 * input schema.
 */

import { CHAIN_AREA } from "../../modules/areas.js";
import { z } from "zod";
import { hexBytes } from "../../config/core-settings.js";
import type { ReadHandle } from "../../db/api.js";
import { uintText } from "../../helpers/bigint-text.js";
import { fixedPointNumber } from "../../ledger/types.js";
import { defineRoute, type Route, RouteError } from "../../modules/route.js";
import type { LedgerParametersAt } from "./history.js";

/** The route's input: an optional height. */
export const ParametersRequest = z.strictObject({
  height: uintText(63).optional().describe("the height; the latest committed one when absent"),
});

/** The route's answer (see the module comment). */
export const ParametersResponse = z.strictObject({
  height: uintText(63),
  globalTtl: uintText(63).describe(
    "the ledger parameter global_ttl, in seconds: how long a Dust path's root stays accepted, and the longest an intent may live; from ledger 9 on also shieldedRootTtl",
  ),
  shieldedRootTtl: uintText(63).describe(
    "how long a shielded path's root stays accepted after its block, in seconds: 3,600 under ledger 8, global_ttl from ledger 9 on",
  ),
  dust: z.strictObject({
    nightDustRatio: uintText(64).describe("a Night's Dust cap: the specks each of its stars generates at most"),
    generationDecayRate: uintText(32).describe("the specks each star generates, or loses once its Night is spent, a second"),
    dustGracePeriodSeconds: uintText(63).describe("how far before its block a Dust spend's declared time may be, in seconds"),
  }),
  feePrices: z
    .strictObject({
      overallPrice: z.number(),
      readFactor: z.number(),
      computeFactor: z.number(),
      blockUsageFactor: z.number(),
      writeFactor: z.number(),
    })
    .describe("the fee prices as the ledger package gives them: the overall price in DUST, the four dimensions' factors"),
  parameters: hexBytes().describe("the whole parameters, the ledger's tagged serialization, for LedgerParameters.deserialize"),
});

export type ParametersRequest = z.output<typeof ParametersRequest>;
export type ParametersResponse = z.output<typeof ParametersResponse>;

/** The answer of `answer` (see the module comment). */
export function parametersJson(answer: LedgerParametersAt): ParametersResponse {
  const { feePrices } = answer;
  return {
    height: answer.height,
    globalTtl: answer.globalTtl,
    shieldedRootTtl: answer.shieldedRootTtl,
    dust: { ...answer.dust },
    feePrices: {
      overallPrice: fixedPointNumber(feePrices.overallPrice),
      readFactor: fixedPointNumber(feePrices.readFactor),
      computeFactor: fixedPointNumber(feePrices.computeFactor),
      blockUsageFactor: fixedPointNumber(feePrices.blockUsageFactor),
      writeFactor: fixedPointNumber(feePrices.writeFactor),
    },
    parameters: `0x${Buffer.from(answer.parameters).toString("hex")}`,
  };
}

/** `height-ahead`: a height above the committed one. */
export const heightAhead = (): RouteError =>
  new RouteError("out-of-range", "height-ahead", "the height is above the committed height");

/** `height-not-stored`: a height the module stores no parameters for. */
export const heightNotStored = (): RouteError =>
  new RouteError("not-found", "height-not-stored", "core-ledger-parameters stores no parameters at this height");

/**
 * The route `getParameters`, answering from `answerAt`: the parameters at a height at or below the read's committed
 * height, read through `read`, or null when none are stored there.
 */
export function parametersRoute(
  answerAt: (height: bigint, read: ReadHandle) => Promise<LedgerParametersAt | null>,
): Route<typeof ParametersRequest, typeof ParametersResponse> {
  return defineRoute({
    area: CHAIN_AREA,
    name: "getParameters",
    description:
      "The ledger parameters in force after the block at a height (the latest committed one by default): global_ttl, how long a shielded path's root stays accepted, the Dust parameters, the fee prices, and the whole parameters a wallet prices a transaction with.",
    input: ParametersRequest,
    output: ParametersResponse,
    http: { method: "GET", path: "/parameters" },
    handle: async (input, { read, height: committed }) => {
      const height = input.height ?? committed;
      if (height > committed) throw heightAhead();
      const answer = await answerAt(height, read);
      if (answer === null) throw heightNotStored();
      return parametersJson(answer);
    },
  });
}
