/**
 * The routes of `mod-contracts` (`../../modules/route.ts`): each an operation with a name, its input and output
 * schemas (`./schemas.ts`) and its handler (`./handlers.ts`), and no transport. The module registers them with the
 * core from `on-start-api` (`api.route`); `http` only says where HTTP serves each, under `/mod-contracts`.
 *
 * {@link routesOf} takes where the state route reads a contract's state and the ledger parameters, which the module
 * builds from its process context and its setting `maxStateBytes`.
 */

import { defineRoute } from "../../modules/route.js";
import { type ParametersAt, selectDeploy, selectEvents, selectState, selectStates, type StateSource } from "./handlers.js";
import { DeployRequest, DeployResponse, EventsRequest, EventsResponse, StateRequest, StateResponse, StatesRequest, StatesResponse } from "./schemas.js";

/** What the routes read beside their tables: a contract's state, and the ledger parameters at a height. */
export interface RouteSources {
  readonly states: StateSource;
  readonly parametersAt: ParametersAt;
}

/** The module's routes over `sources`. */
export function routesOf(sources: RouteSources) {
  /** `mod-contracts.getState`, over HTTP `GET /mod-contracts/v1/state`, its input in the query. */
  const getState = defineRoute({
    name: "getState",
    description:
      "A contract's state at a height (the committed one by default): the state's bytes and the block it was recorded at, the asked block's hash and protocol version, and the ledger parameters in force after it.",
    input: StateRequest,
    output: StateResponse,
    http: { method: "GET", path: "/v1/state" },
    handle: (input, context) => selectState(sources.states, sources.parametersAt, input, context),
  });

  /** `mod-contracts.getDeploy`, over HTTP `GET /mod-contracts/v1/deploy`, its input in the query. */
  const getDeploy = defineRoute({
    name: "getDeploy",
    description: "Where a contract was deployed: the block, its time, the transaction, its outcome and the deploy's segment.",
    input: DeployRequest,
    output: DeployResponse,
    http: { method: "GET", path: "/v1/deploy" },
    handle: selectDeploy,
  });

  /** `mod-contracts.getStates`, over HTTP `GET /mod-contracts/v1/states`, its input in the query. */
  const getStates = defineRoute({
    name: "getStates",
    description:
      "The heights above since at which a contract's state was recorded, in height order, a page at a time: each block's height and hash and the state's key, as the topic mod-contracts.states gives it. A subscriber that reconnects reads it to catch up.",
    input: StatesRequest,
    output: StatesResponse,
    http: { method: "GET", path: "/v1/states" },
    handle: selectStates,
  });

  /** `mod-contracts.getEvents`, over HTTP `GET /mod-contracts/v1/events`, its input in the query. */
  const getEvents = defineRoute({
    name: "getEvents",
    description:
      "A contract's MIP-0002 events in (height, txIndex, logIndex) order, optionally of some types and within heights, a page at a time, each with its fields decoded. height × 2^21 + logIndex is one number that orders them.",
    input: EventsRequest,
    output: EventsResponse,
    http: { method: "GET", path: "/v1/events" },
    handle: selectEvents,
  });

  return { getState, getDeploy, getStates, getEvents } as const;
}
