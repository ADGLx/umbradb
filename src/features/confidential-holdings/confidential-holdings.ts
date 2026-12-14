/**
 * The `confidential-holdings` module: the hub between the sources of confidential holdings and the frontends that
 * serve them. It holds sessions: a client opens one with a credential for each source it holds with, and reads its
 * holdings through a frontend until the session is closed: sessions do not expire. What makes reads cheap is a cache
 * per account, which is dropped when unused for `cacheIdleSeconds` or past `maxCachedAccounts`, unseen by clients.
 *
 * - **Sources** (`holdings-oz-cft`) require its `process` item and register a {@link HoldingsSource} from their
 *   `on-start-api` ({@link holdingsHubOf}).
 * - **Frontends** (`holdings-rest-api`) require the same item and call the hub's sessions at request time.
 * - It has no table, route or setting a client sees: sessions live in memory for now (`./hub.ts`).
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import { defineModule, type ProcessContext } from "../../modules/declaration.js";
import { HoldingsHub } from "./hub.js";

export const CONFIDENTIAL_HOLDINGS_ID = "confidential-holdings";

/** The `process` item: the module's {@link HoldingsHub}. */
export const CONFIDENTIAL_HOLDINGS_ITEM = "holdings-hub";

const OPERATIONAL = { kind: "operational" } as const;

const settingsSchema = z.object({
  /** How many sessions are open at most. */
  maxSessions: z.number().int().min(1).max(1_000_000).default(10_000).meta(OPERATIONAL),
  /** How many credentials one session opens with at most. */
  maxCredentials: z.number().int().min(1).max(256).default(64).meta(OPERATIONAL),
  /** An account's cache unused this many seconds is dropped; the session stays open. */
  cacheIdleSeconds: z.number().int().min(60).max(30 * 86_400).default(3_600).meta(OPERATIONAL),
  /** How many accounts' caches are kept at most, across sessions. */
  maxCachedAccounts: z.number().int().min(1).max(1_000_000).default(10_000).meta(OPERATIONAL),
});

/** The hub, for a module that requires {@link CONFIDENTIAL_HOLDINGS_ITEM} (from its `on-start-api` on). */
export function holdingsHubOf(p: ProcessContext): HoldingsHub {
  const hub = p.items.get(CONFIDENTIAL_HOLDINGS_ITEM);
  if (!(hub instanceof HoldingsHub)) throw new Error(`holdingsHubOf: the module does not require ${CONFIDENTIAL_HOLDINGS_ITEM}`);
  return hub;
}

export const CONFIDENTIAL_HOLDINGS = defineModule({
  id: CONFIDENTIAL_HOLDINGS_ID,
  version: UMBRADB_VERSION,
  // Sessions are read at committed blocks; a module must require an item.
  requires: ["blocks"],
  provides: [{ name: CONFIDENTIAL_HOLDINGS_ITEM, lifetimes: ["process"] }],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  points: {
    async "on-start-db"(p) {
      const settings = settingsSchema.parse(p.revisions.at(-1)?.settings);
      p.publish(CONFIDENTIAL_HOLDINGS_ITEM, new HoldingsHub(settings));
    },
  },
});
