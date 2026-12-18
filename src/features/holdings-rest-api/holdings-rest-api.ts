/**
 * The `holdings-rest-api` module: `confidential-holdings`' sessions and holdings over plain JSON routes.
 *
 * - `GET /holdings/sources`: the sources a session may name.
 * - `POST /holdings/sessions/open`: opens a session with `{ credentials: [{ source, credential }] }` and
 *   answers its token, which stays valid until the session is closed. In a TEE, clients reach it only through the attested proxy, so credentials are readable only
 *   inside it.
 * - `POST /holdings/holdings`: the session's holdings at the committed height, of one source or all.
 * - `POST /holdings/sessions/close`: closes it.
 *
 * Tokens go in request bodies, never in a path, so no access log keeps them.
 */

import { HOLDINGS_AREA } from "../../modules/areas.js";
import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import { uintText } from "../../helpers/bigint-text.js";
import { defineModule } from "../../modules/declaration.js";
import { type AnyRoute, defineRoute, RouteError } from "../../modules/route.js";
import { CONFIDENTIAL_HOLDINGS_ITEM, holdingsHubOf } from "../confidential-holdings/confidential-holdings.js";
import type { HoldingsHub } from "../confidential-holdings/hub.js";
import { HoldingsRefusal } from "../confidential-holdings/source.js";

export const HOLDINGS_REST_API_ID = "holdings-rest-api";

const token = z.string().min(1).max(64);

/** A hub refusal as the route error it is; anything else is a bug and is thrown on. */
async function answering<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HoldingsRefusal) throw new RouteError(error.kind, error.code, error.message);
    throw error;
  }
}

const holdingOutput = z.strictObject({
  source: z.string(),
  asset: z.string(),
  contract: z.string(),
  kind: z.enum(["confidential", "shielded", "unshielded"]),
  amount: uintText(256),
  confidence: z.enum(["exact", "lower-bound"]),
  parts: z.record(z.string(), uintText(256)),
  metadata: z.strictObject({ name: z.string().nullable(), symbol: z.string().nullable(), decimals: z.int().nullable() }).nullable(),
});

function routes(hub: HoldingsHub): AnyRoute[] {
  return [
    defineRoute({
      area: HOLDINGS_AREA,
      name: "sources",
      description: "Lists the sources a session's credentials may name.",
      input: z.object({}),
      output: z.strictObject({ sources: z.array(z.string()) }),
      http: { method: "GET", path: "/sources" },
      handle: async () => ({ sources: hub.sources() }),
    }),
    defineRoute({
      area: HOLDINGS_AREA,
      name: "openSession",
      description: "Opens a session with a credential for each source the holder holds with, and answers its token.",
      input: z.object({ credentials: z.array(z.object({ source: z.string(), credential: z.unknown() })).min(1).max(256) }),
      output: z.strictObject({ token: z.string() }),
      http: { method: "POST", path: "/sessions/open" },
      handle: ({ credentials }, { read, height, queueWrite }) =>
        answering(async () => ({ token: (await hub.open(credentials, read, height, { queueWrite })).token })),
    }),
    defineRoute({
      area: HOLDINGS_AREA,
      name: "holdings",
      description: "Answers a session's holdings at the committed height, of one source or of all.",
      input: z.object({ token, source: z.string().optional() }),
      output: z.strictObject({ height: uintText(64), hash: z.string(), holdings: z.array(holdingOutput) }),
      http: { method: "POST", path: "/" },
      handle: ({ token, source }, { read, height, hash, queueWrite }) =>
        answering(async () => ({ height, hash, holdings: await hub.holdings(token, read, height, { queueWrite }, source) })),
    }),
    defineRoute({
      area: HOLDINGS_AREA,
      name: "closeSession",
      description: "Closes a session.",
      input: z.object({ token }),
      output: z.strictObject({ closed: z.boolean() }),
      http: { method: "POST", path: "/sessions/close" },
      handle: async ({ token }, { read, queueWrite }) => ({ closed: await hub.close(token, read, { queueWrite }) }),
    }),
  ];
}

export const HOLDINGS_REST_API = defineModule({
  id: HOLDINGS_REST_API_ID,
  version: UMBRADB_VERSION,
  requires: [CONFIDENTIAL_HOLDINGS_ITEM],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  points: {
    async "on-start-api"(p, api) {
      const hub = holdingsHubOf(p);
      for (const route of routes(hub)) api.route(route);
    },
  },
});
