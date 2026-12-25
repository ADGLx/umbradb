// The umbradb host's configuration: deploy.sh installs it as ~umbradb/umbradb.config.ts on every deploy. The host's
// own settings are in config.json next to it (provision.sh creates it from deploy/config.json; never overwritten).
// Each systemd instance umbradb@<network> runs it with UMBRADB_NETWORK=<network>.
import { readFileSync } from "node:fs";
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

// nginx (provision.sh) serves the API at /<network>/ and the admin endpoints at /<network>/admin/ from these ports.
const PORTS = {
  preview: { admin: "127.0.0.1:8081", api: "127.0.0.1:8091" },
  preprod: { admin: "127.0.0.1:8082", api: "127.0.0.1:8092" },
  mainnet: { admin: "127.0.0.1:8083", api: "127.0.0.1:8093" },
};

// holdings-evm-rpc's MetaMask network for each Midnight network. MetaMask keeps one network per chain id, so each has
// its own: 0x5EA1ED (the module's default) for mainnet, with 01 and 02 appended for preprod and preview; none is in
// chainid.network's list. The native currency is DUST, which every account reads as 0; MetaMask takes only 18
// decimals for it.
const EVM_NETWORKS = {
  preview: { chainId: 0x5EA1ED02, chainName: "Midnight Preview" },
  preprod: { chainId: 0x5EA1ED01, chainName: "Midnight Preprod" },
  mainnet: { chainId: 0x5EA1ED, chainName: "Midnight" },
} satisfies Record<keyof typeof PORTS, unknown>;
const EVM_NATIVE_CURRENCY = { name: "Dust", symbol: "DUST", decimals: 18 } as const;

const network = process.env.UMBRADB_NETWORK as keyof typeof PORTS;
const ports = PORTS[network];
if (ports === undefined) throw new Error(`UMBRADB_NETWORK is "${network}", not one of ${Object.keys(PORTS)}`);

const settingsFile = `${import.meta.dirname}/config.json`;
const settings: Partial<
  Record<string, { node?: string; listPir?: boolean; holdings?: { start: number; contracts: string[]; passportStart?: number; evmRpcStart?: number; publicUrl?: string } }>
> = JSON.parse(readFileSync(settingsFile, "utf8"));
const node = settings[network]?.node ?? "";
if (node === "") throw new Error(`no node URL for ${network}: set ${network}.node in ${settingsFile}`);

const core = {
  network,
  node,
  // Peer authentication over the local socket: the umbradb OS user logs in as the umbradb role.
  database: { kind: "postgres", host: "/var/run/postgresql", user: "umbradb", name: `umbradb_${network}` },
  listen: ports,
  apiDocs: "ui",
  // Any website may read the API from its visitors' browsers: its data is public, and it has no cookies or logins.
  // UmbraDB sends the CORS headers, so nginx must add none: a browser refuses an answer that carries them twice.
  apiCorsOrigins: "*",
} as const;

// The holdings modules run where config.json sets <network>.holdings; start must be above the database's cursor.
// holdings-passport runs once holdings.passportStart is set, and holdings-evm-rpc once holdings.evmRpcStart is, with
// the same rule.
const holdings = settings[network]?.holdings;
const holdingsEntries =
  holdings === undefined
    ? []
    : [
        CONFIDENTIAL_HOLDINGS.entry({ start: holdings.start, config: {} }),
        HOLDINGS_OZ_CFT.entry({
          start: holdings.start,
          config: { contracts: holdings.contracts.map((contract) => ({ contract, fieldOffset: null })) },
        }),
        HOLDINGS_REST_API.entry({ start: holdings.start, config: {} }),
        ...(holdings.passportStart === undefined ? [] : [HOLDINGS_PASSPORT.entry({ start: holdings.passportStart, config: {} })]),
        ...(holdings.evmRpcStart === undefined
          ? []
          : [
              HOLDINGS_EVM_RPC.entry({
                start: holdings.evmRpcStart,
                config: { ...EVM_NETWORKS[network], nativeCurrency: EVM_NATIVE_CURRENCY, publicUrl: holdings.publicUrl ?? null },
              }),
            ]),
      ];

// Private shielded and Dust sync (PIR). A database restored from a snapshot whose source ran these ten modules has
// them in its history (the host's three, from genesis). The host does not run them: with no entry here they stop at the
// snapshot's height. The build still loads every module a database's history names, stopped or not, and the real
// mod-shielded and mod-dust then load the native IPIR+SP add-on, which the host does not build. config.json's
// <network>.listPir gives the build stand-ins instead: the same ids, the version the snapshot recorded, no settings,
// no tables, no callbacks. (The real modules have no tables or migrations either: their state is files.)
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
const pirStandIns =
  settings[network]?.listPir === true
    ? PIR_IDS.map((id) =>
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
      )
    : [];

export const modules = [
  MOD_CHAIN,
  MOD_CONTRACTS,
  MOD_UNSHIELDED,
  TOKEN_METADATA,
  TOKEN_METADATA_API,
  ...(holdings === undefined ? [] : [CONFIDENTIAL_HOLDINGS, HOLDINGS_OZ_CFT, HOLDINGS_REST_API]),
  ...(holdings?.passportStart === undefined ? [] : [HOLDINGS_PASSPORT]),
  ...(holdings?.evmRpcStart === undefined ? [] : [HOLDINGS_EVM_RPC]),
  ...pirStandIns,
];

export default defineConfig({
  // A restored or exported database's revisions (deploy.sh restore, umbradb history export); none on a new database.
  history: `./history/${network}.json`,
  entries: [
    coreEntry({ start: 0, config: core }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    CORE_TX_IDENTIFIERS.entry({ start: 0, config: {} }),
    CORE_TX_RESULTS.entry({ start: 0, config: {} }),
    CORE_LEDGER_STATE.entry({ start: 0, config: {} }),
    CORE_CONTRACT_STATES.entry({ start: 0, config: {} }),
    // The host's Preview and Preprod databases record core-contract-tx-states from genesis; Mainnet's does not.
    ...(network === "mainnet" ? [] : [CORE_CONTRACT_TX_STATES.entry({ start: 0, config: {} })]),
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
