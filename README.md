# UmbraDB

![A near-total solar eclipse: a black disc ringed by a faint corona](docs/assets/penumbra.png)

A modular indexer for [Midnight Network](https://midnight.network). It reads finalized blocks from a Midnight node,
stores what its modules compute in PostgreSQL, and serves it over REST and WebSocket.

It is for infrastructure operators, dApp and wallet developers, and authors of Midnight tools and standards. Live
examples and benchmarks are on [umbradb.com](https://umbradb.com).

## Dominion fork

[Base Command on Preprod](examples/dominion/README.md) adds world notifications, public records, provisional previews and transaction confirmations.

## Highlights

- **Private wallet sync.** A wallet reads its shielded tokens and Dust through
  [Private Information Retrieval](https://blog.zkdojo.com/midnight-pir/) (PIR): the server never learns which record
  it read.
- **Modular.** A feature is a module: its tables, its code for each block, its API. A process runs only the modules you
  configure, and yours use the same API as UmbraDB's own.
- **Low memory footprint.**
- **Standalone.** It needs only a Midnight node. Transactions are parsed and applied by the official `midnight-ledger`
  packages.
- **Deterministic.** The same chain gives the same database, and two instances compare one hash.
- **One block, one transaction.** Only finalized blocks are stored, so nothing rolls back, and a crash resumes at the
  last whole block.
- **Quick to start.** A new instance can restore a [public snapshot](https://snapshots.umbradb.com) instead of syncing
  from genesis.

## Requirements

- **Node.js 24** or later.
- **A Midnight node's WebSocket RPC**, such as the public `wss://rpc.preview.midnight.network`.
- **PostgreSQL 18**, or the bundled PGlite for development ([Choosing a database](docs/choosing-a-database.md)).

## Quick start (CLI)

This follows the preview network from a recent block, on PGlite.

**1. Install.** UmbraDB is not on npm yet: each [release](https://github.com/midnightntwrk/umbradb/releases) carries
its package.

```sh
mkdir my-indexer && cd my-indexer
npm init -y && npm pkg set type=module
npm install https://github.com/midnightntwrk/umbradb/releases/download/v0.20.1/umbradb-0.20.1.tgz
```

**2. Get a recent block's height**, the `number` in the node's answer:

```sh
curl -s https://rpc.preview.midnight.network -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"chain_getHeader"}'
```

**3. Configure.** Create `umbradb.config.ts` in `my-indexer/`, with that number as `start`:

```ts
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, coreEntry, defineConfig, MOD_CHAIN } from "umbradb";

export const modules = [MOD_CHAIN]; // the optional modules, UmbraDB's or yours

const start = 0xa48d4; // the number from step 2: the first block to store

export default defineConfig({
  entries: [
    coreEntry({
      start,
      config: {
        network: "preview",
        node: "wss://rpc.preview.midnight.network",
        database: { kind: "pglite", path: "data" },
        listen: { api: "127.0.0.1:8080", admin: "127.0.0.1:8081" },
        apiDocs: "ui",
        developmentOptIn: true, // PGlite is a development database
      },
    }),
    CORE_CHAIN_EVENTS.entry({ start, config: {} }),
    CORE_BLOCK_PARSED.entry({ start, config: {} }),
    MOD_CHAIN.entry({ start, config: {} }),
  ],
});
```

**4. Run.**

```sh
npx umbradb config check umbradb.config.ts   # checks the file without starting anything
npx umbradb run                              # Ctrl-C stops it
```

**5. Read the chain** from a second terminal, some seconds later:

```sh
curl http://127.0.0.1:8080/chain/head
```

```text
{"height":"674004","hash":"0xcb59…","blockTime":"2026-12-24T01:18:06Z","protocolVersion":2001100}
```

Every route is at <http://127.0.0.1:8080/docs>. Modules that need the ledger state start from block 0 or from a
snapshot ([Core modules](docs/configuration.md#core-modules)).

### From a snapshot

To have the whole chain without syncing it, download the network's [public snapshot](https://snapshots.umbradb.com) and
change two lines of the configuration above:

```ts
const start = 0; // a snapshot's database starts at block 0

export default defineConfig({
  history: "./umbradb.history.json", // the restore writes it
  entries: [
```

Then restore it into an empty database, so without the `data` folder of an earlier run:

```sh
zstd -d <file>.backup.zst
npx umbradb restore <file>.backup
npx umbradb run
```

The modules the snapshot holds and your file does not enable are skipped
([Starting from a public snapshot](docs/operator-guide.md#starting-from-a-public-snapshot)).

## Quick start (browser)

The same core runs in a Chrome page, on PGlite:

```sh
git clone https://github.com/midnightntwrk/umbradb && cd umbradb
npm ci
npm run web   # builds the page and serves it on 127.0.0.1:8090
```

Open <http://127.0.0.1:8090/?node=wss://rpc.preview.midnight.network>. [UmbraDB in a browser](docs/browser.md) covers
your own modules, kept storage and hosting the page.

## Other ways to run it

| Way | Guide |
|---|---|
| Docker, with or without private sync | [Container images](deploy/docker/README.md) |
| In a TEE, so credentials stay inside it | [Veritee image](deploy/veritee/README.md) |
| From a snapshot instead of genesis | [Public snapshots](https://snapshots.umbradb.com), [starting from one](docs/operator-guide.md#starting-from-a-public-snapshot) |
| Inside your own Node.js program | [`startUmbraDB`](docs/module-guide.md#17-running-umbradb-in-your-own-program) |
| From a clone | [Building from source](docs/building-from-source.md) |

## Configuration

One TypeScript file names the process's settings (`coreEntry`) and the modules it runs, each from a height. The
settings most often changed:

| Setting | |
|---|---|
| `network` | `mainnet`, `preprod`, `preview`, `stagenet`, `undeployed` (a local node) or `custom` |
| `node` | The node's WebSocket URL |
| `database` | `{ kind: "postgres", host, user, password, name }`, or `{ kind: "pglite", path }` for development |
| `listen.api` | The module API's address; none is served without it |
| `listen.admin` | The admin endpoints' address, `0.0.0.0:8081` unless set |
| `apiDocs` | `"ui"` serves the API's documentation at `/docs` and `/docs/events` |

[Configuring UmbraDB](docs/configuration.md) lists every setting and module.

## Modules

Core modules store the chain's data: blocks, transactions, ledger state, contract states and logs, unshielded outputs
and Dust. Optional modules serve it, or a standard's data:

| For | Modules |
|---|---|
| Blocks, transactions and the head | [`mod-chain`](docs/mod-chain.md) |
| Contract states and events ([MIP-0002](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0002-public-contract-log-emission.md)) | [`mod-contracts`](docs/mod-contracts.md) |
| Unshielded outputs by address | [`mod-unshielded`](docs/mod-unshielded.md) |
| Private sync of shielded tokens and Dust | [`mod-shielded`, `mod-dust`](docs/private-sync/README.md) and their submodules |
| Token metadata ([MIP-0018](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/main/mips/mip-0018-on-chain-token-metadata.md)) | `token-metadata`, [`token-metadata-api`](docs/token-metadata-api.md) |
| Confidential holdings: [OpenZeppelin CFT](https://github.com/OpenZeppelin/compact-contracts), [Passport](https://github.com/midnightntwrk/passport), and EVM JSON-RPC for MetaMask | [`confidential-holdings`, `holdings-…`](docs/module-guide.md#confidential-holdings-confidential-holdings-holdings-oz-cft-holdings-passport-holdings-rest-api-and-holdings-evm-rpc) |

### Write your own

Is some data missing? A module adds it. This one stores how many transactions each block holds, and serves it:

```ts
import { z } from "zod";
import { defineArea, defineModule, defineRoute, type ParsedTransaction, RouteError, uintText } from "umbradb";

const getCount = defineRoute({
  area: defineArea({ name: "counts" }),
  name: "getCount",
  input: z.object({ height: uintText(64) }),
  output: z.strictObject({ txs: z.int() }),
  http: { method: "GET", path: "/:height" }, // served as GET /counts/:height
  async handle({ height }, { read }) {
    const [row] = await read.query("SELECT txs FROM tx_count.blocks WHERE height = $1", [height]);
    if (row === undefined) throw new RouteError("not-found", "no-row", "no row at that height");
    return { txs: row.txs as number };
  },
});

export const txCount = defineModule({
  id: "tx-count", // its database schema is tx_count
  version: "1.0.0",
  requires: ["block-parsed"], // from core-block-parsed
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [{ id: "001", sql: "CREATE TABLE tx_count.blocks (height bigint PRIMARY KEY, txs integer NOT NULL)" }],
  points: {
    async "on-db-write"(_process, block, writer) {
      const { transactions } = block.items.get("block-parsed") as { transactions: readonly ParsedTransaction[] };
      await writer.execute("INSERT INTO tx_count.blocks (height, txs) VALUES ($1, $2)", [block.height, transactions.length]);
    },
    async "on-start-api"(_process, api) {
      api.route(getCount);
    },
  },
});
```

To run it, add `txCount` to `modules` and `txCount.entry({ start, config: {} })` to `entries`. The
[module guide](docs/module-guide.md) builds a fuller one, [`examples/stats-module`](examples/stats-module/), with
settings and WebSocket topics.

## Build an app on it

UmbraDB has no GraphQL: it serves REST routes, and WebSocket topics that push each block's changes.

- **A dApp:** keep [midnight-js](https://github.com/midnightntwrk/midnight-js) and give it the
  [UmbraDB provider](https://github.com/midnight-experiments/umbra-midnight-js-dapp/blob/main/docs/provider.md).
- **A wallet:** keep [midnight-wallet](https://github.com/midnightntwrk/midnight-wallet) and add the
  [`umbradb-sync` package](https://github.com/midnight-experiments/umbra-midnight-wallet-poc/blob/main/midnight-wallet/packages/umbradb-sync/README.md).
- **Your own wallet client:** follow the [private sync documents](docs/private-sync/README.md), or start from the
  [web](https://github.com/midnight-experiments/umbra-web-client),
  [iOS](https://github.com/midnight-experiments/umbra-ios-client) or
  [Android](https://github.com/midnight-experiments/umbra-android-client) reference app.

## Operating it

```sh
curl http://127.0.0.1:8081/status                                 # state, height, lag and every module
npx umbradb backup --out indexer.backup                           # needs PostgreSQL 18's pg_dump
npx umbradb restore indexer.backup --config restored.config.ts    # into an empty database
```

Restore only backups you trust: a restore runs the file's SQL. The [operator guide](docs/operator-guide.md) covers the
commands, process states, backups and private sync's hardware. Read the [threat model](docs/THREAT_MODEL.md) before
exposing an instance.

## How it works

Best blocks, not yet final, are worked on early and never stored. Each finalized height is processed in one database
transaction. Module callbacks (`on-*`) run at fixed points:

```mermaid
flowchart TD
  startdb["on-start-db"] --> startapi["on-start-api"]
  startapi --> node(["Midnight node"])
  node -- new best block --> best["on-best-block"]
  best --> bestfetch["on-fetch, on-parse"]
  bestfetch --> rollback["on-rollback"]
  node -- new finalized head --> fin["on-finalized"]
  fin --> fetch["on-fetch, on-parse"]
  bestfetch -. reused at finality .-> fetch
  fetch --> starth["on-start-height"]
  starth --> compute["on-compute"]
  compute --> write["on-db-write<br/>one transaction"]
  write --> settle["on-settle<br/>the same transaction"]
  settle --> after["on-after-db-write"]
  after -- next height, or wait --> node
  after -. once .-> stoph["on-stop-height"]
  classDef unfinalized fill:#EEEDFE,stroke:#534AB7,color:#3C3489
  classDef finalized fill:#E1F5EE,stroke:#0F6E56,color:#085041
  class best,bestfetch,rollback unfinalized
  class fin,fetch,starth,compute,write,settle,after,stoph finalized
```

[UmbraDB node architecture](docs/node-architecture.md) explains each step.

## Project

- **Status:** pre-1.0, so a release makes no compatibility promise. Changes are in the [changelog](CHANGELOG.md).
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md), and [how to run the tests](docs/building-from-source.md#tests).
- **Questions, bugs and missing features:** [open an issue](https://github.com/midnightntwrk/umbradb/issues).
- **Vulnerabilities:** report them privately, as the [security policy](SECURITY.md) says.
- **License:** Apache 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
