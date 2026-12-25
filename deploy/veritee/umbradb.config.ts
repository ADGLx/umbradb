// The container image's configuration (deploy/veritee/Dockerfile bakes it in as /app/umbradb.config.ts). The modules
// are fixed here, so what the process stores is fixed by the image; where it runs is read from the environment:
//
//   UMBRADB_NETWORK        required: mainnet, preprod, preview, stagenet or undeployed
//   UMBRADB_NODE_URL       required: the node's WebSocket URL (a secret setting: never shown or logged)
//   UMBRADB_DB_HOST        PostgreSQL's host or socket directory (default /var/run/postgresql)
//   UMBRADB_DB_PORT        its port (default 5432)
//   UMBRADB_DB_USER        its login (default umbradb)
//   UMBRADB_DB_PASSWORD    its password (default none: peer or trust authentication)
//   UMBRADB_DB_NAME        the database (default umbradb_<network>)
//   UMBRADB_DB_SSL         disable, require or verify-full (default: disable for a socket or loopback host, else require)
//   UMBRADB_LISTEN_API     the module API's address (default 0.0.0.0:8091)
//   UMBRADB_LISTEN_ADMIN   the admin endpoints' address (default 0.0.0.0:8081)
//   UMBRADB_API_DOCS       off, spec or ui (default off)
//   UMBRADB_HOLDINGS_CONTRACTS  the oz-cft contracts the holdings modules serve, comma-separated 0x… (default: the
//                          test token on preview and preprod, else none, which leaves the holdings modules out)
//   UMBRADB_PUBLIC_URL     the module API's public base URL (https://host), which holdings-evm-rpc puts in the MetaMask
//                          RPC URLs it hands out (default none: it answers the path alone)
//   UMBRADB_PERSIST_SESSIONS  true or false (default false): keep holdings sessions, with their secret keys, in the
//                          database over a restart. Only once the database's disk is confidential
//   UMBRADB_HISTORY_FILE   where start.sh exports the database's history before each run (default
//                          /tmp/umbradb.history.json)
//
// An empty variable counts as unset. In a TEE, set these where they are measured (for Veritee, the compose file's
// `environment`), never from a file on an unmeasured disk.
//
// A new database may start from the umbradb host's snapshot (restore-snapshot.mjs). So this build loads every module
// the host's history names, and runs the host's modules (deploy/umbradb.config.ts); what it runs above the snapshot's
// height is this file's (the history file's rule: a recorded module this file does not run stops at the snapshot's
// height, and an entry whose recorded settings differ starts a new revision at the next height).
import {
  CONFIDENTIAL_HOLDINGS,
  CORE_BLOCK_PARSED,
  CORE_CHAIN_EVENTS,
  CORE_CONTRACT_LOGS,
  CORE_CONTRACT_STATES,
  CORE_CONTRACT_TX_STATES,
  CORE_DUST_GENERATIONS,
  CORE_DUST_SPENDS,
  CORE_LEDGER_PARAMETERS,
  CORE_LEDGER_STATE,
  CORE_TX_IDENTIFIERS,
  CORE_TX_RESULTS,
  CORE_UNSHIELDED,
  coreEntry,
  defineConfig,
  defineModule,
  HOLDINGS_EVM_RPC,
  HOLDINGS_OZ_CFT,
  HOLDINGS_PASSPORT,
  HOLDINGS_REST_API,
  MOD_CHAIN,
  MOD_CONTRACTS,
  MOD_UNSHIELDED,
  TOKEN_METADATA,
  TOKEN_METADATA_API,
} from "umbradb";

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function required(name: string): string {
  const value = optional(name);
  if (value === undefined) throw new Error(`${name} is not set`);
  return value;
}

/** The value when it is one of `choices`, undefined when unset; anything else is an error. */
function oneOf<const T extends string>(name: string, choices: readonly T[]): T | undefined {
  const value = optional(name);
  if (value === undefined) return undefined;
  if (!(choices as readonly string[]).includes(value)) throw new Error(`${name} is "${value}", not one of ${choices}`);
  return value as T;
}

function port(name: string): number | undefined {
  const value = optional(name);
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} is "${value}", not a port`);
  return n;
}

/** `{ [key]: value }`, or nothing when the value is undefined, so that an unset variable leaves UmbraDB's default. */
function given<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

const network = oneOf("UMBRADB_NETWORK", ["mainnet", "preprod", "preview", "stagenet", "undeployed"]);
if (network === undefined) throw new Error("UMBRADB_NETWORK is not set");

const core = {
  network,
  node: required("UMBRADB_NODE_URL"),
  database: {
    kind: "postgres" as const,
    host: optional("UMBRADB_DB_HOST") ?? "/var/run/postgresql",
    user: optional("UMBRADB_DB_USER") ?? "umbradb",
    name: optional("UMBRADB_DB_NAME") ?? `umbradb_${network}`,
    ...given("port", port("UMBRADB_DB_PORT")),
    ...given("password", optional("UMBRADB_DB_PASSWORD")),
    ...given("ssl", oneOf("UMBRADB_DB_SSL", ["disable", "require", "verify-full"])),
  },
  listen: {
    api: optional("UMBRADB_LISTEN_API") ?? "0.0.0.0:8091",
    admin: optional("UMBRADB_LISTEN_ADMIN") ?? "0.0.0.0:8081",
  },
  ...given("apiDocs", oneOf("UMBRADB_API_DOCS", ["off", "spec", "ui"])),
};

// The cft-client test token on each network.
const TEST_HOLDINGS_CONTRACTS: Partial<Record<string, string>> = {
  preview: "0x3f476e8df0d4b89e9b62704e0a124e9d98b993f212fbcbd432f1aadd51c659c1",
  preprod: "0xd1456661ce2d9c8dacc8b9e37cad92118b8083e8ef2a7340cdc8ef50f5378c96",
};
const holdingsContracts = (optional("UMBRADB_HOLDINGS_CONTRACTS") ?? TEST_HOLDINGS_CONTRACTS[network] ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter((item) => item !== "");
// holdings-evm-rpc's MetaMask network for each Midnight network, as the umbradb host has them (deploy/umbradb.config.ts);
// another network takes the module's defaults. Its settings are all operational: the history does not record them.
const EVM_NETWORKS: Partial<Record<string, { chainId: number; chainName: string }>> = {
  preview: { chainId: 0x5EA1ED02, chainName: "Midnight Preview" },
  preprod: { chainId: 0x5EA1ED01, chainName: "Midnight Preprod" },
  mainnet: { chainId: 0x5EA1ED, chainName: "Midnight" },
};
const EVM_NATIVE_CURRENCY = { name: "Dust", symbol: "DUST", decimals: 18 } as const;

// start 0 resolves to the height after the history file's, so the modules join an existing database at its cursor and
// continue a snapshot's revisions of them.
const holdingsEntries =
  holdingsContracts.length === 0
    ? []
    : [
        CONFIDENTIAL_HOLDINGS.entry({
          start: 0,
          config: { persistSessions: oneOf("UMBRADB_PERSIST_SESSIONS", ["true", "false"]) === "true" },
        }),
        HOLDINGS_OZ_CFT.entry({
          start: 0,
          config: { contracts: holdingsContracts.map((contract) => ({ contract, fieldOffset: null })) },
        }),
        HOLDINGS_REST_API.entry({ start: 0, config: {} }),
        HOLDINGS_PASSPORT.entry({ start: 0, config: {} }),
        HOLDINGS_EVM_RPC.entry({
          start: 0,
          config: {
            ...EVM_NETWORKS[network],
            nativeCurrency: EVM_NATIVE_CURRENCY,
            publicUrl: optional("UMBRADB_PUBLIC_URL") ?? null,
          },
        }),
      ];

// Private shielded and Dust sync (PIR), as deploy/umbradb.config.ts has it: Preprod's snapshot names these ten
// modules, stopped at 3762639. The build loads every module a history names, and the real mod-shielded and mod-dust
// need the native IPIR+SP add-on, which this image does not build: these stand-ins have the same ids and the version
// the snapshot recorded, and no settings, tables or callbacks (the real ones have no tables or migrations either).
const PIR_IDS = [
  "mod-shielded",
  "mod-shielded-commitments",
  "mod-shielded-outputs",
  "mod-shielded-nullifiers",
  "mod-shielded-paths",
  "mod-dust",
  "mod-dust-spends",
  "mod-dust-first-coins",
  "mod-dust-paths",
  "mod-dust-generation-paths",
];
const pirStandIns = PIR_IDS.map((id) =>
  defineModule({
    id,
    version: "0.10.0", // as the snapshot recorded it
    requires: ["blocks"],
    provides: [],
    startsMidChain: true,
    configSchema: CORE_DUST_SPENDS.configSchema, // an empty settings object
    migrations: [],
    points: {},
  }),
);

// Every module the umbradb host's snapshots name, whether this file runs it or not.
export const modules = [
  MOD_CHAIN,
  MOD_CONTRACTS,
  MOD_UNSHIELDED,
  TOKEN_METADATA,
  TOKEN_METADATA_API,
  CONFIDENTIAL_HOLDINGS,
  HOLDINGS_OZ_CFT,
  HOLDINGS_REST_API,
  HOLDINGS_PASSPORT,
  HOLDINGS_EVM_RPC,
  ...pirStandIns,
];

export default defineConfig({
  // The database's own history, which start.sh exports before each run, so a new build continues it.
  history: optional("UMBRADB_HISTORY_FILE") ?? "/tmp/umbradb.history.json",
  entries: [
    coreEntry({ start: 0, config: core }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    CORE_TX_IDENTIFIERS.entry({ start: 0, config: {} }),
    CORE_TX_RESULTS.entry({ start: 0, config: {} }),
    CORE_LEDGER_STATE.entry({ start: 0, config: {} }),
    CORE_CONTRACT_STATES.entry({ start: 0, config: {} }),
    // As deploy/umbradb.config.ts: the host's Preview and Preprod databases record core-contract-tx-states from genesis.
    ...(network === "preview" || network === "preprod" ? [CORE_CONTRACT_TX_STATES.entry({ start: 0, config: {} })] : []),
    CORE_CONTRACT_LOGS.entry({ start: 0, config: {} }),
    CORE_DUST_SPENDS.entry({ start: 0, config: {} }),
    CORE_DUST_GENERATIONS.entry({ start: 0, config: {} }),
    CORE_LEDGER_PARAMETERS.entry({ start: 0, config: {} }),
    CORE_UNSHIELDED.entry({ start: 0, config: {} }),
    MOD_CHAIN.entry({ start: 0, config: {} }),
    MOD_CONTRACTS.entry({ start: 0, config: {} }),
    MOD_UNSHIELDED.entry({ start: 0, config: {} }),
    TOKEN_METADATA.entry({ start: 0, config: {} }),
    TOKEN_METADATA_API.entry({ start: 0, config: {} }),
    ...holdingsEntries,
  ],
});
