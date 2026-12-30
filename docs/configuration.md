# Configuring UmbraDB

A process runs from one TypeScript file, `umbradb.config.ts` in the working directory unless `--config` names another.
`umbradb config check <file>` checks one without starting anything.

```ts
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, coreEntry, defineConfig, MOD_CHAIN } from "umbradb";

export const modules = [MOD_CHAIN]; // the modules this build adds to the core ones

export default defineConfig({
  entries: [
    coreEntry({
      start: 0,
      config: {
        network: "preprod",
        node: "wss://…",
        database: { kind: "postgres", host: "db.internal", user: "umbradb", password: process.env.DB_PASSWORD, name: "indexer" },
        listen: { api: "0.0.0.0:8080", admin: "127.0.0.1:8081" },
      },
    }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    MOD_CHAIN.entry({ start: 0, config: {} }),
  ],
});
```

## The file

- **The default export** is `defineConfig({ entries })`. `coreEntry` is the process itself; each other entry runs one
  module from a height (`start`, and optionally `stop`) with its settings.
- **The `modules` export** lists every module that is not a [core module](#core-modules): your own, and the
  [optional ones](#optional-modules) UmbraDB ships. An entry whose module is not listed is refused.
- **Setting kinds.** A `data` setting changes what is stored: it is recorded in the database's configuration history
  and may change only from a future height. An `operational` setting may change at any restart. A `secret` setting is
  never shown or logged (`[redacted]`).
- **Revisions.** A second entry for a module from a higher `start` changes its settings from that height:
  `statsModule.entry({ start: 10001, config: { countSystem: false } })`. Changing a `data` setting of a height already
  stored is refused (`changes-past`; `umbradb config check <file> --database` reports it).
  `versionEntry({ id, start, version, config })` keeps a revision that an earlier version of a module ran.
- **The file is code.** It is an ES module and holds erasable TypeScript only (no `enum`, `namespace` or parameter
  properties). It may import module packages, and read environment variables, for secrets for example: the check of a
  file that uses `process.env` needs Node.js's types (`npm install --save-dev @types/node`).
- **A history file** (`defineConfig({ history, entries })`) lets the file list only the modules it enables now. The
  other modules the database records are skipped: [Recorded history](operator-guide.md#recorded-history).

## The `core` entry's settings

`GET /config` on the admin address shows the settings in effect. `network`, `genesisHash`, `ledgerTable`,
`ledgerSources`, `sweep` and `retainStates` are `data` settings, `node` and the database's `password` are secret, and
the others are operational.

### Chain and database

| Setting | Default | |
|---|---|---|
| `network` | required | `mainnet`, `preprod`, `preview`, `stagenet`, `undeployed` (a local standalone node), or `custom` with `genesisHash` |
| `genesisHash` | none | The genesis block's hash, for `custom` only |
| `node` | required | The node's WebSocket URL |
| `database` | required | The database as parts, PostgreSQL or PGlite ([operator guide](operator-guide.md#the-database)) |
| `fullPageWritesOffAllowed` | `false` | Accepts a PostgreSQL server that runs with `full_page_writes=off` |
| `developmentOptIn` | `false` | Required for PGlite and for development-only modules |

The database is one of `{ kind: "postgres", host, port, user, password, name, ssl }`, `{ kind: "pglite", path }` and
`{ kind: "pglite", memory: true }`. `port` is 5432 unless given. `ssl` is `disable`, `require` or `verify-full`:
`disable` by default for this machine (`localhost`, `127.0.0.1`, `::1`, a socket directory), `require` for any other
host.

### Listening and the module API

| Setting | Default | |
|---|---|---|
| `listen.api` | none | The module API's address; without it, no module API is served |
| `listen.admin` | `0.0.0.0:8081` | The [admin endpoints](operator-guide.md#admin-endpoints)' address |
| `apiDocs` | `"off"` | `"spec"` serves the routes' OpenAPI document at `/openapi.json` and the topics' AsyncAPI document at `/asyncapi.json`; `"ui"` also serves Swagger UI at `/docs` and AsyncAPI's renderer at `/docs/events` |
| `apiCorsOrigins` | none | The origins whose web pages may call the module API: `"*"`, or a list such as `["https://wallet.example"]` ([operator guide](operator-guide.md#web-pages-on-another-origin-apicorsorigins)) |
| `apiReadTimeoutMs` | `30000` | A request's read, on PostgreSQL (504 `query-timeout`) |
| `apiFinishTimeoutMs` | `20000` | What a request does after its read, such as waiting for a contract state to be rebuilt (504 `query-timeout`) |
| `apiNextHeightWaitMs` | `10000` | How long a request for exactly the next height is held until it is served, on the routes that wait for it: 0 (none) to 20,000 ([operator guide](operator-guide.md#requests-for-the-next-height-apinextheightwaitms)) |
| `apiRangeHeights` | `1000` | The most heights one answer of a route that serves a range covers (`mod-chain`'s `getBlocks`; 10 when the request gives no last height); at least 1 |
| `apiRangeBytes` | `16777216` | The size after which such an answer stops: it ends after the block with which it reaches this size, and always holds one block; at least 65,536 |

### State and health

| Setting | Default | |
|---|---|---|
| `followingThreshold` | `3` | The lag at or below which the state is `following` |
| `readinessLag` | none | `/health/ready` answers 503 while the lag is above it |
| `livenessTimeoutMs` | `30000` | `/health/live` answers 503 when the main loop is stuck longer |
| `slowBlockMs` | `60000` | The `slow-block` condition after a height runs longer |

### Reading the node

| Setting | Default | |
|---|---|---|
| `prefetchWindow` | `64` | How many heights ahead of the cursor are fetched and parsed during a catch-up |
| `nodeBatchBlocks` | `8` | How many prefetched blocks' calls go to the node in one JSON-RPC batch; `1` sends each call on its own ([operator guide](operator-guide.md#batches)) |
| `tipCap` | `600` | The most best blocks, not yet final, queued ahead of finality |
| `backoffCeilingMs` | `30000` | The longest wait between two tries of an unreachable node |

### Ledger state (`core-ledger-state`)

| Setting | Default | |
|---|---|---|
| `ledgerRootInterval` | `600` | How often, in blocks, the state root is compared with the node's; `1` compares every height. Keep backups at least as often ([operator guide](operator-guide.md#the-ledger-root-check)) |
| `retainStates` | `0` | Ledger states kept before the latest |
| `ledgerNodeCacheBytes` | `201326592` | The bytes of stored ledger nodes the worker keeps in memory; less memory costs more database reads per block, and 0 keeps none ([operator guide](operator-guide.md#the-ledger-workers-memory)) |
| `reclamationCache` | `{ keys: 100000, verify: false }` | The reference counts and child lists kept in memory between blocks: at most `keys` of each, 0 for none. `verify` also reads each one from the database, and halts on a difference |
| `sweep` | `"on"` | `"off"` keeps the ledger nodes no state uses any more; development only |
| `ledgerTable` | built in | Rows and pins added to the network's table from runtime version to ledger version; a `custom` network gives its own rows |
| `ledgerSources` | vendored | Where each ledger version's package comes from; this build carries the vendored ones only |

### Backups

| Setting | Default | |
|---|---|---|
| `backupAtStop` | none | A file the process writes a backup to at the core's `stop` ([operator guide](operator-guide.md#a-backup-at-the-cores-stop)) |
| `backupOnSignal` | none | A file the process writes a backup to on SIGUSR2, without stopping ([operator guide](operator-guide.md#a-backup-of-a-running-process-sigusr2)) |

## Core modules

The core modules store the chain's data. Each runs only where the configuration has an entry for it, and needs the
entries of the last column too, with what those need in turn. A missing one is refused at startup
(`item-no-provider`). The blocks table (`core_block_commit.blocks`) and the tables' digests are always there.

| Core module | Stores | Needs |
|---|---|---|
| `core-chain-events` | Each block's chain events, in a table per kind; any other with its pallet, name and fields | |
| `core-block-parsed` | Each block's transactions: hash, kind, size, segments, outcome and placing event | `core-chain-events` |
| `core-tx-results` | Nothing of its own: gives other modules each transaction's outcome (success, partial or failure) | `core-block-parsed` |
| `core-tx-identifiers` | Each transaction's identifiers, to find it by one | `core-block-parsed` |
| `core-ledger-state` | The ledger state at each height, its root compared with the node's every `ledgerRootInterval` blocks | `core-chain-events`, `core-block-parsed`, `core-tx-results` |
| `core-ledger-parameters` | The ledger parameters in force at each height, fee prices included | `core-ledger-state` |
| `core-contract-states` | Each contract's state key per height that touched it | `core-ledger-state` |
| `core-contract-tx-states` | Each contract's state key after each transaction that touched it | `core-ledger-state`, `core-contract-states` |
| `core-contract-logs` | Contract logs (MIP-0002) | `core-block-parsed` |
| `core-unshielded` | Each unshielded output: where it was created, and where it was spent | `core-block-parsed`, `core-tx-results`, `core-ledger-state` |
| `core-dust-spends` | Each Dust spend, from ledger 9 on | `core-ledger-state` |
| `core-dust-generations` | Each Dust first coin and generation update, from ledger 9 on | `core-ledger-state` |

- **`core-ledger-state` needs the chain from block 0**, or a restored backup, since it applies each block to the state
  before it. So a new database that runs it, or a module that needs it, starts at 0. The others can start at any height.
- **`core-contract-logs` is exact with `core-ledger-state`**. Without it the logs are read from the transcripts, best
  effort: an applied fallible segment of a partly successful transaction loses its logs, so token metadata can miss a
  change.

## Optional modules

They serve the chain's data, or a standard's. List each one you run in `modules`, and give it an entry. Its core
modules are in the last column, with what those need in turn.

| Module | Serves | Needs |
|---|---|---|
| `mod-chain` | Blocks, transactions and the head ([API](mod-chain.md)) | `core-chain-events`, `core-block-parsed` |
| `mod-contracts` | A contract's state, deploy record and events ([API](mod-contracts.md)) | `core-contract-states`, `core-ledger-parameters`, `core-contract-logs` |
| `mod-unshielded` | An address's unshielded outputs ([API](mod-unshielded.md)) | `core-unshielded` |
| `token-metadata`, `token-metadata-api` | MIP-0018 token metadata ([API](token-metadata-api.md)) | `core-contract-logs` |
| `mod-shielded` with `mod-shielded-commitments`, `mod-shielded-outputs`, `mod-shielded-nullifiers`, `mod-shielded-paths` | Private shielded sync ([operator guide](operator-guide.md#private-shielded-sync-mod-shielded)) | `core-ledger-state`, `core-ledger-parameters` |
| `mod-dust` with `mod-dust-spends`, `mod-dust-first-coins`, `mod-dust-paths`, `mod-dust-generation-paths` | Private Dust sync ([operator guide](operator-guide.md#private-dust-sync-mod-dust)) | `core-ledger-parameters`, `core-dust-spends`, `core-dust-generations` |
| `confidential-holdings` and the `holdings-…` modules | Confidential token holdings: sources `holdings-oz-cft` and `holdings-passport`, served by `holdings-rest-api` and `holdings-evm-rpc` ([module guide](module-guide.md#confidential-holdings-confidential-holdings-holdings-oz-cft-holdings-passport-holdings-rest-api-and-holdings-evm-rpc)) | `core-contract-states` |

[`deploy/docker/umbradb.config.ts`](../deploy/docker/umbradb.config.ts) is a complete configuration, the Docker
images' own.
