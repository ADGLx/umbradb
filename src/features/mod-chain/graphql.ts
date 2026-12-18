/**
 * `mod-chain`'s GraphQL path: a client built for the official Midnight indexer's GraphQL API that is pointed at UmbraDB
 * gets one GraphQL error naming what to use instead, after one request.
 *
 * - **Where:** `POST` and `GET` at `/api/:version/graphql`, raw HTTP handlers (`api.http`), so `/api/v4/graphql`, the
 *   path a wallet reports as `indexerUri`, and its alias `/api/v3/graphql` are both answered. They are not under
 *   `/chain`, the area of `mod-chain`'s routes: the path is the official indexer's.
 * - **What:** status 200, JSON, `{ "errors": [ { "message": <the core's text>, "extensions": { "code":
 *   "UMBRADB_GRAPHQL_NOT_IMPLEMENTED" } } ] }` and no `data`, whatever the request's query, variables, operation name
 *   or headers. The handler reads nothing. The status is 200 because Apollo's `RetryLink` sends a request that got 300
 *   or more under `application/json` four more times, up to 10 s apart, before the dApp sees an error; the errors of a
 *   200 answer reach it at once.
 * - **Over WebSocket** the core closes a GraphQL client itself, with the same text (`../../runner/graphql-refusal.ts`).
 */

import type { ApiRegistry } from "../../modules/declaration.js";
import { GRAPHQL_REFUSAL_CODE, GRAPHQL_REFUSAL_TEXT } from "../../runner/graphql-refusal.js";

/** The path of the official indexer's GraphQL endpoint, any version. */
export const GRAPHQL_PATH = "/api/:version/graphql";

/** The answer's body: one GraphQL error with the core's text and code, and no `data`. */
export const GRAPHQL_REFUSAL_BODY = Object.freeze({
  errors: Object.freeze([Object.freeze({ message: GRAPHQL_REFUSAL_TEXT, extensions: Object.freeze({ code: GRAPHQL_REFUSAL_CODE }) })]),
});

/** The handler of both methods: the refusal, for every request that reaches it. */
export const answerGraphql: Parameters<ApiRegistry["http"]>[2] = async () => ({ status: 200, body: GRAPHQL_REFUSAL_BODY });

/** Registers the GraphQL path's two handlers with `api`. */
export function registerGraphqlRefusal(api: Pick<ApiRegistry, "http">): void {
  api.http("POST", GRAPHQL_PATH, answerGraphql);
  api.http("GET", GRAPHQL_PATH, answerGraphql);
}
