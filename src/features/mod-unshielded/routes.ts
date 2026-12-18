/**
 * The routes of `mod-unshielded` (`../../modules/route.ts`): each an operation with a name, its input and output
 * schemas (`./schemas.ts`) and its handler (`./handlers.ts`), and no transport. The module registers them with the
 * core from `on-start-api` (`api.route`); `http` only says where HTTP serves each, under `/unshielded`.
 *
 * They are made for one network: {@link routesOf} takes the prefix of its unshielded addresses (`mn_addr`,
 * `mn_addr_preprod`, …), which each route's input schema checks its `address` against, and whether
 * `core-dust-generations` runs, without which each row's `registeredForDustGeneration` is null.
 */

import { UNSHIELDED_AREA } from "../../modules/areas.js";
import { defineRoute } from "../../modules/route.js";
import { selectChanges, selectOutputs } from "./handlers.js";
import { changesRequest, OutputsResponse, outputsRequest } from "./schemas.js";

/** The module's routes on the network whose unshielded addresses have `prefix`. */
export function routesOf(prefix: string, dust = false) {
  /** `unshielded.getOutputs`, over HTTP `GET /unshielded/outputs`, its input in the query. */
  const getOutputs = defineRoute({
    area: UNSHIELDED_AREA,
    name: "getOutputs",
    description: "Every unshielded output of an address, spent or not, in creation order, a page at a time, with the committed height and block hash read.",
    input: outputsRequest(prefix),
    output: OutputsResponse,
    http: { method: "GET", path: "/outputs" },
    handle: (input, context) => selectOutputs(prefix, dust, input, context),
  });

  /** `unshielded.getChanges`, over HTTP `GET /unshielded/changes`, its input in the query. */
  const getChanges = defineRoute({
    area: UNSHIELDED_AREA,
    name: "getChanges",
    description:
      "The unshielded outputs of an address created above a height or spent above it, a page at a time, with the committed height and block hash read. An output created and spent above the height is given twice, the same row both times.",
    input: changesRequest(prefix),
    output: OutputsResponse,
    http: { method: "GET", path: "/changes" },
    handle: (input, context) => selectChanges(prefix, dust, input, context),
  });

  return { getOutputs, getChanges } as const;
}
