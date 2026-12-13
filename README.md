# UmbraDB

![A near-total solar eclipse: a black disc ringed by a faint corona](docs/assets/penumbra.png)

A Midnight Modular Indexer. UmbraDB reads blocks from Midnight, and stores what the modules compute in PostgreSQL
deterministically. Run what you need, extend what is missing.

## What UmbraDB is

- **Standalone.** It needs only a Midnight node: no other indexer, no other service.
- **Official ledger parsing.** Transactions are parsed and applied by the official `midnight-ledger` packages; UmbraDB
  never re-implements their formats.
- **Modules.** A feature is a module: its tables, its callbacks for each block, its API. Adding one leaves the core as
  it is, and UmbraDB's own core modules use the same API as yours.
- **Only what you configure.** A process runs the modules its configuration file names, and nothing else.
- **One block, one transaction.** Only finalized blocks are stored, so the database never rolls back. A crash leaves
  the last whole block, and a restart resumes there.
- **Deterministic.** The same chain gives the same database. Each table has a digest, updated every block, and two
  instances compare one contents hash.
- **Backup and restore.** A backup is a `pg_dump` file, checked against the chain and the configuration when it is
  restored.
- **Private data apart.** Private modules run in private processes with their own databases; the public database stays
  shareable.
- **Server and browser.** The same code runs on Node.js with PostgreSQL 18 and in a browser page on PGlite.

## Requirements

- **Node.js 24** or later. The configuration file is TypeScript, loaded through Node.js's type stripping.
- **A Midnight node's WebSocket RPC** (`ws://` or `wss://`), such as the public preview node
  `wss://rpc.preview.midnight.network`.
- **A database (OPTIONAL):** PostgreSQL 18, or nothing extra with PGlite (bundled; development only, see
  [Choosing a database](docs/choosing-a-database.md)).
- **For backups (OPTIONAL):** PostgreSQL 18's `pg_dump`, or on PGlite `@electric-sql/pglite-tools@0.4.10`.
- **For the tests (OPTIONAL):** Docker (PostgreSQL 18 runs in Testcontainers), and Chrome for the browser tests.

## Quick start (CLI)

### Create a project

```sh
mkdir my-indexer && cd my-indexer
npm init -y && npm pkg set type=module
```

### Install UmbraDB

UmbraDB is not on npm yet; each version's package is attached to its
[GitHub release](https://github.com/midnightntwrk/umbradb/releases). Install it in the project: the configuration
file imports `umbradb` from the project's `node_modules`, and the install also adds the `umbradb` command
(`npx umbradb`).

```sh
npm install https://github.com/midnightntwrk/umbradb/releases/download/v0.10.0-rc.2/umbradb-0.10.0.tgz
```

`v0.10.0-rc.2` is a pre-release of 0.10.0, for review and feedback. To update, run it again with the new release's
URL. To build the package yourself, or to run UmbraDB from a clone,
see [Building from source](docs/building-from-source.md).

### `umbradb.config.ts`

Create `umbradb.config.ts` in `my-indexer/`, next to `package.json`, with this content. It is the configuration file:
a TypeScript module whose default export names the network, the node, the database, the addresses to listen on, and
the modules to run. `umbradb run` reads `./umbradb.config.ts` unless `--config` names another file.

```ts
import { coreEntry, defineConfig } from "umbradb";

export default defineConfig({
  entries: [
    coreEntry({
      start: 0,
      config: {
        network: "preview",
        node: "wss://rpc.preview.midnight.network",
        database: { kind: "pglite", path: "data" },
        listen: { admin: "127.0.0.1:8081" },
        developmentOptIn: true, // PGlite is a development database
      },
    }),
  ],
});
```

### Check and run

```sh
npx umbradb config check umbradb.config.ts   # checks the file without starting anything
npx umbradb run                              # reads ./umbradb.config.ts; Ctrl-C stops it
```

From a second terminal:

```sh
curl http://127.0.0.1:8081/status
```

```text
{ "state": "syncing", "ready": true, "conditions": [], "cursor": "288", "head": "1485778", "lag": "1485490",
  "reason": null, "lastCommitAt": "2026-10-27T21:26:10.806Z", "node": { … }, "modules": [ … ], "uptimeMs": 35561 }
```

`start` is the first height the database holds. From 0, the process syncs preview from genesis (about 10 heights a
second, so days). On a new database, a `start` near the node's head (the `head` above) reaches `following` within a
minute. To index something, add modules: [Example: loading `stats-module`](#example-loading-stats-module).

## Quick start (browser)

The same core runs in a Chrome page, with PGlite, from a clone of the repository. The page has no
`umbradb.config.ts`: its configuration is a module bundled into it, `browser/src/config.ts` (the core and three core
modules); name your own module to change it.

```sh
git clone https://github.com/midnightntwrk/umbradb my-web-indexer
cd my-web-indexer   # for the last release, v0.10.0-rc.2, check out its tag here
npm ci
node browser/build.ts --configuration browser/src/config.ts   # builds the page into dist-browser/
node browser/serve.ts                                         # serves it on 127.0.0.1:8090; Ctrl-C stops it
# npm run web: both steps with the default configuration (it rebuilds: not after your own build)
```

Then open [http://127.0.0.1:8090/?node=wss://rpc.preview.midnight.network][preview-page] in Chrome. Within
seconds the page shows the core `following`, lag 0. [UmbraDB in a browser](docs/browser.md) covers the headers the
page needs, its parameters (kept storage, other networks, restore), your own modules and backups.

[preview-page]: http://127.0.0.1:8090/?node=wss://rpc.preview.midnight.network

## Configuration files

A process runs from one TypeScript file, `umbradb.config.ts` in the working directory unless `--config` names another:

```ts
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, CORE_TX_RESULTS, coreEntry, defineConfig } from "umbradb";
import { statsModule } from "./stats-module.ts";

export const modules = [statsModule]; // the user modules this build runs

const database = {
  kind: "postgres",
  host: "db.internal",
  user: "umbradb",
  password: process.env.DB_PASSWORD,
  name: "indexer",
} as const;

export default defineConfig({
  entries: [
    coreEntry({ start: 0, config: { network: "preview", node: "wss://…", database } }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    CORE_TX_RESULTS.entry({ start: 0, config: {} }),
    statsModule.entry({ start: 0, config: { countSystem: true, recentLimit: 5 } }),
  ],
});
```

- **The default export** is `defineConfig({ entries })`. `coreEntry` is the process itself; each other entry runs one
  module from a height (`start`, and optionally `stop`) with its settings.
- **The `modules` export** lists your modules' declarations. The file imports them; nothing is loaded by name.
- **Revisions.** A second entry for a module from a higher `start` changes its settings from that height.
  `versionEntry({ id, start, version, config })` keeps a revision that an earlier version of a module ran.
- **Setting kinds.** A `data` setting changes what is stored: it is recorded in the database's configuration history
  and may change only from a future height. An `operational` setting may change at any restart. A `secret` setting is
  never shown or logged (`[redacted]`).
- **The file is code.** It holds erasable TypeScript only (no `enum`, `namespace` or parameter properties), is an ES
  module, may import module packages and may read environment variables, for secrets for example.

The `core` entry's settings, the main ones (`GET /config` shows them all, with their defaults):

| Setting | Default | |
|---|---|---|
| `network` | | `mainnet`, `preprod`, `preview`, `stagenet`, `undeployed` (a local standalone node), or `custom` with `genesisHash` |
| `node` | | The node's WebSocket URL (secret) |
| `database` | | The database as parts, PostgreSQL or PGlite (below); only `password` is secret |
| `developmentOptIn` | `false` | Required for PGlite and for development-only modules |
| `listen.admin` | `0.0.0.0:8081` | The admin endpoints (a program's own process listens only if asked: `startUmbraDB`) |
| `listen.api` | none | The module API; without it, no module API is served |
| `listen.privateLink` | none | The private processes' link |
| `transportReader` | none | The login of the link's reads; required with `listen.privateLink` on PostgreSQL |
| `readinessLag` | none | `/health/ready` answers 503 while the lag is above it |
| `followingThreshold` | `3` | The lag at or below which the state is `following` |
| `backupAtStop` | none | A file the process writes a backup to at the core's `stop` |
| `backupOnSignal` | none | A file the process writes a backup to on SIGUSR2, without stopping |
| `retainStates` | `0` | Ledger states kept before the latest (`core-ledger-state`) |
| `ledgerRootInterval` | `600` | How often `core-ledger-state` compares its ledger state root with the node's (`midnight_ledgerStateRoot`): at block 0, every multiple of it, each run's first height and each ledger or runtime change; `1` compares every height. A replay that differs from the node is found up to `ledgerRootInterval` − 1 blocks late, the blocks between already stored; `root-mismatch` names `lastMatchedHeight`, and the recovery is a backup restore at or below it, so keep backups at least as often as the interval |
| `nodeBatchBlocks` | `8` | How many prefetched blocks' node calls go to the node in one JSON-RPC batch frame: during a catch-up the prefetch begins blocks in groups of this many, asks a block's events and ledger root with the block, and the node client sends the calls made together as one batch of at most 4 × `nodeBatchBlocks` calls (a call made alone still goes alone). About 0.33 request frames per block during a mainnet catch-up at 8 (0.17 at 16) where each call took a frame of its own, and one frame per block at the tip; the calls are the same. A node that refuses batches (a JSON-RPC error with a null id, or no answer) is sent single calls on that connection, logged once and shown as `node.batches.refused` on `/status`. `1` sends every call in a frame of its own |
| `reclamationCache` | `{ keys: 100000, verify: false }` | The counts and child lists `core-ledger-state`'s reclamation keeps in memory between blocks: at most `keys` of each (0 for none; 71.9 MiB of heap at 100,000 with lists of 16 references), and whether each one it answers is also read from the database, a difference halting the block. Exact on tables undamaged at the start and written by this process only |
| `livenessTimeoutMs` | `30000` | `/health/live` answers 503 when the main loop is stuck longer |
| `slowBlockMs` | `60000` | The `slow-block` condition after a height runs longer |
| `apiReadTimeoutMs` | `30000` | A module API request's read, on PostgreSQL (504 `query-timeout`) |
| `apiDocs` | `"off"` | The module API's documentation: `"spec"` serves the routes' OpenAPI 3.1 document at `/openapi.json` and the topics' AsyncAPI 3.0 document at `/asyncapi.json`; `"ui"` also serves Swagger UI at `/docs` and AsyncAPI's renderer at `/docs/events` |
| `apiCorsOrigins` | none | The origins whose web pages may call the module API from a browser (CORS): `"*"` or a list such as `["https://wallet.example"]`; none answered without it ([operator guide](docs/operator-guide.md#web-pages-on-another-origin-apicorsorigins)) |

The database's parts: `{ kind: "postgres", host, port, user, password, name, ssl }`, `{ kind: "pglite", path }` or
`{ kind: "pglite", memory: true }`. A PostgreSQL database's `port` is 5432 unless given, and `ssl` is `disable`,
`require` or `verify-full`: `disable` by default for `localhost`, `127.0.0.1`, `::1` or a socket directory, `require`
for any other host. The [operator guide](docs/operator-guide.md#the-database) describes each part, TLS and the
transport reader's login.

## The `umbradb` command

- `umbradb run [--config <file>] [--update-hash=<hash>]`: runs the process of the configuration until SIGTERM or
  SIGINT, which let the height in progress finish. `--update-hash` accepts a changed public configuration on a private
  process ([Private processes](#private-processes-briefly)).
- `umbradb config check <file> [--database]`: type-checks and validates the file without starting anything; with
  `--database`, also checks it against the configuration history of the database the file names, read-only.
- `umbradb backup --out <file> [--config <file>]`: writes a backup of the configuration's database.
- `umbradb restore <file> [--config <file>] [--overwrite-history]`: restores a backup into the configuration's
  database, which must be empty.
- `umbradb history export [--out <file>] [--config <file>]`: writes the database's recorded history to the
  configuration's history file ([Recorded history](#recorded-history)).
- `umbradb --help`: the usage.

`--config` defaults to `umbradb.config.ts` in the working directory.

```sh
npx umbradb backup --out preview-10000.backup                            # umbradb.config.ts's database
npx umbradb restore preview-10000.backup --config restored.config.ts     # into an empty database
```

| Exit | `run` | `config check` | `backup` | `restore` |
|---|---|---|---|---|
| 0 | Stopped by a signal | Every check passed | Written | Committed |
| 1 | Startup refused, or processing halted | A finding, or the check could not finish | Refused | Refused |
| 2 | Wrong argument | Wrong argument | Wrong argument | Wrong argument |

`run` exits 1 at once, without a signal, when the configuration cannot be loaded or fails its schemas, or when
`UMBRADB_TRACE` names a file it cannot open. A refused backup writes no file, and a refused restore commits nothing.
No command or an unknown one prints the usage and exits 2; 3 is kept for a command a build does not provide.

`umbradb run` reads two variables of its environment, for measuring a sync. `UMBRADB_TRACE=<file>` writes the block
trace: one JSON line per committed height in `<file>` saying where its time went, the statements' totals in
`<file>.stmts.json`, and one line per block the ledger worker applied in `<file>.worker.jsonl`.
`UMBRADB_TRACE_STEPS=1` beside it adds each reclamation step's detail to a height's line. A height's line also holds
the node requests sent since the line before, per method (`node`). Without `UMBRADB_TRACE`
nothing is traced, and a traced process stores what an untraced one stores. A write of the trace that fails once the
process is started (a full disk) halts processing. The keys are in the
[operator guide](docs/operator-guide.md#measuring-a-sync-the-block-trace).

## In your own program: `startUmbraDB`

A program of yours — a server, a test — can run UmbraDB in its own process instead of the command, with the same
configuration file or the same data:

```ts
import { createServer } from "node:http";
import { startUmbraDB } from "umbradb";

const indexer = startUmbraDB({ config: { file: "umbradb.config.ts" }, log: (line) => console.error(line) });
createServer(indexer.api.http).listen(18080, "127.0.0.1"); // the module API, mounted in your server
process.once("SIGTERM", () => void indexer.stop());
```

It returns its handle at once, and every refusal rejects `indexer.started` (an `UmbraError` with the code
`indexer.status()` shows). It does nothing to your program unless asked: no signal handler, no output without `log`, no
port unless its `network` option asks for one (an address the file writes and the option does not use is refused,
`network-address-conflict`), no default file. Its handle carries the module API's and admin's handlers, to mount in
your server, and the private link can run over channels you provide. The command's backup settings are refused there
(`library-setting-refused`): call `indexer.backup(file)`. The [module guide](docs/module-guide.md) covers it: §17 runs a
module test with it, on an in-memory chain; §18 lists its options, its handle, the network request and the channels.

## Backup and restore

**What a backup holds.** A `pg_dump` file in plain SQL (`--no-owner --no-privileges`; on PGlite also `--inserts`):
every table of the database at one committed height, so whole blocks only. Its first line is UmbraDB's manifest: the
chain's genesis hash, S, the height and its block hash, the ledger state root (with `core-ledger-state`), the
configuration history, the applied migrations with their checksums, and the PostgreSQL, UmbraDB and tool versions. Use
a backup to move an indexer, or to start a new one mid-chain without syncing from genesis. To check that two databases
agree, compare their digests and contents hashes (`/status`), not their files. Every backup file is created owner-only
(`0600`); UmbraDB neither encrypts nor signs it, so storing, moving and encrypting backups is the operator's.

**Taking one.**

```sh
npx umbradb backup --out preview-10000.backup [--config umbradb.config.ts]
```

```text
umbradb backup: wrote …/preview-10000.backup: height 10000, pglite-tools 18.6
```

- **PostgreSQL:** runs PostgreSQL 18's `pg_dump` (on `PATH`, or `UMBRADB_PG_DUMP=/path/to/pg_dump`) beside the running
  indexer, in one snapshot. Without it: `backup-tools-missing`, naming what to install.
- **PGlite:** needs `npm install @electric-sql/pglite-tools@0.4.10`. A PGlite directory opens in one process at a time,
  so the command refuses with `writer-lock-held` while the indexer runs on it.
- **From a running process:** set `backupOnSignal: "<file>"` in the `core` entry and send `kill -USR2 <pid>`: the
  process writes a backup at its next pause between heights, then continues. This is how to back up a running PGlite
  indexer from a shell.
- **At the core's stop:** set `backupAtStop: "<file>"`; the process writes the backup right after its `stop` height
  commits, and keeps serving that height.
- **A private process's database** is not backed up without the development opt-in (`private-backup-refused`).

**Restoring one.**

```sh
npx umbradb restore preview-10000.backup [--config umbradb.config.ts]
```

```text
umbradb restore: restored …/preview-10000.backup: height 10000; the database resumes from 10001
```

**Restore only backups you wrote, or trust.** A restore runs the file's SQL with the writer's rights — the database
login's — before its checks after loading can refuse it. The checks catch a damaged backup or one from another chain;
they do not make a hostile file safe. The [threat model](docs/THREAT_MODEL.md#backups-and-restore) says what such a
file can do.

The target must be empty: a new PostgreSQL database, or a PGlite directory with no database in it. The configuration
must be the one the backup's indexer ran with, up to the backup's height (later revisions are allowed), unless it
names a history file ([Recorded history](#recorded-history)), and its build must carry the versions and migrations the
backup's database used. The command reads the configuration's node, and
refuses, leaving the target as it was, with:

| Code | Why |
|---|---|
| `restore-target-not-empty` | The target holds a schema, or anything in `public` |
| `backup-format-unknown` | Not a format-1 backup, or it holds SQL a restore does not run |
| `backup-history-mismatch` | The configuration's S or history up to the backup's height differs from the backup's |
| `backup-build-mismatch` | The build lacks an entry's version or a migration the backup applied |
| `backup-genesis-mismatch` | The node serves another chain |
| `backup-block-not-finalized` | The node has not finalized the backup's block, or finalized another at its height |
| `backup-root-mismatch` | With `core-ledger-state`, the restored ledger state root is not the node's |

The first six are checked before loading; the last one after, inside the restore's one transaction, which then rolls
back. An interrupted restore leaves the target empty. Then `umbradb run` with the same configuration resumes from the
backup's height + 1. A private process's backup is restored the same way with the private configuration, checked
against its public database instead of a node ([operator guide](docs/operator-guide.md#restoring-a-backup)).

### Recorded history

A database records every revision it ran, and its configuration must normally list them all, with their versions and
data. A configuration can instead name a history file and list only what it runs now:

```ts
export default defineConfig({
  history: "./umbradb.history.json", // relative to this file
  entries: [coreEntry({ start: 0, config: { network: "preview", node: "wss://…", database } }), …],
});
```

- **`umbradb restore`** writes the backup's history there once the restore commits. It refuses
  (`backup-history-mismatch`) when a file there holds another history, unless given `--overwrite-history`.
- **`umbradb history export`** writes the database's own history there. Stop the process first, then export and
  start the new build.
- **At startup**, every revision up to the file's height comes from the file. Each entry of the configuration then
  continues the recorded revision when its version and data are the same, and otherwise starts at the height after
  the file's. A recorded module the configuration no longer lists stops at that height. Entries starting above it are
  kept as written.

## Admin endpoints and process states

The admin endpoints listen on `listen.admin` (default `0.0.0.0:8081`: set `127.0.0.1:8081` to keep them local). They
run in a worker thread of their own, so they answer while a block holds the database.

- `GET /health/live`: 200 while the process's main loop ticks within `livenessTimeoutMs`, in every state; 503 when
  it is stuck.
- `GET /health/ready`: 200 when the process should get traffic: `syncing` or `following` within `readinessLag` (if
  set), or `stopped`; 503 otherwise.
- `GET /status`: the state, conditions, cursor, node head and lag; the `reason` of a refusal or halt (its code,
  height, module and point); the node, with the calls the process sent it per method since it started
  (`node.calls`: calls, tries, frames and failed calls by code, for measuring a provider's request quota, and
  `node.batches`: the request frames sent and whether the node refused a batch); every module
  with its tables' digests; the ledger (`ledger.lastRootMatch`: the last height whose ledger state root matched the
  node's, `ledgerRootInterval`); the private instances.
- `GET /config`: the configuration as validated (secrets `[redacted]`), its history, every module's declaration
  without its callbacks, the chain, the ledger table, the database, and how each surface is served (`network`:
  `listening`, `connecting`, `mounted`, `channels`, `connect` or `none`).

A process is in one state at a time:

- `starting`: startup (the checks, the migrations, `on-start-db`, `on-start-api`). Wait; a `waiting-for-node`
  condition says what it waits for.
- `refused`: startup refused; the process stays up and live. Read `reason` and the log, fix the cause, restart.
- `syncing`: processing, the lag above `followingThreshold` (3). Wait.
- `following`: processing, the lag at or below it.
- `stopped`: at the core's `stop`, or before an upgrade boundary; it serves reads at its height. Raise or remove
  `stop`, or deploy the build that an `upgrade-required` condition asks for.
- `halted`: a callback or a check failed, and nothing of that height was stored; the API serves the last committed
  height. Read `reason` and the log, fix the cause, restart.
- `stopping`: after SIGTERM or SIGINT, the height in progress finishes. The log names that height when the stop
  begins, and once processing has ended, the last height the process saw committed; a restart resumes after the cursor
  the database stored. A second signal ends the process at once.

A configuration that cannot be loaded or fails its schemas is no state: `umbradb run` logs every finding with its path
and exits 1 at once, without opening the admin listener.

| Condition | Meaning |
|---|---|
| `waiting-for-node` | Startup waits for the node's finalized head to reach S (a new database) or the cursor |
| `node-retrying` | The node is unreachable; retried with back-off up to `backoffCeilingMs`, never a failure |
| `database-retrying` | The database connection was lost; retried |
| `finality-stall` | `tipCap` best blocks are queued and none is finalized: the node's finality has stalled |
| `slow-block` | The height in progress has run longer than `slowBlockMs`; names the point and module |
| `upgrade-required` | The next height's revision needs a module version this build lacks; it stops before it |
| `waiting-for-lockstep` | The core waits for a lockstep private instance to commit the height |
| `paused` | The loop is paused between two heights, by a host program or for a backup on SIGUSR2 |

## Module API and its headers

The module API listens on `listen.api` (none unless set): HTTP, and WebSocket subscriptions to topics on the same
port. Its routes and topics are the modules' own (routes registered in `on-start-api`, topics declared and emitted to
from `on-db-write`); UmbraDB adds none. A request reads
the latest committed height.

Headers UmbraDB adds to every answer:

- `X-Umbra-Version`: the build's version.
- `X-Umbra-Config-Hash`: the hash of the process's configuration data. It changes only when the process restarts with
  other configuration data, and holds no secret.
- With `apiCorsOrigins` set, on the listener: `Vary: Origin`, and to a request from an allowed origin
  `Access-Control-Allow-Origin` and `Access-Control-Expose-Headers`; a preflight from an allowed origin is answered 204
  ([operator guide](docs/operator-guide.md#web-pages-on-another-origin-apicorsorigins)).

Headers a route's own answers carry (`api.route`: its output, a `RouteError`, a refused input), and that a raw HTTP
handler writes with the helpers (`answerChainData`, `chainDataHeaders`; `withViewExtensions` puts the same in a
GraphQL response's `extensions`):

- `X-Umbra-View`: `finalized`, the only view of this version.
- `X-Umbra-Height` and `X-Umbra-Hash`: the committed height the request read, and its block hash.

```text
$ curl -i http://127.0.0.1:18080/stats-module/latest
HTTP/1.1 200 OK
X-Umbra-View: finalized
X-Umbra-Height: 10000
X-Umbra-Hash: 0xc624be4b97369a7ae10c73dd6f1fa8e3f7981aa2a0a289300afebe2db4284c1b
X-Umbra-Version: 0.10.0
X-Umbra-Config-Hash: 0xbe1cfe852fbf5c1ca04b855da86b697bf9d5bba861330d83f9e1834d7a7d12f7
{"height":"10000","hash":"0xc624…","block_time":"2026-07-17T08:06:48.001Z","tx_count":0,"total_tx":"290",…}
```

UmbraDB's own errors are `{ "error": { "code", "message" } }`: 400 `invalid-request`, 404 `not-found`, 405
`method-not-allowed`, 413 `request-too-large` (over 1 MiB, or over a binary query route's own limit), 500
`internal-error` (a handler that threw), 503 `no-committed-height` (before the first block commits), 504
`query-timeout`.

Subscriptions are JSON messages over WebSocket, on any path. Once subscribed, a connection gets one frame per committed
height, starting after the height the acknowledgement names, with every module's messages for its topics (none in an
empty one; `"topics":[]` follows the heights alone), until an unsubscribe leaves it no topic. It is live only: a client
that misses heights reads routes to catch up.

```text
→ {"type":"subscribe","topics":["stats-module.blocks"]}
← {"type":"subscribed","topics":["stats-module.blocks"],"height":"251"}
← {"type":"height","height":"252","hash":"0xd445…","messages":[{"topic":"stats-module.blocks","value":{"height":"252","hash":"0xd445…","tx_count":0,"failed_count":0,"total_tx":"59"}}]}
→ {"type":"unsubscribe","topics":["stats-module.blocks"]}
← {"type":"unsubscribed","topics":[]}
```

A topic may declare the fields of its message a subscriber may filter by. The module emits as for any topic, and a
subscriber that gives values for a field gets only the messages whose field shares one of them. The example module's
second topic counts a block's transactions by outcome, one message per outcome:

```ts
const OUTCOMES = ["success", "partial", "failure"] as const;
const outcomesTopic = defineTopic("outcomes", z.strictObject({ height: uintText(64), outcome: z.enum(OUTCOMES), count: z.int() }), {
  filter: { outcome: { optional: true } },   // a field of the message; a filter value has the field's type
  indexBy: "outcome",                        // the field UmbraDB looks subscriptions up by
});

// In on-db-write, with no filtering code:
topics.emit(outcomesTopic, { height: block.height, outcome, count });
```

A subscriber gives `topics` as an object from a topic's id to its filter; the list above is the same as `{}` for each
id. This one follows the failed transactions only, so a height without any sends it an empty frame:

```text
→ {"type":"subscribe","topics":{"stats-module.outcomes":{"outcome":["failure"]}}}
← {"type":"subscribed","topics":["stats-module.outcomes"],"height":"251"}
← {"type":"height","height":"252","hash":"0xd445…","messages":[{"topic":"stats-module.outcomes","value":{"height":"252","outcome":"failure","count":1}}]}
← {"type":"height","height":"253","hash":"0x91c0…","messages":[]}
```

A subscribe sets a topic's whole filter, replacing the one the connection held. The module guide's §7 has the rules.

## UmbraDB node architecture

A process reads the Midnight node on two paths. Best blocks, not yet final, are worked on early and never stored.
Each finalized height is processed in one database transaction, then the loop goes back to the node for the next.
Module callbacks (`on-*`) run at fixed points on these paths:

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

[UmbraDB node architecture](docs/node-architecture.md) explains each step: the best-block queue and rollbacks, the
prefetch, the block transaction, failures, and private processes.

## Modules, briefly

A module is one `defineModule({ … })` declaration in TypeScript:

- `id` and `version`; the id is also its database schema (`-` becomes `_`) and role.
- `requires` and `provides`: the named items it reads and offers (a block's parsed transactions, a table, a process
  value). Startup orders the modules by them, and refuses a missing provider or a cycle before any block.
- `migrations`: the SQL of its tables, run once each and checksummed. Tables follow a deterministic subset of
  PostgreSQL (a primary key, no floats, no `now()` defaults), so every machine holds the same rows.
- `configSchema`: its settings, a zod object, each field `data`, `operational` or `secret`.
- `points`: its callbacks. At startup `on-start-db` and `on-start-api`; for each finalized height `on-fetch`,
  `on-parse`, `on-compute`, `on-db-write` and `on-settle` (both inside the block's transaction), then
  `on-after-db-write` (after the commit).
  A callback that throws halts processing, and nothing of that height is stored.

Modules are trusted code: database roles stop one from writing another's tables by mistake, and nothing more.

UmbraDB's core modules provide the chain data; each runs only where the configuration has an entry for it:

| Core module | Stores |
|---|---|
| `core-chain-events` | Each block's chain events: pallet, name, fields |
| `core-block-parsed` | Each block's transactions: hash, kind, size, segments |
| `core-tx-results` | Each transaction's outcome: success, partial or failure |
| `core-ledger-state` | The ledger state per height; checks the state root every block |
| `core-contract-states` | Contract state keys per height |
| `core-contract-logs-full`, `core-contract-logs-fast` | Contract logs; the fast one is for development |

The blocks table (`core_block_commit.blocks`) and the digests are always there. To build a module, read the
[module guide](docs/module-guide.md).

## Example: loading `stats-module`

`stats-module` stores one row per height (the block's hash, how many transactions it carried, how many failed, and a
running total) and serves the rows over HTTP, and publishes each new row to a topic. Its code is in
[`examples/stats-module/`](examples/stats-module/), with `stats-module.ts`, `umbradb.config.ts`, `run.sh` and `try.sh`;
the [module guide](docs/module-guide.md) walks through it. It imports from `"umbradb"`:

```ts
import { z } from "zod";
import { defineModule, defineRoute, hexBytes, type ParsedTransaction, RouteError, uintText } from "umbradb";

export const statsModule = defineModule({
  id: "stats-module", // its schema is stats_module
  version: "1.0.0",
  side: "public",
  requires: ["blocks", "block-parsed", "tx-results"],
  // …provides, startsMidChain, configSchema, migrations, points: see the file
});
```

Its configuration loads it in two places: the `modules` export puts it in the build, and its entry runs it from a
height with its settings. It needs `block-parsed` and `tx-results`, so the configuration enables `core-block-parsed`
and `core-tx-results`, and `core-chain-events`, which both require:

```ts
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, CORE_TX_RESULTS, coreEntry, defineConfig } from "umbradb";
import { statsModule } from "./stats-module.ts";

export const modules = [statsModule];

export default defineConfig({
  entries: [
    coreEntry({
      start: 0,
      config: {
        network: "preview",
        node: "wss://rpc.preview.midnight.network",
        database: { kind: "pglite", path: "data/preview" },
        listen: { api: "127.0.0.1:18080", admin: "127.0.0.1:18081" },
        developmentOptIn: true,
      },
    }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    CORE_TX_RESULTS.entry({ start: 0, config: {} }),
    statsModule.entry({ start: 0, config: { countSystem: true, recentLimit: 5 } }),
  ],
});
```

From the repository, after `npm ci && npm run build`:

```sh
cd examples/stats-module
./run.sh check                                         # umbradb config check umbradb.config.ts
./run.sh                                               # umbradb run
curl -i http://127.0.0.1:18080/stats-module/latest     # from a second terminal; ./try.sh sends more
```

The first rows take several seconds (about 8 on a Mac 250 ms from the node), most of it waiting for the node: startup
checks the chain and subscribes to it, then the first fetch reads block 0 (300 KB) and the runtime's metadata; meanwhile
`/status` shows `starting`, then `syncing` with `cursor` null.

Its routes: `GET /stats-module/latest`, `GET /stats-module/blocks/:height`, `GET /stats-module/recent?limit=N`, and the
topics `stats-module.blocks` and `stats-module.outcomes` (the second with a filter by `outcome`). `/recent` lists only blocks with transactions
(`tx_count > 0`), newest first, so its heights can lag `/latest` by the empty blocks between. At height 10,000 of
preview:

```text
$ curl http://127.0.0.1:18080/stats-module/recent?limit=2
{"blocks":[{"height":"9998","hash":"0x1a8c…","block_time":"2026-07-17T08:06:36Z","tx_count":1,"total_tx":"290",…},
           {"height":"9997","hash":"0x4580…","block_time":"2026-07-17T08:06:30Z","tx_count":1,"total_tx":"289",…}]}

$ curl http://127.0.0.1:18080/stats-module/blocks/abc
{"error":{"code":"invalid-request","message":"input/height: expected an integer from 0 to 2^64 - 1, as digits in a string or as a JSON number"}}
```

`countSystem` is a `data` setting: changing it in the entry from 0 after the process ran is refused (with the process
stopped, `umbradb config check umbradb.config.ts --database` reports `changes-past`). Add a revision from a future
height instead: `statsModule.entry({ start: 10001, config: { countSystem: false } })`.

## Private processes, briefly

A private process runs `side: "private"` modules apart from the public one: another `umbradb run`, with its own
database. It never talks to the node: it takes each height from the public database once the public process has
committed it. The public database stays shareable; what the private modules derive stays in the private database.
UmbraDB takes no keys itself: a private module takes them through its `secret` settings or its own API.

Its `core` entry has an `instanceId` and no `node`, and reaches the public data directly (`publicDatabase`, a
PostgreSQL database's parts), through the public process's link (`privateLink`, the public `listen.privateLink`), or
both:

```ts
coreEntry({
  start: 0, // not below the public process's S
  config: {
    network: "preview",
    instanceId: "wallet-a",
    database: { kind: "postgres", host: "db.internal", user: "wallet_a", password: "…", name: "umbradb_wallet_a" },
    publicDatabase: { kind: "postgres", host: "db.internal", user: "reader", password: "…", name: "umbradb" },
    privateLink: "127.0.0.1:9100",
    listen: { api: "127.0.0.1:18180", admin: "127.0.0.1:18181" },
  },
}),
```

- **Binding.** A private database is bound to the public database it first started against
  (`private-binding-mismatch` for another).
- **Lockstep.** A module that reads mutable public tables declares `needsLockstep: true`. Its instance must be listed
  in the public `core` entry's `lockstepInstances` and connect through `privateLink`; the public process then waits
  for it at each height (`waiting-for-lockstep`), and an instance that falls behind halts with `lockstep-behind`.
  Other instances run independently, as far behind as they need.
- **Reads only.** The public process runs a private process's reads on its `transportReader` login, which may only
  read, and refuses any statement that is not one read (`read-refused`).
- **The public configuration hash.** Every module API answer and every message the public process sends on the
  transport carries its configuration hash, and a private process keeps the one it accepted. When the public process
  restarts with other configuration data, a private process halts with `public-config-changed`, and each later start
  stops the same way, naming the new hash; check that the public side still provides what the private modules read,
  then start it once with `umbradb run --update-hash=<hash>`.

## Project status, development and links

**Status.** Pre-1.0: version `0.10.0`. Under SemVer a `0.y.z` release makes no compatibility promise.

**Operating.** The [operator guide](docs/operator-guide.md) covers running UmbraDB.

**Private sync clients.** The [client documents](docs/private-sync/README.md) of `mod-shielded` and `mod-dust` tell a
wallet developer how to build a client from them and their test vectors alone.

**Security.** Read the [threat model](docs/THREAT_MODEL.md) and the [security policy](SECURITY.md) before deploying:
modules and configuration files are trusted code, the node is trusted for what it says is finalized, and a restore
runs its file's SQL. Report vulnerabilities through GitHub's private vulnerability reporting, not public issues.

**Building.** [Building from source](docs/building-from-source.md) covers the build, packing your own tarball, and
running from a clone.

**Tests.**

```sh
npm test                    # vitest
npm run test:conformance    # the required gate: every suite with coverage floors, and every required test run
```

The PostgreSQL suites run PostgreSQL 18 in Docker (Testcontainers); the browser suites drive the machine's Chrome
headless (`UMBRADB_CHROME` names another).

Recorded tapes: [releases](https://github.com/midnight-experiments/umbradb-tapes/releases) ·
[v0.10.0-rc.1](https://github.com/midnight-experiments/umbradb-tapes/releases/tag/v0.10.0-rc.1) ·
[v0.10.0-tapes-2026-11-09](https://github.com/midnight-experiments/umbradb-tapes/releases/tag/v0.10.0-tapes-2026-11-09) (the runtime 2.1 delayed upgrades).
Download the tape assets into a directory and set `UMBRADB_TAPES` to it. Rename or symlink the release asset
`devnet-0-235-v8-v9.tape.jsonl` to `devnet-v8-v9-0-235.tape.jsonl`, the name in `test/tape/real/manifest.json`; the
bytes are identical. A test checks each tape's size and SHA-256, and is skipped with a named reason when the tape is
absent.

- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md)
- Issues: [github.com/midnightntwrk/umbradb/issues](https://github.com/midnightntwrk/umbradb/issues).
- License: Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).

**Breaking change from 0.9.5.** See the [CHANGELOG](CHANGELOG.md).
