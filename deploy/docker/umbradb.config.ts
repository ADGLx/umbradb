// The images' configuration (deploy/docker/Dockerfile bakes it in as /app/umbradb.config.ts): a standard set of modules,
// and in the umbradb-pir image, which carries the IPIR+SP add-on, the private shielded and Dust sync modules too.
// Keep it in step with deploy/umbradb.config.ts, whose databases the published snapshots are, so a restored database
// keeps serving every module. Mount another file over it to run something else. Settings come from the environment:
//
//   UMBRADB_NETWORK        required: mainnet, preprod, preview, stagenet or undeployed
//   UMBRADB_NODE_URL       required: the node's WebSocket URL
//   UMBRADB_DB_HOST        required: PostgreSQL's host, or its socket directory
//   UMBRADB_DB_PORT        default 5432
//   UMBRADB_DB_USER        default umbradb; needs CREATEROLE
//   UMBRADB_DB_PASSWORD    default none
//   UMBRADB_DB_NAME        default umbradb_<network>
//   UMBRADB_DB_SSL         disable, require or verify-full (default: disable for a socket or loopback host, else require)
//   UMBRADB_LISTEN_API     default 0.0.0.0:8091
//   UMBRADB_LISTEN_ADMIN   default 0.0.0.0:8081
//   UMBRADB_API_DOCS       off, spec or ui (default off)
//   UMBRADB_HOLDINGS_CONTRACTS  oz-cft contracts for the holdings modules, comma-separated 0x… (default none, which
//                          leaves the holdings modules out)
//   UMBRADB_PUBLIC_URL     the API's public base URL, for holdings-evm-rpc's MetaMask RPC URLs
//   UMBRADB_PERSIST_SESSIONS  true keeps holdings sessions, secret keys included, in the database (default false)
//   UMBRADB_HISTORY_FILE   where start.sh exports the database's history before each run (default /tmp/umbradb.history.json)
//   UMBRADB_SHIELDED_FOLDER  umbradb-pir: mod-shielded's files (default /data/mod-shielded)
//   UMBRADB_DUST_FOLDER    umbradb-pir: mod-dust's files (default /data/mod-dust)
//
// An empty variable counts as unset.
import { existsSync } from "node:fs";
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
  HOLDINGS_EVM_RPC,
  HOLDINGS_OZ_CFT,
  HOLDINGS_PASSPORT,
  HOLDINGS_REST_API,
  MOD_CHAIN,
  MOD_CONTRACTS,
  MOD_DUST,
  MOD_DUST_FIRST_COINS,
  MOD_DUST_GENERATION_PATHS,
  MOD_DUST_PATHS,
  MOD_DUST_SPENDS,
  MOD_SHIELDED,
  MOD_SHIELDED_COMMITMENTS,
  MOD_SHIELDED_NULLIFIERS,
  MOD_SHIELDED_OUTPUTS,
  MOD_SHIELDED_PATHS,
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

/** `{ [key]: value }`, or nothing when the value is undefined, so an unset variable keeps UmbraDB's default. */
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
    host: required("UMBRADB_DB_HOST"),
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

const holdingsContracts = (optional("UMBRADB_HOLDINGS_CONTRACTS") ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter((item) => item !== "");
// As deploy/umbradb.config.ts has them; other networks take the module's defaults.
const EVM_NETWORKS: Partial<Record<string, { chainId: number; chainName: string }>> = {
  preview: { chainId: 0x5EA1ED02, chainName: "Midnight Preview" },
  preprod: { chainId: 0x5EA1ED01, chainName: "Midnight Preprod" },
  mainnet: { chainId: 0x5EA1ED, chainName: "Midnight" },
};
const EVM_NATIVE_CURRENCY = { name: "Dust", symbol: "DUST", decimals: 18 } as const;

// start 0 on a restored database means the height after the snapshot's, so these continue its revisions.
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

// Where the package loads the IPIR+SP add-on from: only the umbradb-pir image has it there.
const PIR = existsSync(new URL("./native/ipir-sp/node/ipir-sp-server.node", import.meta.url));

// The add-on is built without its GPU backends. Both modules must give the same answer-backend settings.
const PIR_SETTINGS = { answerBackends: ["cpu" as const] };
const PIR_MODULES = [
  MOD_SHIELDED,
  MOD_SHIELDED_COMMITMENTS,
  MOD_SHIELDED_OUTPUTS,
  MOD_SHIELDED_NULLIFIERS,
  MOD_SHIELDED_PATHS,
  MOD_DUST,
  MOD_DUST_SPENDS,
  MOD_DUST_FIRST_COINS,
  MOD_DUST_PATHS,
  MOD_DUST_GENERATION_PATHS,
];
const pirEntries = !PIR
  ? []
  : [
      MOD_SHIELDED.entry({
        start: 0,
        config: { folder: optional("UMBRADB_SHIELDED_FOLDER") ?? "/data/mod-shielded", ...PIR_SETTINGS },
      }),
      MOD_SHIELDED_COMMITMENTS.entry({ start: 0, config: {} }),
      MOD_SHIELDED_OUTPUTS.entry({ start: 0, config: {} }),
      MOD_SHIELDED_NULLIFIERS.entry({ start: 0, config: {} }),
      MOD_SHIELDED_PATHS.entry({ start: 0, config: {} }),
      MOD_DUST.entry({ start: 0, config: { folder: optional("UMBRADB_DUST_FOLDER") ?? "/data/mod-dust", ...PIR_SETTINGS } }),
      MOD_DUST_SPENDS.entry({ start: 0, config: {} }),
      MOD_DUST_FIRST_COINS.entry({ start: 0, config: {} }),
      MOD_DUST_PATHS.entry({ start: 0, config: {} }),
      MOD_DUST_GENERATION_PATHS.entry({ start: 0, config: {} }),
    ];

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
  ...PIR_MODULES,
];

export default defineConfig({
  // A module the history names and this file does not enable is skipped, such as the private-sync modules Preprod's
  // snapshot records, in the image without the add-on.
  history: optional("UMBRADB_HISTORY_FILE") ?? "/tmp/umbradb.history.json",
  entries: [
    coreEntry({ start: 0, config: core }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    CORE_TX_IDENTIFIERS.entry({ start: 0, config: {} }),
    CORE_TX_RESULTS.entry({ start: 0, config: {} }),
    CORE_LEDGER_STATE.entry({ start: 0, config: {} }),
    CORE_CONTRACT_STATES.entry({ start: 0, config: {} }),
    CORE_CONTRACT_TX_STATES.entry({ start: 0, config: {} }),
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
    ...pirEntries,
  ],
});
