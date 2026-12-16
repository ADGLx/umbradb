/**
 * The `confidential-holdings` module: the hub between the sources of confidential holdings and the frontends that
 * serve them. It holds sessions: a client opens one with a credential for each source it holds with, and reads its
 * holdings through a frontend until the session is closed: sessions do not expire. What makes reads cheap is a cache
 * per account, which is dropped when unused for `cacheIdleSeconds` or past `maxCachedAccounts`, unseen by clients.
 *
 * - **Sources** (`holdings-oz-cft`) require its `process` item and register a {@link HoldingsSource} from their
 *   `on-start-api` ({@link holdingsHubOf}).
 * - **Frontends** (`holdings-rest-api`) require the same item and call the hub's sessions at request time.
 * - **Metadata**: where `token-metadata` runs (`mayUse`), a ledger token's name, symbol and decimals its source left
 *   null come from its MIP-0018 metadata.
 * - **Sessions** are served from memory (`./hub.ts`), so a restart closes them unless `persistSessions` is set. Then
 *   each change is also stored before its request is answered (`./sessions-table.ts`).
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import { defineModule, type ProcessContext } from "../../modules/declaration.js";
import { TOKEN_METADATA_LOOKUP_ITEM, type TokenMetadataLookup } from "../token-metadata-lookup/lookup.js";
import { HoldingsHub } from "./hub.js";
import { deleteSessions, loadSessions, SESSIONS_MIGRATIONS, SESSIONS_SCHEMA, SESSIONS_TABLE } from "./sessions-table.js";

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
  /**
   * Keep sessions over a restart, in a table holding their credentials in clear: only where the database's disk and
   * backups are private. A start without it deletes the stored sessions.
   */
  persistSessions: z.boolean().default(false).meta(OPERATIONAL),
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
  // Fills ledger tokens' metadata where token-metadata runs.
  mayUse: [TOKEN_METADATA_LOOKUP_ITEM],
  provides: [
    { name: CONFIDENTIAL_HOLDINGS_ITEM, lifetimes: ["process"] },
    {
      name: "holdings-sessions",
      lifetimes: ["table"],
      table: { schema: SESSIONS_SCHEMA, tables: [SESSIONS_TABLE], kind: "mutable", deterministic: false },
    },
  ],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: SESSIONS_MIGRATIONS,
  points: {
    async "on-start-db"(p, w) {
      const settings = settingsSchema.parse(p.revisions.at(-1)?.settings);
      const hub = new HoldingsHub(settings, Date.now, settings.persistSessions);
      if (hub.saves) hub.restore(await loadSessions(w));
      else await deleteSessions(w);
      p.publish(CONFIDENTIAL_HOLDINGS_ITEM, hub);
    },
    async "on-start-api"(p) {
      const lookup = p.items.get(TOKEN_METADATA_LOOKUP_ITEM) as TokenMetadataLookup | undefined;
      if (lookup !== undefined) holdingsHubOf(p).useMetadata(lookup);
    },
  },
});
