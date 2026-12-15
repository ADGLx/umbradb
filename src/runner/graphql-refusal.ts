/**
 * UmbraDB's refusal of a GraphQL client: a client built for the official Midnight indexer's GraphQL API that is pointed
 * at UmbraDB gets one plain text naming what to use instead, the same over HTTP and over WebSocket.
 *
 * - **Over WebSocket** it is the core's: every upgrade belongs to the socket carrier (`./api-socket.ts`), which tells a
 *   GraphQL client by the subprotocol it offers ({@link graphqlSubprotocolOf}), at any path, completes its upgrade with
 *   that subprotocol and closes the connection at once with {@link GRAPHQL_CLOSE_CODE} and {@link GRAPHQL_REFUSAL_TEXT}.
 *   `graphql-ws` does not retry after a close with code 4400. The upgrade is completed rather than refused: a page's
 *   `WebSocket` sees no HTTP answer of a refused upgrade, only a close 1006 without a reason.
 * - **Over HTTP** it is a module's (`mod-chain`'s GraphQL path), with the same text: a status 200 GraphQL error, so that
 *   Apollo's `RetryLink` does not send the request again.
 *
 * The text is 102 bytes: a WebSocket close reason holds 123 at most, and `graphql-ws` keeps one only below 124.
 */

/** What UmbraDB tells a GraphQL client, over HTTP and as a WebSocket close reason. */
export const GRAPHQL_REFUSAL_TEXT =
  "UmbraDB does not serve the Midnight indexer GraphQL API. Use the UmbraDB public data provider instead.";

/** The code of a GraphQL error UmbraDB answers over HTTP (its `extensions.code`). */
export const GRAPHQL_REFUSAL_CODE = "UMBRADB_GRAPHQL_NOT_IMPLEMENTED";

/** The close code of a GraphQL WebSocket connection: `graphql-ws`'s "bad request", after which it does not reconnect. */
export const GRAPHQL_CLOSE_CODE = 4400;

/** The subprotocols of GraphQL over WebSocket: `graphql-ws`'s, and the older `subscriptions-transport-ws`'s. */
export const GRAPHQL_SUBPROTOCOLS: ReadonlySet<string> = new Set(["graphql-transport-ws", "graphql-ws"]);

/** The first GraphQL subprotocol among `offered`, in the order offered; undefined when none is one. */
export function graphqlSubprotocolOf(offered: Iterable<string>): string | undefined {
  for (const protocol of offered) if (GRAPHQL_SUBPROTOCOLS.has(protocol)) return protocol;
  return undefined;
}
