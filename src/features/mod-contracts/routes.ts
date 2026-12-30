/**
 * The routes of `mod-contracts` (`../../modules/route.ts`): each an operation with a name, its input and output
 * schemas (`./schemas.ts`) and its handler (`./handlers.ts`), and no transport; `getStateFields` has both in
 * `./state-fields.ts`. The module registers them with the core from `on-start-api` (`api.route`); `http` only says where
 * HTTP serves each, under `/contracts`.
 *
 * {@link routesOf} takes where the state route reads a contract's state and the ledger parameters, which the module
 * builds from its process context and its settings.
 */

import { CONTRACTS_AREA } from "../../modules/areas.js";
import { defineBinaryRoute, defineRoute } from "../../modules/route.js";
import { type ParametersAt, selectDeploy, selectEvents, selectState, selectStates, STATE_CONTENT_TYPE, type StateSource } from "./handlers.js";
import { DeployRequest, DeployResponse, EventsRequest, EventsResponse, StateRequest, StateResponse, StatesRequest, StatesResponse } from "./schemas.js";
import { selectStateFields, StateFieldsRequest, StateFieldsResponse } from "./state-fields.js";

/** What the routes read beside their tables: a contract's state, and the ledger parameters at a height. */
export interface RouteSources {
  readonly states: StateSource;
  readonly parametersAt: ParametersAt;
}

/** The module's routes over `sources`. */
export function routesOf(sources: RouteSources) {
  /** `contracts.getState`, over HTTP `GET /contracts/state`, its input in the query: a state's bytes, or JSON. */
  const getState = defineBinaryRoute({
    area: CONTRACTS_AREA,
    name: "getState",
    description:
      "A contract's state at a height (the committed one by default): its bytes, for ContractState.deserialize. The X-Umbra-Block-… headers give the asked block's height, hash and protocol version, the X-Umbra-State-… headers those of the block the state was recorded at, and the ETag the state's key. format=json gives them as JSON, with the ledger parameters in force after the asked block.",
    input: StateRequest,
    contentType: STATE_CONTENT_TYPE,
    gzip: true,
    json: StateResponse,
    // The module's maxStateBytes bounds a state before it is an answer.
    maxAnswerBytes: Number.MAX_SAFE_INTEGER,
    http: { method: "GET", path: "/state" },
    handle: (input, context) => selectState(sources.states, sources.parametersAt, input, context),
  });

  /** `contracts.getStateFields`, over HTTP `POST /contracts/state`, its input in the body. */
  const getStateFields = defineRoute({
    area: CONTRACTS_AREA,
    name: "getStateFields",
    description:
      "Single values of a contract's state at a height (the committed one by default), each by its path of array indexes, map keys and Merkle tree positions, as the node's midnight_queryContractState takes and gives them. A path that leads to no value is an error of its own.",
    input: StateFieldsRequest,
    output: StateFieldsResponse,
    http: { method: "POST", path: "/state" },
    handle: (input, context) => selectStateFields(sources.states, input, context),
  });

  /** `contracts.getDeploy`, over HTTP `GET /contracts/deploy`, its input in the query. */
  const getDeploy = defineRoute({
    area: CONTRACTS_AREA,
    name: "getDeploy",
    description: "Where a contract was deployed: the block, its time, the transaction, its outcome and the deploy's segment.",
    input: DeployRequest,
    output: DeployResponse,
    http: { method: "GET", path: "/deploy" },
    handle: selectDeploy,
  });

  /** `contracts.getStates`, over HTTP `GET /contracts/states`, its input in the query. */
  const getStates = defineRoute({
    area: CONTRACTS_AREA,
    name: "getStates",
    description:
      "The heights above since at which a contract's state was recorded, in height order, a page at a time: each block's height and hash and the state's key, as the topic contracts.states gives it. A subscriber that reconnects reads it to catch up.",
    input: StatesRequest,
    output: StatesResponse,
    http: { method: "GET", path: "/states" },
    handle: selectStates,
  });

  /** `contracts.getEvents`, over HTTP `GET /contracts/events`, its input in the query. */
  const getEvents = defineRoute({
    area: CONTRACTS_AREA,
    name: "getEvents",
    description:
      "A contract's MIP-0002 events in (height, txIndex, logIndex) order, optionally of some types and within heights, a page at a time, each with its fields decoded. height × 2^21 + logIndex is one number that orders them.",
    input: EventsRequest,
    output: EventsResponse,
    http: { method: "GET", path: "/events" },
    handle: selectEvents,
  });

  return { getState, getStateFields, getDeploy, getStates, getEvents } as const;
}
