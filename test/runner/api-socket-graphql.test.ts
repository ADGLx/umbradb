import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { ReadHandle } from "../../src/db/api.js";
import { listenModuleApi, type ModuleApiServer, moduleApiHandlers } from "../../src/runner/api-socket.js";
import {
  GRAPHQL_CLOSE_CODE,
  GRAPHQL_REFUSAL_CODE,
  GRAPHQL_REFUSAL_TEXT,
  graphqlSubprotocolOf,
} from "../../src/runner/graphql-refusal.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";

/**
 * The socket carrier's close of a GraphQL client (`src/runner/api-socket.ts`, `src/runner/graphql-refusal.ts`): an
 * upgrade offering `graphql-transport-ws` or `graphql-ws`, at any path, is completed with the first of those offered
 * and closed at once with code 4400 and the core's text, with no subscription session and no read; on UmbraDB's own
 * listener and in the handlers a host mounts. An upgrade offering no GraphQL subprotocol is served as before: with the
 * first subprotocol offered, and the subscription protocol.
 */

/** A database that counts its reads: a GraphQL client causes none. */
function countingDb() {
  const db = {
    reads: 0,
    read<T>(body: (read: ReadHandle) => Promise<T>): Promise<T> {
      db.reads++;
      return body({ height: 7n, query: async () => [] } as unknown as ReadHandle);
    },
  };
  return db;
}

/** A module API with no route. */
function emptyApi(db: ReturnType<typeof countingDb>): ModuleApi {
  const routes = new ApiRoutes();
  routes.open("m").close();
  routes.check();
  return new ModuleApi(routes, { db, timeoutMs: 1_000 });
}

/** What a WebSocket client to `url` offering `protocols` sees: the subprotocol answered, its messages and its close. */
async function connect(url: string, protocols: string[]) {
  const socket = new WebSocket(url, protocols);
  const messages: unknown[] = [];
  socket.on("message", (data) => messages.push(JSON.parse(String(data))));
  const closed = once(socket, "close").then(([code, reason]) => ({ code: code as number, reason: String(reason as Buffer) }));
  await once(socket, "open");
  return { socket, protocol: socket.protocol, messages, closed };
}

describe("the core's GraphQL refusal", () => {
  it("is one text of 102 bytes, under the 123 a WebSocket close reason holds, and a code 4400", () => {
    expect(GRAPHQL_REFUSAL_TEXT).toBe("UmbraDB does not serve the Midnight indexer GraphQL API. Use the UmbraDB public data provider instead.");
    expect(Buffer.byteLength(GRAPHQL_REFUSAL_TEXT)).toBe(102);
    expect(GRAPHQL_REFUSAL_CODE).toBe("UMBRADB_GRAPHQL_NOT_IMPLEMENTED");
    expect(GRAPHQL_CLOSE_CODE).toBe(4400);
  });

  it("tells a GraphQL subprotocol by the first of graphql-transport-ws and graphql-ws offered", () => {
    expect(graphqlSubprotocolOf(["graphql-transport-ws+deflate", "graphql-transport-ws"])).toBe("graphql-transport-ws");
    expect(graphqlSubprotocolOf(["graphql-ws"])).toBe("graphql-ws");
    expect(graphqlSubprotocolOf(["other", "graphql-ws", "graphql-transport-ws"])).toBe("graphql-ws");
    expect(graphqlSubprotocolOf(["graphql-transport-ws+deflate", "umbra"])).toBeUndefined();
    expect(graphqlSubprotocolOf([])).toBeUndefined();
  });
});

describe("the socket carrier and a GraphQL client", () => {
  const servers: ModuleApiServer[] = [];
  const hosts: Server[] = [];
  afterAll(async () => {
    for (const server of servers) await server.close();
    for (const host of hosts) {
      host.closeAllConnections();
      await new Promise((resolve) => host.close(resolve));
    }
  });

  async function listener() {
    const db = countingDb();
    const server = await listenModuleApi(emptyApi(db), "127.0.0.1:0");
    servers.push(server);
    return { db, ws: `ws://127.0.0.1:${server.port}` };
  }

  it("completes midnight-js's upgrade with graphql-transport-ws and closes it 4400 with the text, making no session and no read", async () => {
    const { db, ws } = await listener();
    const client = await connect(`${ws}/api/v4/graphql/ws`, ["graphql-transport-ws+deflate", "graphql-transport-ws"]);
    expect(client.protocol).toBe("graphql-transport-ws");
    // graphql-ws's first message gets no answer: the connection is closing.
    client.socket.send(JSON.stringify({ type: "connection_init" }));
    expect(await client.closed).toEqual({ code: 4400, reason: GRAPHQL_REFUSAL_TEXT });
    expect(client.messages).toEqual([]);
    expect(db.reads).toBe(0);
  });

  it("does so at any path and for graphql-ws, with the first GraphQL subprotocol offered", async () => {
    const { db, ws } = await listener();
    for (const [path, offer, answered] of [
      ["/", ["graphql-ws"], "graphql-ws"],
      ["/api/v3/graphql/ws", ["other", "graphql-ws", "graphql-transport-ws"], "graphql-ws"],
      ["/anything", ["graphql-transport-ws", "graphql-ws"], "graphql-transport-ws"],
    ] as const) {
      const client = await connect(`${ws}${path}`, [...offer]);
      expect([path, client.protocol]).toEqual([path, answered]);
      expect(await client.closed).toEqual({ code: 4400, reason: GRAPHQL_REFUSAL_TEXT });
    }
    expect(db.reads).toBe(0);
  });

  it("serves an upgrade with no GraphQL subprotocol as before: the first subprotocol offered, and the subscription protocol", async () => {
    const { ws } = await listener();
    for (const offer of [["umbra", "graphql-transport-ws+deflate"], []]) {
      const client = await connect(`${ws}/api/v4/graphql/ws`, offer);
      expect(client.protocol).toBe(offer[0] ?? "");
      client.socket.send(JSON.stringify({ type: "dance" }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(client.messages).toEqual([{ type: "error", error: { code: "invalid-request", message: "a message's type is subscribe or unsubscribe" } }]);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
      client.socket.close();
      expect((await client.closed).code).toBe(1005);
    }
  });

  it("closes a GraphQL client the same way in the handlers a host mounts in its own server", async () => {
    const db = countingDb();
    const handlers = moduleApiHandlers(emptyApi(db));
    const host = createServer(handlers.http);
    host.on("upgrade", handlers.upgrade);
    hosts.push(host);
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    const { port } = host.address() as AddressInfo;
    const client = await connect(`ws://127.0.0.1:${port}/api/v4/graphql/ws`, ["graphql-transport-ws+deflate", "graphql-transport-ws"]);
    expect(client.protocol).toBe("graphql-transport-ws");
    expect(await client.closed).toEqual({ code: 4400, reason: GRAPHQL_REFUSAL_TEXT });
    const plain = await connect(`ws://127.0.0.1:${port}/`, []);
    expect(plain.socket.readyState).toBe(WebSocket.OPEN);
    plain.socket.close();
    await plain.closed;
    await handlers.close();
    expect(db.reads).toBe(0);
  });
});
