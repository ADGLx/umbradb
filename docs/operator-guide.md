# UmbraDB operator guide

For the operator who runs an UmbraDB indexer: the commands it ships and what each needs on the machine.

## The `umbradb` command

- `umbradb run [--config <file>]`: runs the process of the configuration until SIGTERM or SIGINT, which let the height
  in progress finish.
- `umbradb config check <file> [--database]`: type-checks and validates the file without starting anything; with
  `--database`, also checks it against the configuration history of the database the file names, read-only.
- `umbradb backup --out <file> [--config <file>]`: writes a backup of the configuration's database.
- `umbradb restore <file> [--config <file>] [--overwrite-history]`: restores a backup into the configuration's
  database, which must be empty.
- `umbradb history export [--out <file>] [--config <file>]`: writes the database's recorded history to the
  configuration's history file ([Recorded history](#recorded-history)).
- `umbradb --help`: the usage.

`--config` defaults to `umbradb.config.ts` in the working directory: [Configuring UmbraDB](configuration.md) describes
that file. In a project that installed the package, run the command as `npx umbradb`.

| Exit | `run` | `config check` | `backup` | `restore` |
|---|---|---|---|---|
| 0 | Stopped by a signal | Every check passed | Written | Committed |
| 1 | Startup refused, or processing halted | A finding, or the check could not finish | Refused | Refused |
| 2 | Wrong argument | Wrong argument | Wrong argument | Wrong argument |

`run` exits 1 at once, without a signal, when the configuration cannot be loaded or fails its schemas, or when
`UMBRADB_TRACE` names a file it cannot open. A refused backup writes no file, and a refused restore commits nothing.
No command or an unknown one prints the usage and exits 2; 3 is kept for a command a build does not provide.

`UMBRADB_TRACE` and `UMBRADB_TRACE_STEPS` in `umbradb run`'s environment write a
[block trace](#measuring-a-sync-the-block-trace).

## The database

The `core` entry's `database` names where the indexer keeps its data, as parts, never a connection string
: a URL such as `postgres://…` or a `pglite:` text is refused, with its path, before anything
opens.

```ts
// PostgreSQL
database: { kind: "postgres", host: "db.internal", port: 5432, user: "umbradb", password: "…", name: "indexer" },
// PGlite in a directory, under the development opt-in (developmentOptIn: true)
database: { kind: "pglite", path: "data/preview" },
// PGlite in memory, under the development opt-in: the database lives inside its process only
database: { kind: "pglite", memory: true },
```

- `port` is 5432 unless given. `password` may be left out: the PostgreSQL driver then takes `PGPASSWORD` from the
  process's environment, as libpq does.
- A `host` starting with `/` is a Unix socket directory: the process connects to `<host>/.s.PGSQL.<port>`.
- A PGlite `path` is a directory, a relative one read from the process's working directory (a host program's
  `startUmbraDB` reads it from its `cwd`).
- Only `password` is secret: `/config` shows it as `[redacted]`, and every log line and error hides it wherever it
  appears. So choose one that is no word of the logs: `umbradb` would be hidden in their file paths too. The host, port,
  user, name, `ssl` and a PGlite `path` are shown in `/config` and in the log, so a mistyped host or directory can be
  seen.

### TLS to PostgreSQL: `ssl`

`ssl` says how the connection to PostgreSQL is protected:

- `disable`: no TLS.
- `require`: TLS, the server's certificate not checked. The traffic is encrypted, but a machine that can intercept it
  can pose as the server.
- `verify-full`: TLS, the certificate checked against Node.js's built-in trust roots and the host name checked against
  the certificate.

Without `ssl`, the default is `disable` for a host that never leaves the machine — `localhost`, `127.0.0.1`, `::1`, or
a socket directory — and `require` for every other host. A port forwarded to `localhost` therefore runs in clear by
default; write `ssl: "require"` or `ssl: "verify-full"` for it.

`verify-full` takes no setting for another certificate authority: it checks against Node.js's built-in roots only. A
server whose certificate comes from a private CA (common for self-hosted and some managed PostgreSQL) cannot be
verified this way; use `require` for it, or give the server a certificate from a public CA. Node.js reads extra roots
from `NODE_EXTRA_CA_CERTS` at its start, which is the process's own trust configuration, not UmbraDB's.

`umbradb backup` hands the same parts to `pg_dump` in libpq's environment (`PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`,
`PGPASSWORD`, `PGSSLMODE`); for `verify-full` it adds `PGSSLROOTCERT=system`, which makes libpq check against the
operating system's trust store, the closest libpq has to Node.js's roots.

### A PGlite directory that does not exist

A PGlite directory that does not exist yet is created, with any missing parent directory, by what writes the database:
`umbradb run` (and a host program's process) and `umbradb restore` into its target. Each says
so, naming the path as configured: the process logs, and the restore prints,

```text
created a new PGlite data directory data/preview (and 1 missing parent directory)
```

In a new checkout, `path: "data/preview"` creates `data/` and `data/preview` at the first `umbradb run`; a mistyped
path creates a new, empty database instead of failing, and that line names it. What only reads creates nothing:
`umbradb config check --database` checks a missing directory as a new database, and `umbradb backup` refuses one
(`no-committed-height`). Beside the directory the process keeps its writer lock, `<directory>.lock.sqlite`:
one process at a time opens a PGlite directory.

### Checking a configuration against its database

`umbradb config check <file> --database` reads the configuration history of the database the file's `core` entry
configures, read-only, and checks the file against it. The flag takes no value: to check against another
database, write a file that names it. On PostgreSQL the check uses one read connection and takes no writer lock, so it
runs beside the process that writes the database; on PGlite it needs the file's development opt-in and the
directory's lock, so it cannot run while a process has the directory open. A PGlite database in memory cannot be read
from outside its process, and the check says so.

## Admin endpoints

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
  node's, `ledgerRootInterval`).
- `GET /config`: the configuration as validated (secrets `[redacted]`), its history, every module's declaration
  without its callbacks, the chain, the ledger table, the database, and how each surface is served (`network`:
  `listening`, `connecting`, `mounted`, `channels`, `connect` or `none`).

## Process states and conditions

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
| `paused` | The loop is paused between two heights, by a host program or for a backup on SIGUSR2 |

## The node on `/status`

On the core, `/status` (the admin endpoints on `listen.admin`) shows in `node` what the process knows of its node
. Heights are decimal text:

- `finalizedHead`: the node's latest finalized head the process holds, from its subscription to the node's finalized
  heads, read without asking the node. It rises as the node finalizes, also while the process is still working through
  the heights up to an earlier head. `/status`'s `head` is the same height, and its `lag` is computed from it.
- `bestHead`: the best head the node announced last, the height of its latest new-heads notification (lower than an
  earlier one after the node switched to another branch); null until the node announced one.
- `connection`: the state of the process's one connection to the node. `connecting` before it first connected,
  `connected` while it is open, `retrying` from a failed or lost connection until the next one opens, `closed` once
  the process closed it (a stop, a refused start). Null only for the moment before the process makes its client.
- `retries`: how many times the node has failed in the retry now under way (the condition `node-retrying`); 0 when
  none is.
- `queueDepth`: how many best blocks above the finalized head are queued, fetched and parsed ahead of finality
; 0 during startup and while the process catches up, when it queues none.
- `tipCap`: the most best blocks the queue holds (the `core` entry's `tipCap`).
- `finalityStall`: whether the queue is full, so that new best blocks wait for finality (the condition
  `finality-stall`).
- `calls`: what the process asked of the node since it started, per method, for measuring a request budget (a
  provider's daily quota). Each method the process used has `calls` (the calls made, each counted once however often it
  was tried; a subscription is a call, and so is each one made again after a reconnect; a notification is not),
  `attempts` (the tries sent, retries included; a try that found no connection sent nothing and is not one), `frames`
  (the request frames that carried those tries: one per try sent alone; a JSON-RPC batch frame counts once under each
  method it carries, so the frames of the methods add up to more than the frames sent) and `failures` (the
  calls that ended without an answer after any retries, by code: `node-unreachable`, `node-error`, `node-requirement`,
  `handle-closed`, `aborted` for a call the process itself ended, such as a prefetched root at a stop, and `other`). A
  method never used is absent, and so is a failure code with none. The counts start from 0 each time the process
  starts. Null only for the moment before the process makes its client. A provider that bills per request counts the
  attempts; the requests per block are `attempts` over the heights committed. A provider that bills a batch as one
  request counts the frames (`batches.frames`).
- `batches`: the node client's request frames and batches (`nodeBatchBlocks`, see [Batches](#batches)): `frames`, the
  request frames sent since the process started, a batch frame once whatever it carried; and `refused`, whether the
  node refused a batch on the current connection, so that its calls go one per frame until the next connection. Null
  only for the moment before the process makes its client.

What a finalized height asks of the node: `chain_getBlockHash` and `chain_getBlock`, and `state_getStorage` (its
`System::Events`) with `core-chain-events`. While the process follows the head (the head within `prefetchWindow` of
the cursor), the finalized hashes come from the finalized-heads notifications, each naming its block and its parent,
and from the queued best blocks' parent links, so `chain_getBlockHash` is asked only for a height none of them names
(after a jump in finality, or a reconnect); a best block that finalizes is not fetched again. Following the tip with
`core-chain-events` thus costs about 2 calls per block (`chain_getBlock` and `state_getStorage`), sent in one request
frame with `nodeBatchBlocks` above 1 ([Batches](#batches)). Nothing is asked for
a height above the core's `stop` (or the height before an upgrade boundary) the process will not process. With `core-ledger-state`, `midnight_ledgerStateRoot` is asked only at the
heights whose root it compares (see [The ledger root check](#the-ledger-root-check)): at the default interval, 17 of
the 10,001 heights of a sync from genesis to 10,000. The runtime that built a block is named in its header (its `MNSV` digest),
so `state_getRuntimeVersion` is asked only at the first block of each runtime version the process sees (twice at a
delayed upgrade's first block: its parent's state, then its own) and `state_getMetadata` once per runtime; the later
blocks of a version are decoded with its cached metadata. A block whose extrinsics or events do not decode with that
metadata is checked against the node in full before the error is reported, so a block that was not built by the runtime
its header names still halts with `metadata-mismatch`.

A runtime upgrade may change a chain event's fields. Storing events never halts: `core-chain-events` stores an event of
a shape it does not know in `core_chain_events.other_events`. A module that reads the event's fields halts the block,
with nothing of it stored, with `chain-event-shape`: `core-block-parsed` for `Midnight::TxApplied`, `TxPartialSuccess`
and `MidnightSystem::SystemTransactionApplied`, `core-ledger-state` for `Midnight::ContractMaintain` (whose contract
address must carry the `[v2]` tag). Its details hold the height, the event's index and its `Pallet::Name`. A build that
knows the new shape is needed; restarting the same build halts at the same block.

The process publishes what `/status` shows at least once a second, and at once when the connection's state changes.

### Batches

The node client sends the calls the process makes at the same time (in one turn of its event loop) as one JSON-RPC
batch frame: an array of requests, which the node answers with an array of answers. The `core` entry's
`nodeBatchBlocks` (8 by default) sets how many prefetched blocks' calls share a frame. During a catch-up the prefetch
begins heights in groups of `nodeBatchBlocks`, asks their hashes together, and then asks each block together with its
`System::Events` (with `core-chain-events`) and, at a height whose root is compared, its ledger root; a batch holds at
most 4 × `nodeBatchBlocks` calls. The prefetch prepares `nodeBatchBlocks` heights at a time, or 8 when that is more, so
below 8 its eight heights still share frames. At the tip a block's block and events go in one frame. The calls are
exactly those of single frames; only the frames change. Measured on the mainnet tape 1,780,001–1,790,000 (a catch-up,
`core-chain-events` on): 30,007 calls in 30,007 frames with `nodeBatchBlocks: 1`, in about 3,300 frames (0.33 per
block) at 8, and in about 1,700 (0.17 per block) at 16; following a simulated tip, 2,012 calls in 1,012 frames over
1,001 blocks.

Each call keeps its own id, timeout, retries and `retry: false`: one call's error, or its missing answer, fails only
that call, which is retried alone as a single call would be. A node that does not take batches answers one with a
JSON-RPC error whose id is null (`-32600 Invalid Request`, or another code, such as a response over the node's size
limit), or not at all. The client takes either as a refusal (an error with a null id while a batch waits for its
answers, or a call's timeout in a batch none of whose calls was answered), sends every call of that connection alone
from then on, and sends the refused batch's calls again, each alone, after the retry's back-off. The first refusal is
logged once (`node refused a JSON-RPC batch …`) and `/status` shows `node.batches.refused` while that connection lasts;
the next connection tries batches again. `nodeBatchBlocks: 1` sends every call in a frame of its own, as before the
setting existed. A process recorded through the tape tools' recorder (`npx tsx tools/tape/main.ts record`) needs
`nodeBatchBlocks: 1`: the recorder takes single frames only.

## The ledger root check

`core-ledger-state` replays every block into the ledger state and stores the state's root at every height. It compares
that root with the node's (`midnight_ledgerStateRoot`) only at some heights, set by the `core` entry's
`ledgerRootInterval` (600 by default, about an hour of blocks):

- block 0, always (its root also decides how the genesis state is applied);
- every height that is a multiple of `ledgerRootInterval`;
- the first height of each run of processing: the process's start, and the height processed again after any retry, so
  a restart never lengthens the unchecked gap;
- the first block of each ledger-version change (the v8 → v9 conversion block) and of each runtime version change.

A backup restore compares the backup's root with the node's whatever the interval (`backup-root-mismatch`).
`ledgerRootInterval: 1` compares every height, as before the setting existed.

A root that differs halts the process with `root-mismatch` before that height is stored. Its details hold the height,
the block's hash, both roots, and `lastMatchedHeight`: the last height whose root matched the node's in this process
(null when the first check after a start failed; the earlier run's `/status` showed its last match). A replay that
differs from the node from some height d on is found at the next checked height, up to `ledgerRootInterval` − 1 blocks
later, and the blocks from d to the height before the halt are already stored, with ledger data that may be wrong. The
process does not rewind them: restore a backup taken at or below `lastMatchedHeight`, then start again. So keep backups
(`backupOnSignal`, `backupAtStop`) at least as often as the interval.

`/status`'s `ledger` shows `{ "lastRootMatch": "<height>" }`, the last height whose root matched in this process; it is
null before the first check passes, and without `core-ledger-state`.

## The ledger worker's memory

The ledger runs in a worker thread, which holds three kinds of ledger nodes. The database holds every node, so none of
this memory is needed to keep the data.

| What it holds | Bounded by |
|---|---|
| The nodes of the state the blocks use, unpacked in the ledger package's WebAssembly memory | A reset after each block whose height is a multiple of 10: the worker frees them and starts again from the state's key |
| The stored bytes of the nodes used last | The `core` entry's `ledgerNodeCacheBytes`, 192 MiB by default; resets leave it. 0 keeps none |
| The key of each contract's shielded state | The 16,384 used last |

- **After a restart** the worker loads the state of the last multiple of 10 and applies the blocks after it again, at
  most nine, so it holds the same nodes as a process that never stopped. It asks the node for those blocks and writes
  nothing. A block whose state differs from the stored one halts the start. The same happens when the worker thread is
  replaced.
- **For that** the states since the last multiple of 10 stay stored, whatever `retainStates` says.
- **On a small host** set `ledgerNodeCacheBytes` lower. The cost is more database reads per block. The setting is
  operational: change it at any restart.
- **Each node has one stored form**, decided by its size: up to 1,024 bytes it is inside its parent's row, above that it
  is a row of its own. Every block's nodes are checked against this before they are written; one in the other form
  halts the block (`ledger-refcount-invalid`, reason `node-form`). So two databases of one chain and configuration hold
  the same rows at each multiple of 10, however often either process was restarted.

## A paused loop on `/status`

The loop that processes finalized blocks can be paused between two heights: by a host program through its handle's
`pause()` until `resume()`, or by a backup on SIGUSR2 (below) until that backup is written. While it is paused,
`/status` lists the condition `paused`:

```json
{ "code": "paused", "since": "2026-10-28T09:15:02.5Z", "by": "pause" }
```

- `since`: when the loop paused, as RFC 3339 text in UTC. It stays the same for as long as the loop stays paused.
- `by`: `pause` while a host program's `pause()` holds the loop — it goes on only after `resume()` —, else `signal`
  while only a backup on SIGUSR2 does; it goes on once the backup is written.

The condition is gone as soon as the loop may run again, and is published at once when it appears or goes. It does
not change readiness itself: `/health/ready` answers as for an unpaused process with the same lag. A paused loop
processes nothing, but on the core `head` is the node's finalized head as the process holds it, so while the chain
moves on the lag grows: with `readinessLag` set, a long pause takes the core out of traffic once the lag exceeds it;
without it, the core stays ready on data that grows stale. Watch for `paused` with an old `since` if a host program
pauses the loop for long.

## Token metadata (MIP-0018): `token-metadata` and `token-metadata-api`

The package ships two public modules for MIP-0018 token metadata: `token-metadata` creates, fills and guards its
tables (schema `token_metadata`), and `token-metadata-api` serves them on the module API (`listen.api`; its one route,
`GET /token-metadata/tokens`, is in [token-metadata-api.md](token-metadata-api.md)). Run the indexer alone to keep the tables for your own reads, or
both to serve the tokens route. The configuration file imports `TOKEN_METADATA` (and `TOKEN_METADATA_API`) from `umbradb`, lists
them in its `modules` export, and adds their entries with the core modules the indexer needs:
`core-contract-logs`, which needs `core-block-parsed` (and so `core-chain-events`):

```ts
export const modules = [TOKEN_METADATA, TOKEN_METADATA_API];
// in `entries`, each from the same start:
CORE_CHAIN_EVENTS.entry({ start, config: {} }),
CORE_BLOCK_PARSED.entry({ start, config: {} }),
CORE_CONTRACT_LOGS.entry({ start, config: {} }), // with CORE_LEDGER_STATE from 0, the ledger's own logs
TOKEN_METADATA.entry({ start, config: {} }),
TOKEN_METADATA_API.entry({ start, config: {} }),
```

`umbradb config check` checks the file; a missing provider is refused when the process starts.

- **A new database starts before the first event.** On mainnet, preprod, preview and undeployed, a new
  database with `token-metadata` configured above the network's first block with contract logs (mainnet 3,346,139,
  preprod 3,348,434, preview 1,572, undeployed 0) starts there instead and backfills from the chain: the log says so
  (`the database starts at …`), and `config check` notes it. Every database started at or below that block with the
  same logs source (with or without `core-ledger-state`, below) holds the same token metadata, on any machine. The
  node must serve those blocks and the state at their parents: an archive
  node, or one that kept that state. A `custom` network is not moved.
- **The indexer starts with its database, or later when nothing was published yet.** Its state is built from every
  MIP-0018 event in the contract logs stored since the database's first block (every event with `core-ledger-state`,
  best effort without it: below). In a new database, give it the same start as the core entry. To
  add it to a database that already ran, give its entry a start above the cursor, like any added entry: at startup
  it reads the contract logs the database stored below that start, and starts when none of them is a MIP-0018 event
  it would have applied (it then holds what a run from the first block would hold). The read happens once, before
  its first block. It is refused when:
  - a stored log below its start is an event it would have applied (the log names it: log, transaction and height);
  - the database stored no contract logs for some height below its start (no logs provider was configured there);
  - without `core-ledger-state`, a log site below its start is unresolved, since that site may be an event.

  A refused startup ends with `callback-error` at `on-start-db` of `token-metadata`; the log names the cause,
  `token-metadata-start-after-database`, with both heights and which of the three it found. To serve token metadata
  from such a database, start a new one with the indexer in it. A configuration that stops the indexer and starts it
  again later (a revision's `stop` below the next one's start minus one) is refused the same way:
  `callback-error` at `on-start-db`, caused by `token-metadata-revision-gap`, naming the stop and the next start.
- **Where the logs come from.** With `core-ledger-state`, `core-contract-logs` gives every log from the ledger, but
  the database starts only at 0 or from a restored backup. Without it, it reads the transcripts and starts anywhere; a
  log it cannot read that way (a value from the contract's state, a log behind a branch) it records as an unresolved
  site, and a partly successful transaction's fallible logs it takes as failed. The indexer applies nothing for an
  unresolved site and stores nothing of it. Without `core-ledger-state` the token metadata is best effort: a fallible
  segment that applied in a partly successful transaction loses its logs with no mark, so a metadata change made
  there is missed, and the later-start check above cannot see it. Only a database with `core-ledger-state` holds every
  event. `core-ledger-state` may stop at a height while the logs continue from the transcripts (every module that
  requires its items stops with it); the logs above that height are then best effort too.
- **A database that ran `core-contract-logs-full` or `core-contract-logs-fast`.** The two are now one module,
  `core-contract-logs`. A database whose history records either is refused at startup, before any migration
  (`missing-entry`, or an unknown module id while the configuration still names it). Renaming the entry is not
  enough, nor is a history file, with which the old module's logs are left behind: delete the database and sync it
  again.
- **The API holds no state.** It requires the indexer's tables (startup refuses it without `token-metadata`), and can be
  added to a database whose indexer already ran, from a height above the cursor like any added entry.
- **What it stores and serves** is what contracts published: untrusted text and URIs. It fetches nothing.

## Unshielded outputs by address: `core-unshielded` and `mod-unshielded`

Two modules give a wallet an address's unshielded outputs. `core-unshielded`, a core module that is off by default,
stores one row per output in `core_unshielded.outputs`: inserted when the output is created, updated once when it is
spent. `mod-unshielded`, a public feature module, serves that table on the module API (`listen.api`): two routes and
one topic, in [mod-unshielded.md](mod-unshielded.md). The configuration file imports `MOD_UNSHIELDED` from `umbradb`,
lists it in its `modules` export, and adds both entries with the core modules `core-unshielded` needs:

```ts
export const modules = [MOD_UNSHIELDED];
// in `entries`, each from 0:
CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
CORE_TX_RESULTS.entry({ start: 0, config: {} }),
CORE_LEDGER_STATE.entry({ start: 0, config: {} }),
CORE_UNSHIELDED.entry({ start: 0, config: {} }),
MOD_UNSHIELDED.entry({ start: 0, config: {} }),
```

- **From height 0 only.** `core-unshielded` holds every output since the first block, so its entry starts at 0 with
  the database. A database that ran without it is synced again to have it. `mod-unshielded` holds no state: its entry
  is added to or taken from a database that has `core-unshielded` at any height.
- **Addresses follow the network.** `mod-unshielded` takes and gives unshielded addresses as Bech32m text of the
  core's `network`: `mn_addr1…` on mainnet, `mn_addr_preprod1…` on preprod, and so on. On a `custom` network its
  entry names the network, `MOD_UNSHIELDED.entry({ start: 0, config: { networkId: "dev" } })`, and the module stops
  the start without it. On a known network `networkId` is refused.
- **Each block is checked against the ledger state.** After a block's rows are written, the table's count of unspent
  outputs and its unspent NIGHT are compared with the ledger state's own. A difference halts the process at that
  block (`callback-error`, the message gives both pairs of numbers) and nothing of the block is stored. A spend that
  matches no unspent row, and an output created twice, halt it the same way.
- **A transaction index the table cannot hold halts the block.** `tx_index` and `spent_tx_index` are `integer`
  columns: a transaction index outside 0 to 2^31 − 1 halts the process at that block with `position-out-of-range`,
  naming the column and the value, and nothing of the block is stored.
- **Size.** One row per output the chain ever created, spent or not, with two indexes by owner. The table is not
  partitioned by height.

## Transactions, blocks and the head: `mod-chain`

`mod-chain`, a public feature module, serves a transaction by its hash, a block by its height or hash, and the head
on the module API (`listen.api`), in [mod-chain.md](mod-chain.md). It needs `core-block-parsed`, and
`core-ledger-state` for each transaction's segment results. The configuration file imports `MOD_CHAIN` from `umbradb`,
lists it in its `modules` export, and adds its entry with the core modules', from the same height:

```ts
export const modules = [MOD_CHAIN];
// in `entries`, each from the same start:
CORE_CHAIN_EVENTS.entry({ start, config: {} }),
CORE_BLOCK_PARSED.entry({ start, config: {} }),
CORE_LEDGER_STATE.entry({ start, config: {} }), // optional: segment results
MOD_CHAIN.entry({ start, config: {} }),
```

- **Start it with `core-block-parsed`.** Below its own first height the module cannot tell a block that was not
  parsed from an empty one, and answers `transactions: null` there.
- **One index.** At startup UmbraDB builds the index the module declares on `core_block_parsed.transactions (tx_hash)`;
  a database that ran without the module gets it at its first start with it.

## Contract states in memory

A contract state is rebuilt from its stored nodes the first time it is asked for, and the states used last are kept in
memory. Two parts of a process keep states, each up to 64 MiB, so a server that is asked for contract states can use up
to 128 MiB more:

- `mod-contracts`, for `GET /contracts/state`: its setting `stateCacheBytes` changes the limit, and 0 keeps none. A
  state is kept in the forms clients ask for, compressed, plain or both, and each counts;
- the reader the other modules share, for `GET /chain/blocks` with `include=contracts` and the confidential holdings:
  its limit is fixed.

A request that waits for a state to be rebuilt holds no database session. It waits up to the core's
`apiFinishTimeoutMs` (20 s by default), then is answered 504 `query-timeout`. Many such answers mean that clients ask
for many different old states at once: the server rebuilds them one after the other.

## Web pages on another origin: `apiCorsOrigins`

A browser lets a page call a server of another origin only when the server's answers allow the page's origin (CORS).
The module API's listener allows origins only when the core entry sets `apiCorsOrigins`:

```ts
listen: { api: "0.0.0.0:8080" },
apiCorsOrigins: ["https://wallet.example", "http://localhost:5173"], // or "*" for any origin
```

- **Absent** (the default): no answer changes. A browser's preflight (`OPTIONS`) gets 405 and no answer allows another
  origin, so the browser blocks a page served from elsewhere. A page served from the server's own origin, or through a
  proxy that adds the headers, works as before.
- **A list**: each origin exactly as the browser sends it in `Origin`, `scheme://host` or `scheme://host:port`, in
  lowercase, with no path, no trailing slash and no default port: `https://wallet.example`, not
  `https://wallet.example/` or `https://wallet.example:443`. An extension's or a web view's origin is written the same
  way (`chrome-extension://<id>`, `capacitor://localhost`). `umbradb config check` refuses any other form, `null` and an
  empty list.
- **`"*"`**: any web page can make its visitors' browsers call the server and read its answers. The data is public and
  no credential is involved: the module API has no cookies and no logins, and its answers never allow credentials. What
  `"*"` adds is load: a page anywhere can send its visitors' requests to you. A list keeps other pages from using the
  server: the browser does not send their preflighted requests (`If-Match`, `If-None-Match`, `If-Range`, a body
  labelled `application/json`) and hides the answers to the rest from them.
- **It is no access control.** A program that is not a browser ignores these headers and reads every route, with the
  setting or without.
- **What a page gets.** A preflight from an allowed origin on a path a route serves is answered 204 with the methods
  the path answers, the request headers the routes read (`Content-Type`, `If-Match`, `If-None-Match`, `If-Range`,
  `Range`) and `Access-Control-Max-Age: 7200`; on a path nothing serves it gets the 404 a GET gets. Every answer to an
  allowed origin, errors included, carries `Access-Control-Allow-Origin` (the origin, or `*`) and
  `Access-Control-Expose-Headers`, which lets the page read `ETag`, `Content-Range`, `Accept-Ranges`, `Allow`,
  `Retry-After` and the `X-Umbra-*` headers. While the setting is on, every answer also carries `Vary: Origin`, so a
  cache in front of the server keeps the answers to each origin apart. A request from an origin not allowed is answered
  as without the setting, and its browser hides the answer from the page.
- **Not changed:** the WebSocket subscriptions (a browser asks nothing before an upgrade, and an upgrade with any
  `Origin` is accepted, with the setting or without); the admin listener; and the handlers a program mounts in its own
  server (`startUmbraDB`'s `api.http`), whose cross-origin answers are that server's.
- The setting is operational: change it at any restart.

```text
$ curl -i -X OPTIONS -H "Origin: https://wallet.example" -H "Access-Control-Request-Method: GET" \
       http://127.0.0.1:8080/token-metadata/tokens
HTTP/1.1 204 No Content
Access-Control-Allow-Methods: GET
Access-Control-Allow-Headers: Content-Type, If-Match, If-None-Match, If-Range, Range
Access-Control-Max-Age: 7200
X-Umbra-Version: 0.20.0
X-Umbra-Config-Hash: 0xbe1cfe852fbf5c1ca04b855da86b697bf9d5bba861330d83f9e1834d7a7d12f7
Access-Control-Allow-Origin: https://wallet.example
Access-Control-Expose-Headers: Accept-Ranges, Allow, Content-Range, ETag, Retry-After, X-Umbra-Block-Hash, X-Umbra-Block-Height, X-Umbra-Block-Version, X-Umbra-Config-Hash, X-Umbra-Hash, X-Umbra-Height, X-Umbra-State-Hash, X-Umbra-State-Height, X-Umbra-State-Version, X-Umbra-Version, X-Umbra-View
Vary: Origin
```

## Requests for the next height: `apiNextHeightWaitMs`

A client that learns of a new height from one server and asks another for it may come a moment before that server serves
it. On the routes that wait, such a request is held until the height is served, instead of being refused:

```ts
apiNextHeightWaitMs: 10_000, // the default; 0 holds nothing
```

- **Which routes**: those of private sync that name a height (a height's manifest, a height's file, a call and a block's
  masks), and those of any other module that list `waitForHeight` (module guide §7).
- **Which requests**: one for exactly the height after the latest the module serves. A height already served, one further
  ahead and any request before the first height are answered at once, as without the setting.
- **The limit**: from 0 to 20,000 ms, 10,000 by default. UmbraDB reads the module's latest height again every 100 ms, and
  answers the request once it reaches the one asked. After the limit the client gets the route's own refusal
  (`409 height-ahead` on private sync's).
- **The bounds**: at most 256 requests are held at once, with at most 64 MiB of request bodies between them. A request
  past either bound is answered at once. Neither is a setting.
- **What a held request costs**: its connection and its body in memory. It holds no database session, and the time it is
  held does not count towards `apiReadTimeoutMs`. A client that disconnects gives its places back at once.
- **Behind a proxy or a load balancer**: an answer may take the limit, plus its own time, to begin. A proxy's read
  timeout must be above that: 30 seconds is enough at the default.
- **At a stop**: the held requests are released first, and those answered within 50 ms get what the route answers then.
  The others lose their connection, as any request in flight does. With 256 held, a stop takes 0.1 to 0.2 s longer.
- The setting is operational: change it at any restart.

## The IPIR+SP add-on (private sync)

The private sync's server answers IPIR+SP requests in a native add-on, which the npm package does not ship. An
indexer that runs no private sync module needs nothing of it. One that does needs the add-on built on its machine,
from a clone of the repository ([building-from-source.md](building-from-source.md#the-ipirsp-add-on)):

```sh
npm run build:native    # native/ipir-sp/node/ipir-sp-server.node
```

- **Without it**, such a module refuses to start with an error that says so ("the IPIR+SP add-on is not built: …
  does not exist. Build it with `npm run build:native` …"). An add-on built from another version of the code is
  refused the same way ("… it is from another version"); build it again.
- **What it runs on.** Two pools of threads, shared by every table of the process. Nothing waits on Node's own
  threads: neither an answer nor a build holds one of libuv's four threads, so Node's file and network work goes on
  beside any number of them. The JavaScript thread only copies the bytes it is given, when it is given them: a
  table's cells at a build (at most 256 MiB a call; a larger table is built block by block), a block's cells, a
  call's requests. A table's block compiles run one after another.
  - **The main pool** is sized to the machine's cores (or to `RAYON_NUM_THREADS`, read once when the process first
    uses it) and runs at the process's priority: answers, a block's compile at a new chain block, and a build sent
    there.
  - **The build pool** runs full builds of a table (a start without stored files, a rebuild at the next capacity
    step, a split): a quarter of the cores, at least one and no more than the main pool's threads, its threads named
    `ipir-sp-build-0`, `-1`, … and run at a lower priority, so that a rebuild gives way to the answers on the same
    cores. The private sync's design gives builds half the cores; the default is a quarter because, in a first
    measurement on an Apple M4 Max, half let builds raise the answers' p99 to 1.78 times its value alone, over the
    bound of 1.5 set for it, and a quarter kept it at 1.43. On Linux each build thread's nice value is 10 (left alone
    if the process runs at a higher one); on macOS its QoS class is utility; elsewhere its priority is not changed.
    Lowering a priority needs no privilege. A build that nothing runs beside, such as a start before any table
    answers, may be sent to the main pool instead (`build({ …, pool: "main" })`).
  - **A pool's builds run one after another**, in the order they were asked for: each build has the whole pool, and a
    thread waiting inside one build never takes up the next. Six tables built at a start are built in turn.
  - **The build pool's size** is the layer's option `load({ buildThreads })`: a whole number of 1 or more (anything
    else is refused: "buildThreads must be a whole number of 1 or more, got …"). Raise it for faster builds where the
    answers can spare the cores. The pool is made once a process, at its first use (a build or `pools()`), and keeps
    its size: a later `load` with another size is refused ("the build pool has 4 threads already: its size is set
    once, before the pool's first use"). The private sync modules will pass it from their options.
  - **What they are now**: `pools()` gives each pool's threads, their priority as the system reports it (`nice 10`,
    `qos utility`, …), whether the add-on lowered it, and the builds running (at most one) and waiting; a table's
    `info().pool` says which pool built it. It waits for no thread: the main pool's priority is read when the add-on
    is loaded. If a build thread could not lower its priority, `pools()` says why (`warning`) and the
    first build's result carries it once, also to `load({ onWarning })`; the pool then runs at normal priority.
  - **What the build pool changes**, measured on 2026-11-26 on an Apple M4 Max (16 cores, 48 GB; load 4 to 11 from
    other work) with `npx tsx bench/private-sync/build-pools.ts --out results.json`; the results are
    `bench/private-sync/build-pools-2026-11-26-apple-m4-max.json`. A table of 4,096 × 12,288 answered calls of 32
    requests at 2 a second, alone and while full builds of a 12,288 × 26,624 table ran back to back, two rounds of 120
    s each. The calls' p99 was 152.1 ms alone (its rounds 103.3 and 200.8 ms, as the load of other work changed),
    1,691.4 ms with the builds on the main pool, and 111.0 ms with them on the build pool of 4 threads (a quarter of
    the cores, the default). A build took 1.6 s on the main pool and 2.8 s on the build pool. On that machine a
    utility-class thread runs mostly on the 4 efficiency cores. On Linux, where nice 10 runs on every core, a quarter
    of the cores would make a build about twice as long as half: an estimate, not a measurement. Run the script on the
    server itself (`--build-threads N` for another size) to see what its cores do.
- **Answers in flight** are bounded per process: 64 by default (the layer's `load({ maxAnswersInFlight })`). Above the
  bound a call is refused at once, nothing answered, and the wallet is told to send it again: `503 server-busy` (below,
  "What bounds the calls"). A call of more than 32 requests is refused as malformed.
- **Memory.** A table holds the cells of its whole capacity (2 bytes a cell, committed by the operating system as
  they are written) and 33.6 MB of compiled state per column block it serves; a block prepared for the next height
  holds its own cells and compiled state until it is served, and a table keeps at most its capacity of them. The
  add-on tells Node's garbage collector of each table's memory, so a table dropped without being released is freed
  soon.

### Answer backends

The add-on answers a table's requests on one of four answer backends, and every one gives the same bytes:

- `cuda`: NVIDIA cards through CUDA, natively: the table's cells and its blocks' compiled matrices stay on the card,
  and a call's requests are answered in one launch of each of its kernels (the IPIR benchmark's CUDA kernels, compiled
  by NVRTC when the probe opens the card). Built by `npm run build:native` on a Linux host where it finds NVRTC ("What
  an NVIDIA host needs", below); not on macOS. Tried first. On an RTX 2060 a call of 32 at 4,096 × 12,288 took
  22.0 ms on `cuda`, 29.0 on `wgpu` and 346 on the CPU; a call of 1 about 1.8 ms on either GPU backend and 10.0 on the
  CPU. It also compiles a table's changed column blocks on the card ("Blocks compiled on an NVIDIA card", below).
- `metal`: Apple GPUs through Metal, natively: the table's cells and its blocks' compiled matrices stay on the device,
  and a call's requests are answered in one pass of each of its kernels (the IPIR benchmark's Metal kernels, compiled
  by the GPU's driver when the probe opens it). Built by default on macOS (`npm run build:native`); on Linux it is not
  built. `wgpu` reaches the same GPUs through Metal; `metal` is tried first. On an M4 Max a call of 32 took 11.1 ms on
  `metal` and 12.8 on `wgpu` at 4,096 × 12,288, 43.8 and 61.5 at 14,336 × 34,816; a call of 1 about the same on both.
  `metal` also compiles a table's column blocks on the GPU when a chain block changes them (below, "Column blocks
  compiled on the GPU").
- `wgpu`: a GPU through Metal (macOS) or Vulkan (Linux): the table's cells and its blocks' compiled matrices stay on
  the device, and a call's requests are answered in one scan. Built by default (`npm run build:native`). Where the GPU
  offers the block build's workgroups, `wgpu` also compiles a table's column blocks on it (below, "Column blocks
  compiled on the GPU").
- `cpu`: the machine's cores, always there.

**The setting** is an ordered list of backends, `cuda,metal,wgpu,cpu` by default: the sync modules' setting
`answerBackends` (in the entries of `mod-shielded` and `mod-dust`, below), or the add-on's `load` option `backends` for
a program that loads the add-on itself. A list names each backend once, and at least one. When the process first uses
the add-on it probes each listed backend in order. A backend this add-on was not built with (`cuda` where the build
found no NVRTC, and on macOS; `metal` on Linux) is reported `not-built` at once, without a warning, and the next is
probed. For a GPU backend (`cuda`, `metal`, `wgpu`), the probe opens the GPU (`cuda` loads the driver's library and
NVRTC and compiles its kernels then: its probe took about a second on an RTX 2060; `metal` compiles its kernels then,
its block build's too, and compiles the probe's table's block on the GPU as well, below: its probe took about 0.35 s
on an M4 Max), answers a call of 32 requests on a 2,048 × 2,048 table on the GPU and on the CPU
and compares the bytes, then allocates and frees one buffer of the largest size a table allocates there (`wgpu`: 1 GiB
at most; `metal`: 8 GiB, the matrices of its widest table, or the device's largest buffer when smaller; `cuda`: 256
MiB, the largest buffer of partial sums a call makes, so that a probe never holds much of a card other work shares),
or of the memory budget when that is smaller. The first
backend that passes answers the process's tables; the ones after it that pass take the tables that do not fit it. The
probe runs on a thread of its own, its work on a pool of its own; builds asked for meanwhile wait for it on their pool,
and the report (`backends()`) never waits for it. A buffer the GPU refuses during the probe, or a probe that panics,
fails the backend like any refusal: the next listed backend answers. On a Mac, a `metal` that fails its probe leaves the
tables to `wgpu` on the same GPU; on an NVIDIA host, a `cuda` that fails its probe leaves them to `wgpu` through
Vulkan on the same card.

**One version, forced** by the list:

- `["cpu"]`: the CPU alone; no GPU is opened.
- One backend alone (`["cuda"]` on an NVIDIA host, `["metal"]` on a Mac, `["wgpu"]`) is strict: when it does not pass
  its probe, the process builds no table. The sync modules log the probe's report at the process's start (`no IPIR+SP
  answer backend of the setting wgpu passed its probe`), their tables are refused with it, and their routes answer
  `503 not-ready`; a table it does not take is refused with the figures. Use it where answering at the CPU's speed is
  worse than not serving.
- One backend and then `cpu` (`["wgpu", "cpu"]`, to keep a Mac or an NVIDIA host on `wgpu`; `["cuda", "cpu"]`,
  `["metal", "cpu"]`): that backend where it passes, the CPU where it does not, never another GPU path.
- A software GPU (llvmpipe, lavapipe, SwiftShader) is never picked: the cores answer faster than an emulated GPU.

**One setting a process.** The add-on probes once a process, with one setting. Both sync modules of a process give
the same `answerBackends` and `deviceMemoryBudget` (left out in both, or written alike; the default list written out
is the same as none); otherwise the module that starts second is refused, and the process with it:
`mod-dust is refused: its answerBackends wgpu,cpu and deviceMemoryBudget none differ from mod-shielded's, which started
first in this process: answerBackends cuda,metal,wgpu,cpu (the default) and deviceMemoryBudget none. The IPIR+SP add-on
has one setting a process: give every sync module of the process the same answerBackends and deviceMemoryBudget`.

**The memory budget** (optional, in bytes) is what the add-on may hold on a GPU: for a card shared with other work. It
is the sync modules' setting `deviceMemoryBudget`, or the add-on's `load` option `memoryBudget`. A
table is placed on the GPU while every table's cells and matrices (2 bytes a cell of its capacity and 32 MiB a column
block, held from the build to the release) plus the scratch of one call of 32 requests (`wgpu`: 13 MiB at
2,048 × 2,048, 86 MiB at 14,336 × 34,816, 167 MiB at 32,768 × 32,768; `cuda` and `metal`: 14, 102 and 173 MiB) fit
it, beside what compiles of column blocks hold (below, "Column blocks compiled on the GPU"). Each GPU
backend counts its own tables: with `metal` and `wgpu` both in use on one Mac, or `cuda` and `wgpu` on one card, the
two may hold up to twice the budget. Without a budget only the device's limits and its refusals decide:
`cuda` refuses a table whose cells, matrices and call of 32 are more than the card's memory before allocating
anything (the table's `info()` says `the cuda backend did not take the table (a table of R rows for C column blocks
needs N MiB on the device (…), more than the card's M MiB)`), and one the card has no room for now when its
allocation fails (`… out of memory: the CUDA device refused a buffer of … bytes …`). A table that does not fit is
answered by the next listed backend that takes it, the CPU last; it never fails the build. While a step of a table (a
block compiled again, a set of blocks served together) is copied to the GPU, its blocks' cells and compiled matrices
are held there once more for the copy's length (`rows × 4 KiB` and 32 MiB a block; `cuda` stages one block at a
time), outside the budget; a table's build is copied a block at a time, so it holds one block's more.

**What a table on the GPU costs the host.** Each table keeps its cells and compiled state on the host as well, whatever
answers it: the CPU must be able to answer at any moment, and answers at earlier heights and the masks read them. A
block compiled on the GPU, a build's included, has its compiled state read back to the host at once, for the same reason.
On Apple hardware host and GPU memory are one, so a table answered by the GPU takes its device bytes on top of its
host bytes.

**Column blocks compiled on the GPU** (`metal`; `cuda` and `wgpu` below). For a table on `metal`, a column block compiled
alone or prepared for a height (the blocks a chain block changes: the sync modules' `compileBlock` and `prepareBlock`)
is compiled on the GPU with the IPIR benchmark's Metal block build kernels, compiled by the GPU's driver when the probe
opens it. A table's build (at the start, when it gains rows) is compiled on the GPU too (below, "A table's build on
the GPU"). Each compile runs on a thread of its own and a GPU queue of its own, apart from the answers' queue and without the table's
lock, so the table goes on answering. The block's masks and compiled matrix are read back to the host at once (the
bytes are the CPU's compile's, word for word); the step that serves the block copies it into the table on the GPU from
the GPU's copy (about 1 ms, under the table's lock, so that table's calls wait that long), never from the host. On an
M4 Max one block's update, from its compile to its place in the table, took 36 ms at 4,096 × 12,288 and 42 ms at
14,336 × 34,816 (46 and 55 ms with a memory budget, below), against 96 and 113 ms for the CPU's compile. A chain
block's six updates (the sync modules' six tables at 1 million outputs, then at 10 million, compiled at once) took 111
to 119 ms and 130 to 145 ms, against 504 to 521 ms and 575 to 610 ms compiled on the CPU and copied to the GPU; a call
of 32 made meanwhile waited about 20 to 40 ms longer than its table's usual time (about 60 to 90 ms longer, for half a
second, when the CPU compiles).

- **What a compile holds on the GPU.** 352 MiB of working buffers and the block's cells (`rows × 4 KiB`) while it runs,
  and the block's own copy (`rows × 4 KiB` and 32 MiB) until the step that serves it is copied into the table. The
  memory budget counts both: a compile with no room is compiled on the CPU, with the warning `block N was compiled on
  the CPU: the metal backend did not compile it on its device (no room in the memory budget: …)`.
- **Without a memory budget** the working buffers of a compile that ended are kept for the next compile of the same
  table shape: one set for each shape and each of its compiles that ran at once (2.2 GiB for the six tables of the sync
  modules at 1 million outputs, 2.3 GiB at 10 million, measured), held until the process ends. It saves about 10 ms a
  compile.
  **With a budget** nothing is kept between compiles, so the budget counts all a compile holds.
- **Checked at the start.** The probe also compiles its 2,048 × 2,048 table's block on the GPU and compares it with the
  CPU's compile; when they differ (a driver or device fault: report it), every block is compiled on the CPU, the GPU
  still answers, and the probe warns once: `the metal answer backend compiles no column block on its device: its compile
  of the probe's block differs from the CPU's (…); the CPU compiles them`. A GPU that cannot run the block build's
  kernels (fewer than 1,024 threads a thread group) compiles none either.
- **A compile the GPU fails** (a command buffer in error, a lost GPU) is compiled on the CPU, with the warning `block N
  was compiled on the CPU: the metal backend did not compile it on its device (…)`; the sync modules log it, for a
  prepared block when the height is served. Nothing else changes: the block's bytes are the CPU's either way.

**Blocks compiled on an NVIDIA card.** A table on `cuda` has each block that `compileBlock` or `prepareBlock` compiles
compiled on the card (the IPIR benchmark's CUDA block build, compiled by NVRTC with the answers' kernels when the probe
opens the card: on an RTX 2060 the probe, its block's compile included, took about 1.17 s), word for word the CPU's
compile: the sync modules and the add-on's calls are the same. The probe
checks the card's compile as it checks Metal's (above, "Checked at the start"), with the same warning under `cuda`'s
name. Each compile runs on a thread of its own and on a stream of its
own on the card, apart from the calls', so a table's calls are answered while its block compiles, and the compiles of
several tables (a chain block's) run on the card side by side. The block's two masks and its compiled matrix are read
back to the host at once (the table keeps its CPU state: the CPU's fallback, answers at an earlier height and the masks
file read it); its cells and matrix stay on the card until the step that serves it puts them in
place there, with no copy from the host. While it runs a compile holds 256 MiB on the card and the constant tables of
its table's rows (under 1 MiB), and its block holds its cells and matrix (`rows × 4 KiB` and 32 MiB: 48 MiB at 4,096
rows) until the step that serves it is on the card; nothing stays on the card between compiles. With a memory budget
both count against it, beside the tables and a call of 32; a compile with no room, or larger than the card, or that the
card fails, is compiled on the CPU, and the warning says why (`compileBlock`'s `warnings`; for a prepared block,
`serveBlocks`'). Each of the process's compile streams keeps 32 MiB of page-locked host memory to read a block back
into (one stream for each compile under way at once: six at a chain block of six tables). Measured on an RTX 2060 with
a Ryzen 7 2700X: one block's update of a 4,096 × 12,288 table, from its new cells to the step on the card, 62 ms
against 533 ms when the CPU compiles it (373 ms the compile, 160 ms until the card holds it); a chain block's six
updates (the benchmark's 1-million set of six tables, 1.5 GiB on the card) 156 ms against 2.0 s on the CPU, a call of
32 made meanwhile answered in 16 ms (24 at most) against 7 ms otherwise; the benchmark's 5-million set (2.8 GiB of
tables, the largest of its sets that the card's 5,737 MiB holds with six compiles at once) 173 ms, a call meanwhile
33 ms (43 at most) against 16 otherwise.

On `wgpu` (a GPU through Vulkan on Linux, or through Metal on a Mac whose setting puts `wgpu` before `metal`), the same
blocks are compiled on the GPU with the IPIR benchmark's WebGPU block build, where the GPU offers 1,024 invocations a
workgroup and 32 KB of workgroup memory: Apple's GPUs, NVIDIA's through Vulkan and Mesa's lavapipe do. A GPU that does
not compiles none (its blocks are the CPU's, as before, silently), and answers all the same. The kernels are compiled by
the GPU's driver: those every table shares when the probe opens it, and one of each table shape at that shape's first
compile. `wgpu` gives the GPU one queue, which the calls share: a call made while blocks compile on the GPU waits for
them there. A chain block's compiles, asked for at once, are gathered: the first runs, and those that come while it runs
then run together, their collapse chains in one dispatch (as the benchmark builds a chain block). On an M4 Max one
block's update took 51 ms at 4,096 × 12,288 and 59 ms at 14,336 × 34,816 (62 and 74 ms with a memory budget), against 96
and 112 ms for the CPU's compile; a chain block's six updates 193 ms at 1 million outputs and 246 ms at 10 million (219
and 267 ms with a budget), against 535 and 589 ms compiled on the CPU and copied, and a call of 32 made meanwhile waited
about 35 to 50 ms longer than its table's usual time. On an RTX 2060 through Vulkan one block took 91 and 114 ms,
against 369 and 449 ms on that host's CPU (about 30 ms of it the matrix read back over PCIe, a card without resizable
BAR), and a chain block's six 262 ms at 1 million and 376 ms at 10 million (the six matrices read back included),
against 2.0 s at 1 million on the CPU; a call meanwhile waited about 66 to 107 ms longer (median). With a memory budget,
whose compiles make their buffers each time, it took 526 ms at 1 million, and at 10 million the card refused those
buffers beside the tables (the CPU compiled the blocks, with the warning).

- **What a `wgpu` compile holds on the GPU.** 224 MiB of working buffers, a 32 MiB read-back buffer and its table
  shape's constant tables (under 2 MiB) while it runs (compiles that run together share 128 MiB of it), and the
  block's own copy (`rows × 4 KiB` and 32 MiB) until the step that serves it is put in place. The memory budget counts
  both, as on `metal`.
- **Without a memory budget** the shapes' tables, each compile's own buffers and those of the largest set of compiles
  that ran together are kept for the next (834 MiB for the six tables of the sync modules, measured), held until the
  process ends. **With a budget** nothing is kept: each compile makes its buffers, which `wgpu` zero-fills before their
  first use; on the RTX 2060 that doubled a chain block's time (526 ms at 1 million), on the M4 it added about 20 ms.
- **Checked at the start and when it fails**, as on `metal`: the probe compiles its table's block and compares it with
  the CPU's (`the wgpu answer backend compiles no column block on its device: …` when they differ), and a compile the
  GPU fails or has no room for is the CPU's, with the warning `block N was compiled on the CPU: the wgpu backend did not
  compile it on its device (…)`. On lavapipe (allowed only by the tests' switch) a compile of 2,048 rows takes about
  0.5 s and the probe about 1.8 s.

**A table's build on the GPU** (`metal`, `cuda` and `wgpu`). A table placed on a GPU that compiles blocks has its
build's blocks compiled there, at the start as when it gains rows (a rebuild or a split builds the table again whole):
the table is placed first, then its blocks are compiled, each from a thread of the build's own while the build's
thread waits, and each is put in place in the table on the GPU as it comes, never copied from the host. How many at
once depends on the pool the build runs on: a build on the main pool (a start, which the sync modules run before any
route opens) compiles four blocks at once, as the IPIR benchmark builds a table; a build on the build pool (a rebuild
or a split while the tables answer) compiles one at a time, at the build pool's lower priority, so that the calls the
GPU answers meanwhile wait about as long as during a build on the CPU (below). The table answers nothing until its
build ends, as before. The CPU still compiles a block the GPU does not (a fault, no room in the memory budget, a block
larger than the card), on the build's pool, and the build's `warnings` say why (`block N was compiled on the CPU: the
cuda backend did not compile it on its device (…)`; the sync modules log them); a GPU whose compile of the probe's
block differs from the CPU's leaves the whole build to the CPU, as before. On `wgpu` the four compiles of a start share
its one queue: the first runs alone and the next three as one set, and so on.

- **What a build holds on the GPU** beside its table: each compile under way (above: `metal` 352 MiB and the block's
  cells, `cuda` 256 MiB, `wgpu` 224 MiB and a 32 MiB read-back buffer) and each block compiled and not yet put in
  place (its cells and 32 MiB): four compiles' worth at a start, one at a rebuild. Measured at the IPIR benchmark's
  10-million-output table (14,336 × 34,816, 1,496 MiB on the GPU), four at once: 3.1 GiB at the peak on an RTX 2060
  (the card's memory in use 3,983 MiB of its 5,737), 4.5 GiB on an M4 Max through Metal and 3.1 GiB through `wgpu`,
  their kept buffers included; one at a time 1.9 GiB on the RTX 2060 (2,703 MiB in use). With a memory budget all of it counts.
  Without one, `metal` keeps the working buffers of the compiles that ran at once for later compiles of that shape
  (1.6 GiB at 14,336 rows after a start's four), `wgpu` those of its compiles and largest set (578 MiB), until the
  process ends; `cuda` keeps none.
- **On a 6 GB card** (an RTX 2060 measured): a start's four compiles of the 10-million table hold about 1.4 GiB beside
  the tables, a rebuild's one about 0.35 GiB. A compile the card has no room for is the CPU's, with the warning (the
  build goes on, slower); a memory budget under the card's free memory makes the same choice before the card refuses.
  Processes that build or probe on one 6 GB card at once can run it out: a probe then fails for want of memory (`the
  device refused a buffer of … bytes, the largest a table binds (out of memory …)`, `no CUDA device opened: out of
  memory`) and that process answers on the next listed backend. Give each server its own card, or each a memory budget
  that leaves the others room.
- **How long it takes**, from the cells to every block on the GPU, against the CPU's build on the build pool followed
  by its copies to the GPU, at 1 million outputs (4,096 × 12,288) and 10 million:

  | | four at once (a start) | one at a time (a rebuild) | the CPU's build and copies |
  |---|---|---|---|
  | M4 Max, `metal` | 112 ms, 319 ms | 202 ms, 661 ms | 1.2 s, 4.5 s |
  | M4 Max, `wgpu` | 223 ms, 665 ms | 310 ms, 1.06 s | 1.2 s, 4.6 s |
  | RTX 2060 (Ryzen 7 2700X), `cuda` | 166 ms, 593 ms | 370 ms, 1.17 s | 3.4 s, 12.2 s |

  A start that builds six tables builds them one after another.
- **Another table's calls during a rebuild** (one compile at a time): on an M4 Max a call of 32 to a 1-million table
  made during a 10-million build waited at most about 21 ms longer through Metal (10 ms at p90) and 46 ms through
  `wgpu` (27 ms at p90: its compiles and its calls share one queue), on an RTX 2060 through CUDA at most 12 ms; during
  the CPU's build at most 15 and 11 ms. Four at once made them wait up to 0.2 s (M4 Max, Metal) and 60 ms (RTX 2060)
  longer, which is why a build that runs while the tables answer takes one at a time.

**What the probe logs**, one line each (the add-on's report, `IpirSpAddon.backends()`; the module logs them):

- `IPIR+SP answers are made by the metal backend on Apple M4 Max, integrated GPU, Metal (setting
  cuda,metal,wgpu,cpu)`: the backend picked, and the GPU it opened (on an NVIDIA host, `cuda on NVIDIA GeForce RTX
  2060, compute 7.5, 5737 MiB (5217 MiB free), CUDA 13.0 driver, NVRTC 13.0`: the card, its memory and its free
  memory at the probe, the CUDA release the driver supports and NVRTC's; on Linux without `cuda`, `wgpu` and the
  Vulkan device). A backend not built is not logged: `backends()` reports it `not-built`.
- `the wgpu answer backend failed its probe: …` (or `the metal answer backend …`), with the reason: `no GPU adapter …`
  (no GPU, or no Vulkan driver on Linux), `no Metal device …`, `the only adapter is a software one …`, `the Metal
  compiler refused the kernels …`, `answers differ from the CPU's on the probe's table …` (a driver or device fault:
  report it), `the device refused a buffer of … bytes, the largest a table binds …`, and `cuda`'s own (below). The
  next backend answers.
- `the metal answer backend compiles no column block on its device: …; the CPU compiles them` (a warning): its compile
  of the probe's block failed or differed from the CPU's. It answers; the CPU compiles every block.
- `no IPIR+SP answer backend of the setting … passed its probe`: with a strict list, nothing can answer.
- On an NVIDIA card driven through Vulkan whose buffers are refused for memory: `… resizable BAR is likely off.` Check
  it with `nvidia-smi -q -d MEMORY`: a `BAR1` total below the framebuffer's total means it is off; turn it on in the
  firmware's settings. The `cuda` backend does not have this problem. A Vulkan layer that hides
  `VK_EXT_memory_budget` (the IPIR benchmark repository's `tools/hide-memory-budget-layer/`) works around it for a
  developer; the add-on neither ships nor loads it.

**What an NVIDIA host needs** for the `cuda` backend (the rest of the add-on needs none of it):

- Linux on x86-64 with the NVIDIA driver: `nvidia-smi` lists the card and prints, top right, the CUDA release the
  driver supports (`CUDA Version: 13.0`). Its library `libcuda.so.1` is loaded when the probe opens the card. The
  first CUDA device is used (`CUDA_VISIBLE_DEVICES` in the process's environment chooses which). Resizable BAR is not
  needed.
- NVRTC, CUDA's runtime compiler (`libnvrtc.so.13` or `libnvrtc.so.12`, from the CUDA toolkit or the
  `cuda-nvrtc-<major>-<minor>` package), of the driver's CUDA release or older within the same major release, where the
  loader finds it (the loader's cache, or a folder of `LD_LIBRARY_PATH` in the process's environment).
- The add-on built on that host with NVRTC present: `npm run build:native` adds the bindings of the NVRTC it finds
  (`cuda-13` for `libnvrtc.so.13`, else `cuda-12`) and says which; `UMBRADB_IPIR_SP_CUDA_FEATURE=cuda-13`, `cuda-12` or
  `none` chooses outright. `about.features` lists `cuda` and the release. An add-on built where no NVRTC was found
  reports ``cuda: not-built (this add-on was built without the Cargo feature `cuda-13` or `cuda-12`)``: build it
  again on the host once NVRTC is installed.
- The driver keeps the kernels it compiles for the card in its cache (`~/.nv/ComputeCache`, or `CUDA_CACHE_PATH`); the
  first probe on a host compiles them, later ones read them.

`cuda`'s probe failures, each with what it means; the next listed backend answers:

- `the CUDA driver library (libcuda, part of the NVIDIA driver) was not found …`: no NVIDIA driver, or its library is
  not on the loader's path.
- `the NVRTC library (libnvrtc, of the CUDA toolkit or its NVRTC package) was not found …`: install NVRTC as above, or
  put its folder in `LD_LIBRARY_PATH`.
- `the NVRTC library found lacks the function nvrtcGetNVVM that this add-on's bindings for CUDA 12 call: it is of
  another CUDA release …`: the add-on was built for another CUDA release than the NVRTC the process loads (here CUDA
  12's bindings over CUDA 13's NVRTC). Build it again on the host (`npm run build:native` picks the bindings of the
  NVRTC it finds), or put an NVRTC of the add-on's release first in `LD_LIBRARY_PATH`.
- `the driver refused the kernels NVRTC compiled: … (CUDA_ERROR_UNSUPPORTED_PTX_VERSION). The NVRTC library loaded is
  of CUDA 13.4, newer than the CUDA 13.0 the driver supports …`: NVRTC is newer than the driver, which cannot load
  what it compiles. Put the NVRTC library of the driver's release (here `libnvrtc.so.13` of CUDA 13.0, with its
  `libnvrtc-builtins.so.13.0`) first in `LD_LIBRARY_PATH`, or update the driver.
- `no CUDA device opened: … (CUDA_ERROR_NO_DEVICE)`: no card the process may use (`CUDA_VISIBLE_DEVICES`, a container
  started without the GPU).
- `NVRTC refused the kernels …` or `answers differ from the CPU's on the probe's table …`: a fault of the toolkit,
  the driver or the card: report it.

**While it runs.** A step of a table returns at once: its blocks reach the GPU together, in one submission, a moment
later, on a thread of their own (at the process's priority, whatever thread made the step) or with the table's next
call, once every call made before the step has been answered by the GPU from the blocks it was asked against. A call
made after the step gets the step's blocks. A table's build reaches the GPU a block at a time, one submission a block.
A call waits for the device on one of the add-on's four threads for device calls, never on a worker of the pool that
answers on the CPU; a call the CPU will answer (its table's GPU failed or was lost) is queued on that pool and holds no
thread for device calls. A table's `info()` gives the backend that answers it, why it is not on the process's backend,
and its bytes on the device.

**When the GPU fails.** An answer is never lost to a device.

- A call whose GPU fails (a buffer it refuses, an error it reports while working for that table) is answered by the
  CPU, with the warning `the metal backend failed to answer a call of N requests (…); the CPU answered it` (the GPU
  backend's name). The table is then answered by the CPU until its next step, each answer with a warning that says
  why; the call after that step places it on the GPU again. A table is placed on the GPU again at most three times in a
  row (a call the GPU answers starts the count over); after the third failure in a row the CPU answers it until it is
  rebuilt. The other tables stay on the GPU.
- Each change of a table's placement is said once, in the answer that made or met it (`placement`) and to the layer's
  `onWarning`; the warnings of the answers in between stay in their results, so a module's log gets one line per
  change, not one per answer.
- A device that is lost (a driver reset, a card removed; for `metal`, a command buffer that reports the device removed
  or the process's access to the GPU revoked; for `cuda`, an error after which CUDA refuses all work of the process:
  an illegal address, a failed or timed-out launch, an uncorrectable memory error, the driver shutting down) gets no
  table again: every table on it is answered by the CPU from its
  next call, tables built later go to the next listed backend, and `backends()` reports the backend as `lost`, with the
  reason, and the next backend as picked. **A restart of the process brings the GPU back.**
- An error the GPU reports outside any table's work fails no table; the report's log shows the latest few.

**What the workflow checks.** `.github/workflows/ipir-sp.yml` runs on GitHub's hosted runners for every pull request
that changes the add-on, the TypeScript over it or their tests, on `main`, and weekly:

- On Linux without a GPU: the server's tables with each Cargo feature on and off, and the add-on's TypeScript tests.
  `wgpu` finds no adapter and the CPU answers; `metal` is not built on Linux.
- On Linux with a software Vulkan adapter (Mesa's lavapipe): `wgpu`'s tests with a GPU required: its answers against
  the CPU's bytes, a step's copies, the memory budget, its failures and a lost device, and its column blocks and whole
  tables compiled on the adapter against the CPU's compile.
- On Linux, `cuda` built and linted with CUDA 13's bindings and with CUDA 12's, and the tables' tests with CUDA 13's.
  The runner has no NVIDIA card, driver or NVRTC, which the build does not need: the probe reports the driver's
  library not found, `cuda`'s tests on a card are skipped with that reason, and its own unit tests (its kernels' text
  against the benchmark's files, a block build's memory) run.
- On macOS on Apple silicon (`macos-15`): the add-on built with `metal`, the tables' tests and the add-on's TypeScript
  tests. GitHub's macOS runners are virtual machines; whether their GPU passes the `metal` and `wgpu` probes is known
  only from the probe's report, which the job prints (its lines also in the job's summary). Where it passes, the Metal
  tests run there (answers and column blocks against the CPU's bytes); where it does not, they are skipped with the
  probe's reason and the CPU answers.

What it does not check, run by hand:

- **An NVIDIA card**: none in CI. `cuda`'s answers, its column blocks, its failures and the card's memory after a
  release are tested on an NVIDIA host ("What an NVIDIA host needs", above), from `native/ipir-sp/` and then from the
  repository's folder:

  ```sh
  UMBRADB_IPIR_SP_GPU_REQUIRED=1 cargo test --locked --release --no-fail-fast -p ipir-sp-core --features cuda-13
  UMBRADB_IPIR_SP_GPU_REQUIRED=1 UMBRADB_IPIR_SP_LARGE=1 cargo test --locked --release -p ipir-sp-core \
    --features cuda-13 --test cuda_compile --test backends
  npm run build:native
  UMBRADB_IPIR_SP_REQUIRED=1 UMBRADB_IPIR_SP_GPU_REQUIRED=1 npx vitest run test/private-sync/ipir-sp \
    test/private-sync/boundary.test.ts
  ```

  With a GPU required, every device backend the build has must pass its probe (`cuda` and `wgpu` on an NVIDIA host);
  `UMBRADB_IPIR_SP_BACKENDS=wgpu` puts the add-on's device tests on `wgpu`. CUDA 12's bindings are built in CI and
  have not been run on a card.
- **Column blocks compiled on a real GPU** (`metal`, `cuda`): in CI only if the macOS runner's GPU passes its probe. On a
  Mac, from `native/ipir-sp/`: `UMBRADB_IPIR_SP_GPU_REQUIRED=1 cargo test --locked --release --no-fail-fast -p
  ipir-sp-core` (`metal_build.rs` checks every block size with `UMBRADB_IPIR_SP_LARGE=1`), and the add-on's TypeScript
  tests as above; on an NVIDIA host, the commands above.
- **The figures in this guide**, measured by hand: Metal's with `core/tests/metal_measure.rs` (ignored by default:
  `cargo test --locked --release -p ipir-sp-core --test metal_measure -- --ignored --nocapture --test-threads 1`, on an
  idle Mac); the NVIDIA card's with programs not kept in the repository.

### The tables following the chain

A sync module's tables follow the chain through the table layer's follower (`src/private-sync/tables/follow/`): each
name (`commitments`, `nullifiers`, `paths`; for Dust `paths`, `first-coins`, `generation-paths`) is one or more
tables of the add-on, built at a start and changed at each chain block.

- **A start** builds every name from the records the database holds at the start's height, at the shape of those
  records (below), on the main pool, before any route answers: the start uses every core. That holds for the first sync
  module of a process; a module started beside other answers (the second sync module, or a follower started again after it
  stopped) passes `pool: "build"`, so that its full builds do not slow them. It is a full build every time; a restart
  builds again (column blocks stored on disk and loaded at a restart come later).
- **A chain block** compiles again only the column blocks its records change, on the main pool: one table's blocks
  one after another, the tables beside each other. Usually that is one block per table, the open one where records are
  appended (a nullifier's record at its entry's position in the nullifier file, as any record); a first coin whose
  Night is spent changes the block of its record in `first-coins` and the half of its group in `generation-paths`,
  wherever they are. Nothing a wallet is answered with changes until the whole height is compiled; then every table of
  the module is served at once, so a call is answered with the tables of the height it read. A height whose work takes
  longer than its budget is published late, never skipped. A module prepares one height at a time, and publishes or
  discards it before it prepares the next.
- **Calls during a chain block.** The follower holds, orders and limits no call: a call enters when it is made, also
  while a chain block's blocks compile (on the same pool), and is answered with the tables of the height served. When
  a module publishes its next height, a call already processed is answered with the tables of the height it read; a
  call processed after, for the height before, is answered `410 height-gone` with the new height, and the wallet asks
  again.
- **What bounds the calls.** The add-on's 64 answers in flight, one for each table a call asks. A call that waits for a
  copy (below) counts too. A call above the bound is refused at once with `503 server-busy` and `Retry-After: 2`; none
  waits in line. Calls at older heights have a second bound, the copies made again at a time (below).
  - **A call holds no database session while its answer is made.** It holds one of the core's 10 only while its height,
    its name and its length are checked, so other routes answer meanwhile.
  - **An answer may take the core's `apiFinishTimeoutMs`** (20 s by default). Past it the client gets 504 `query-timeout`.
    The add-on finishes its work all the same, and the answer counts among the 64 until then. So does the answer of a
    client that disconnected.
- **When a table is rebuilt or split.** A name's tables are allocated for the next multiple of its `chunk` (below)
  above its records: (⌊records / chunk⌋ + 1) × chunk. When a chain block's records reach a multiple whose allocation is
  another one (a larger shape, or one more table when no shape within 2^30 cells holds the records), the name switches
  to it at that height, every table together, and at no other: neither the instance's start nor the time its builds take
  moves it. When its rows or its tables change, every wallet downloads that name's masks again; for `first-coins` and
  `generation-paths` also when only the columns allocated change, since a switch moves every block's `changed`.
  - The next layout is built before it is needed: once `margin` records or fewer are left to such a multiple, in the
    background, on the build pool, from the database at the height just published. The chain goes on meanwhile on the
    current tables; the changes of the chain blocks since are written to the new ones at the switch. A layout that is
    ready early waits for its block.
  - From the start of that build to the switch the process holds both layouts (that name's memory twice); with the
    window (below) the old tables are kept after the switch for the heights they served, and released once the last of
    them leaves the window (19 heights, about 114 seconds, later); without it they are released at the switch. An answer
    in flight keeps a table until it ends.
  - A block that switches before the build ends waits for it. When that layout is not the one it needs (it goes past the
    step), it is released, and as when there is none, one is built for the block on the main pool and the height waits
    for that: a name has one build at a time. The heights already published are answered meanwhile. When that build fails
    the height is not published, in the old shape either, and is tried again.
  - A background build that fails is reported to the module (with no handler, the first failure of a run is written to
    the console) and tried again 2, 4, 8, … heights later, at most 128 apart.
- **A name no allowed layout holds.** A name has at most 8 tables, the most a call takes. When its next multiple needs
  more, that is reported as a background build that fails is, from `margin` records before it. At the chain block whose
  records reach it, the name stops following: that is reported once, its tables are released, its calls and masks reads
  are answered `404 not-found` at every height (those of the window before the stop included), and the module's other
  names go on. A start past it starts the other names.
- **The window of past heights.** A module's follower answers every height published since the process started, up to
  the last 20 (about 2 minutes at 6-second blocks): the latest and the 19 before it, the manifests' `oldestHeight` to
  `height` (`docs/private-sync/common/window.md`). A module turns it on with the follower's option `window: {}`;
  `window.heights` sets another length, and `window.loadedHeights` and `window.recentCopies` which copies stay in memory
  (below). Without the option the follower answers the latest height alone. A restart starts the window again at one
  height. Nothing of the window is written to disk.
  - **On a GPU, an answer at an earlier height of a table that did not change since costs what one at the latest height
    does:** the GPU makes it. A table changed if any of its cells was written or it gained a column block; a height
    before a rebuild or a split is not answered this way.
  - **What any other answer at an earlier height costs.** The add-on answers it from the current tables: the first pass
    over the current cells of the blocks served then, one multiply-add a cell written since and request, and each block
    that changed since packed with its compiled state of then, every request of the call in one pass, on the CPU (whatever
    answers the latest height, a GPU included) on the main pool. That state is the block's **copy**: at most 32 MiB for
    each block a chain block changed, 27 or 28 MiB on a processor with AVX-512 VBMI. With its copies in memory, a call
    takes about what one at the latest height takes on the CPU.
  - **Which copies stay in memory**, for each block of each table:
    - those the latest `loadedHeights` heights need (3 by default). The latest needs none, so that is 2 copies of a block
      that every chain block changes;
    - of the others, the `recentCopies` most recently used (3 by default). A copy that the latest heights stop needing
      counts as used then, and each call that uses it counts too.

    So the copies take at most 32 MiB × the blocks that change × (`loadedHeights` − 1 + `recentCopies`):

    | `loadedHeights` | `recentCopies` | Copies of a block | One block changes | Four blocks change |
    |---|---|---|---|---|
    | 1 | 0 | 0 | 0 | 0 |
    | 3 | 0 | 2 | 64 MiB | 256 MiB |
    | 3 | 3 | 5 | 160 MiB | 640 MiB |
    | 6 | 3 | 8 | 256 MiB | 1 GiB |
    | 20 | 0 | 19 | 608 MiB | 2.4 GiB |

  - **A copy not in memory is made again when a call needs it**, from the cells in memory: the call waits, the calls that
    need the same copy meanwhile wait for the same work, and the copy then stays as the most recently used. It is
    compared with the block's masks, which are kept: a copy that differs fails the calls that wait for it (500), is
    reported to the module, and is not kept. A call at one of the latest `loadedHeights` heights never waits for one.
  - **At most one is made at a time for each processor the process has, and never more than 4**, over all its modules
    (`pools().past`): each on one thread, at the build pool's priority, so chain blocks and answers go first, and with
    about 120 MB more until it is done. A call that needs another meanwhile is refused `503 height-busy`: ask at the
    latest height, or again after 2 seconds. Measured on 2026-12-23 beside other work: the time to compile a chain
    block's four tables (one of 10,240 rows, three of 2,048) while calls of one request make copies of 10,240 rows
    without a pause, and the time of such a call:

    | Copies at a time | 4 processors (Xeon 8581C): the chain block | One call | 16 processors (Ryzen 7 2700X): the chain block | One call |
    |---|---|---|---|---|
    | None | 1.4 s | | 1.1 s | |
    | 1 | 1.7 s | 1.0 to 1.2 s | 1.0 s | 1.2 s |
    | 4 | 3.0 to 3.3 s | 2.1 to 2.6 s | 1.2 s | 1.4 s |

    A server whose wallets often ask at older heights does less work with larger values of the two settings.
  - **Memory.** Beside the current tables: the cells each height of the window wrote, with their values before (a few
    kilobytes a height); each replaced block's masks; the copies, above; and after a rebuild or a split, the old layout
    whole, frozen at its last height, until that height leaves: that name's memory twice for 19 heights.
  - **What it reports**: the follower's `window()` gives the window's heights, the two settings, the copies in memory
    and their bytes, how many were made again and how long that took, how many times one table's part of a call was
    refused since as many were being made as are made at a time, and per name and table the replaced blocks kept,
    their bytes in memory and the cells kept; `memory()` gives an old layout's bytes while it is kept (`kept`).
- **The options of a followed name**: `chunk`, the step its shape changes by, in records (groups of 256 leaves for a
  group table); the defaults are about 6 months of Mainnet's growth (`NAMED_TABLES`): 28,000 outputs, 28,000
  nullifiers, 110 groups of shielded leaves, 38,000 groups of Dust commitments, 110,000 first coins, 420 groups of
  generation leaves. It is part of the shape: another value gives other tables at the same records. `margin`, the
  records (or groups) left to the next multiple at which the next layout starts building: by default 1,024 records or 4
  groups, at most half the chunk. It decides only how early that build starts, never a shape. Both are first values,
  to be set again from measured fills.
- **Several instances behind one address.** Instances that run the same version, the same modules and the same `chunks`
  serve the same shapes, masks and answers at every height, whenever each was started, so one address can send a
  client's calls to any of them:
  - Give every instance the same `chunks`, or none. `margins` may differ.
  - An instance one block behind the manifest the client read from another holds the request until it serves that height
    ([the next height](#requests-for-the-next-height-apinextheightwaitms)): the client gets its answer a little later,
    not a refusal.
  - An instance answers only the heights it holds: `409 height-ahead`, tried again after 2 seconds, while it is two
    blocks or more behind, and `410 height-gone` for a height from before its start. Send clients to an instance once it
    has published `windowHeights` heights.
  - During an update from a version whose shapes followed each instance's own starts, keep each client on one instance
    until all of them run the new one.
- **Memory.** Every table is resident: its cells for its whole capacity and 33.6 MB a served column block (the add-on's
  memory, above). The follower reports the bytes of each table, and of a layout being built (`memory()`). A full build
  reads the database one unit of column blocks at a time; the JavaScript side holds one unit (a block of records:
  64 MiB at 16,384 rows; a group table's two blocks: 80 MiB at 10,240 rows, 160 MiB for the Dust `paths` at 20,480
  rows) and yields between the pieces it reads and every 65,536 items inside one, so routes keep answering while a
  rebuild is filled.
- **What a chain block costs, measured** on 2026-11-26 on an Apple M4 Max (16 cores, 48 GB; load 17, 14 and 10 from
  other work when it started) with `npx tsx bench/private-sync/table-follow.ts --out results.json`: each sync module
  alone, its tables at the shapes of 10 million records with the default chunk (`commitments` 16,384 × 30,720,
  `nullifiers` 8,192 × 34,816, the shielded `paths` 10,240 × 16,384; the Dust `paths` 20,480 × 16,384, `first-coins`
  12,288 × 26,624, `generation-paths` 10,240 × 16,384), on the CPU, from the preparation called to the height served.
  The budget is 1 s. The nullifier table measured was the earlier one of buckets (36-byte records); it is now a table of
  33-byte records by the entry's position, 8,192 × 22,528 at 10 million, not timed since.

  | Chain block | `mod-shielded`, median (largest) | `mod-dust`, median (largest) |
  |---|---|---|
  | A usual block: one record of each table | 263 ms (279) | 290 ms (515) |
  | 1,200 records filling the open block and starting the next | 613 ms | 638 ms |
  | 1,200 outputs, nullifiers and leaves | 463 ms (576) | |
  | One Night spent: a first coin and its generation leaf changed in place | | 170 ms (224) |
  | Four Nights spent, in four blocks of each table | | 691 ms (700) |
  | Every served block of `first-coins` (12) and every half of `generation-paths` (8) changed in place | | 1,723 ms (1,740) |
  | Beside 2 calls of 32 requests a second: a usual block | 259 ms (272) | 285 ms (335) |
  | Beside the calls: 1,200 records; four Nights; every block | 551 ms (691) | 799 ms (996); 2,291 ms (2,557) |

  A column block's compile took 140 to 370 ms (about a third its hints, two thirds its packing); a table's blocks
  compile one after another, the tables beside each other, so a height costs about its busiest table's compiles.
  Serving a height took 1 to 15 ms, placing its records under 10 ms. Only the last Dust case goes over 1 s: 12 blocks of
  `first-coins` one after another; it needs the blocks built on the GPU. The calls meanwhile took 666 ms (`mod-shielded`)
  and 797 ms (`mod-dust`) at the median, at most 3.4 and 4.1 s, those held behind a block's compiles at the gate the
  follower then had (at most 2 calls inside the add-on, none let in while a block compiled); that gate is gone, and the
  calls beside a chain block have not been timed since. A start built `mod-shielded`'s tables in 15.3 s (2.88 GiB:
  `commitments` 1.41, `nullifiers` 0.91, `paths` 0.56) and `mod-dust`'s in 8.4 s (2.33 GiB: `paths` 0.75, `first-coins`
  1.02, `generation-paths` 0.56), on the main pool. Run the script on the server itself to see what its cores do.

## Private shielded sync: `mod-shielded`

`mod-shielded` serves private shielded sync: a generation at every height, its manifest, its public files and its
IPIR+SP tables ([private-sync/common/generations.md](private-sync/common/generations.md)). What a wallet asks of a
server running it and `mod-dust`, and how a client checks it reached the right chain, is in
[private-sync/reaching-a-server.md](private-sync/reaching-a-server.md); every client document is listed in
[private-sync/README.md](private-sync/README.md). It needs the IPIR+SP add-on
(above), a database synced from height 0 with `core-ledger-state` and `core-ledger-parameters`, and its submodules,
which give its names; with none it publishes a manifest with no name.

The `umbradb` command's build carries only the core modules, so the configuration file imports `MOD_SHIELDED`, and
each submodule it enables, from `umbradb`, lists them in its `modules` export, as for token metadata (above), and adds
their entries; an entry of a module the file does not list is refused ("this build has no module mod-shielded"):

```ts
export const modules = [MOD_SHIELDED /* , and each of its submodules enabled */];
// in `entries`:
MOD_SHIELDED.entry({ start: 0, config: { folder: "data/mod-shielded" } }),
```

- **Its submodules** are modules of their own, each enabled with an entry beside it. `mod-shielded-commitments` writes
  the commitments file, 36 bytes a shielded output (about 360 MB at 10 million outputs), in the folder's
  `mod-shielded-commitments/`; it has no settings. `mod-shielded-outputs` gives the table of `commitments`, the
  records a wallet reads by PIR: it writes nothing, and its table (about 1.5 GB of cells and packing in memory at 10
  million outputs, twice that while it is rebuilt) is built from the stored outputs at each start; its chunk is `mod-shielded`'s
  `chunks.commitments`. A name is published only when every submodule that gives a part of it runs: `commitments`
  needs both, and `paths` and `date-map` need `commitments`.

  ```ts
  MOD_SHIELDED_COMMITMENTS.entry({ start: 0, config: {} }),
  MOD_SHIELDED_OUTPUTS.entry({ start: 0, config: {} }),
  ```

- **Its settings**, all operational (none changes what the database holds):
  - `folder` (`$HOME/.umbradb-data/mod-shielded`): its public files, the date map and its record. It is made, with its
    parents, when absent. A `window/` folder there is an earlier build's and no longer used: delete it. The public files
    grow with the chain: 36 bytes a shielded output and 7 a nullifier, so about 430 MB at 10 million outputs and
    nullifiers, plus a few bytes a day for the date map. The folder is the module's own: give each module, and each
    process, a folder of its own that holds nothing else. The default is one folder a user, whatever the network, so
    name a folder in each configuration when one machine runs several processes: on a shared one they remove each
    other's files. A start removes only what the module owns there (`module.json`, `date-map/` and a folder per
    submodule), and refuses to start (logged, its routes answering `503 not-ready`, tried again at each block) when the
    folder holds another module's record, or no record and anything it does not own; move that away, or name another
    folder.
  - `startWithin` (100): how many heights behind the chain's head it starts. During a long sync it does nothing, and
    its routes answer `503 not-ready`; once within the distance it builds its tables and follows every block. The
    default is a first value.
  - `windowHeights` (20): how many published heights it serves: its tables answer each of them as they were, their
    manifests are kept, and each public file keeps their states.
  - `loadedHeights` (3) and `recentCopies` (3): which copies of its tables stay in memory: those the latest
    `loadedHeights` heights need, and for each block of each table the `recentCopies` most recently used of the others.
    A call at a height whose copy is not in memory waits about a second until it is made again, or is refused `503
    height-busy` ("Which copies stay in memory", above). They decide memory and speed, never what is served, so
    instances behind one address may differ in them. One more of either takes at most 32 MiB for every block that a
    chain block changes: on Mainnet, where most chain blocks change the Dust `paths` table, about that for `mod-dust`.
    `loadedHeights` is 1 or more and `recentCopies` 0 or more; `loadedHeights` of `windowHeights` or more keeps every
    height's.
  - `chunks` and `margins`: per table (`commitments`, `nullifiers`, `paths`). `chunks` is the step the table's shape
    changes by, a part of the shape: instances behind one address use the same values. `margins` decides only how early
    the next tables are built (the tables, above). The default chunks are about 6 months of Mainnet's growth.
  - `answerBackends` and `deviceMemoryBudget` (neither by default): the add-on's answer backends to try, in order, and
    the bytes it may hold on a GPU ("Answer backends", above: forcing one version, and the start refused when
    `mod-dust` in the same process gives other values). Without them the add-on's defaults hold, `cuda,metal,wgpu,cpu`
    and no budget. The CPU alone, for both modules:

    ```ts
    MOD_SHIELDED.entry({ start: 0, config: { folder: "data/mod-shielded", answerBackends: ["cpu"] } }),
    MOD_DUST.entry({ start: 0, config: { folder: "data/mod-dust", answerBackends: ["cpu"] } }),
    ```

    The module loads the add-on with no build-thread count; this version has no configuration setting for it.
- **A start** (at the first committed height within the distance, or after a restart once the node announced the
  head): its folder is checked against the chain (its record `module.json`: another format, written by a build
  that writes its files otherwise, another genesis, a height above the database's, or another block's hash at that
  height empty what the module owns there, and its files are written again from the database), each submodule brings its files from their records to
  the height, the date map is brought to it, and every table is built from the database, on the main pool. The
  window then holds one height and grows to `windowHeights`; a restart starts it again, and a height from before it
  answers `410 height-gone`. A restart continues the files from their records and builds every table again.
  - **The date map at a first start** reads the time of every block since genesis: about 41 s on Preprod at 3.6
    million blocks, most of a first start there. A restart reads only the blocks after its file's height.
- **Added to a database that already runs**, its entries start above the database's cursor, as any added entry:
  each with a start above it, or with `start: 0` and the database's own history file (`umbradb history export`, with
  the process stopped), from which `start: 0` resolves to the height after the file's ([Recorded
  history](#recorded-history)). A history file older than the database resolves it to a height the
  database has passed, and the entry is refused (`changes-past recorded`). Whatever height its entry starts at, the
  module serves from genesis: its files and date map count from block 0, read from what the core stored.
- **A block's work runs behind the indexer.** The after-commit callback only tells the module the committed height;
  the module publishes every height in order, each in a read of its own, then prepares its tables and serves them. So
  the indexer does not wait for it, and a slow module falls behind the chain rather than holding it; its manifest says
  which height it serves. Serve it from PostgreSQL: on PGlite a read holds the database's one queue, so the indexer
  and every route wait while the module reads a block.
- **A failure.** A submodule that fails at its start, or at a block, is left out with the names that depend on it
  until the process restarts; the other names go on. The tables of those names answer the heights of the window
  that published them, and are released once the last of them leaves (19 heights later). Any other failure publishes nothing for the height, and the
  height is tried again at the next block. A failure of the tables while serving builds them again (routes answer
  `503 not-ready` meanwhile).
- **What it logs** (to the console, as the module API gives a module no logger): a line when its state changes
  (waiting, starting, serving), when a name leaves or a table is not served (with why), when a submodule is dropped,
  when a height is not published (with the failure, a folder refused at the start among them), when it empties what
  it owns in its folder, and the tables' build failures. At the process's start, the add-on's report of its answer
  backends ("What the probe logs" above: the backend picked, each listed backend that failed its probe), once; while
  it runs, each warning of the add-on (a table whose GPU failed, answered by the CPU), each line prefixed
  `mod-shielded: `. At the end of each start, one line with what its parts took:
  each running submodule's start, the date map brought to the height, and the tables' build (`mod-shielded: its
  start at 3607283 took 54.1 s: mod-shielded-commitments 3.0 s, …; the date map 41.2 s; the tables 2.0 s`).
- **Every route holds a read of the database** for its whole time, though none reads it: each call, masks read,
  manifest or file read takes one of the core's 10 read sessions. Calls in progress are bounded by that pool.
- **Its submodules**, each enabled by an entry beside it. `MOD_SHIELDED_NULLIFIERS.entry({ start: 0, config: {} })`
  gives `nullifiers`: the file of 7 bytes a nullifier and its table, written from the rows `core-ledger-state` stores.
  It has no setting (its table's chunk is `chunks.nullifiers`); without it `nullifiers` and `date-map` are absent.
- **The submodule `mod-shielded-paths`** (`MOD_SHIELDED_PATHS.entry({ start: 0, config: {} })`, no setting) gives
  `paths`, a shielded coin's Merkle path, beside the submodules that give `commitments`. Its file of group roots is 32
  bytes a group of 256 outputs (1.25 MB at 10 million). A restart restores its tree from that file (under 2 s at 10
  million outputs); a first start, with an empty folder, hashes every full group once on the main thread, about 12 ms
  a group on an Apple M4 Max (about 2 s on Mainnet today, about 8 minutes at 10 million outputs), and the module answers
  `503 not-ready` meanwhile; a stop continues from the roots written. It loads the vendored `v9` ledger package on the
  main thread (about 70 MB of memory). Its tree in memory holds 32 bytes a full group and the open group's 8 KB, so it
  does not grow with the time the process runs. A file or a block whose root is not the stored one leaves `paths` out
  until a restart.
- **Not yet**: an admin route to rebuild a dropped submodule (a restart does it).

## Private Dust sync: `mod-dust`

`mod-dust` serves private Dust sync as `mod-shielded` serves shielded sync (above: its start, its blocks behind the
indexer, its failures, what it logs, with the add-on's answer backends and warnings, and the read each route holds are
the same; its lines are prefixed `mod-dust: `): a generation at every height, its manifest, its public files
(`spends-chunks` with `spends`) and its IPIR+SP tables under `/dust`, and the topic `dust.generations`. It
needs the IPIR+SP add-on, `core-ledger-state` and `core-ledger-parameters`, and its submodules, which give its names
and read the Dust core modules (`core-dust-spends`, `core-dust-generations`: enable them for the submodules); with no
submodule it publishes a manifest with no name. It does not need `mod-shielded`.

The `umbradb` command's build carries only the core modules (the Dust core modules among them), so the configuration
file imports `MOD_DUST`, and each submodule it enables, from `umbradb`, lists them in its `modules` export, as for
`mod-shielded` (above), and adds their entries; an entry of a module the file does not list is refused ("this build
has no module mod-dust"):

```ts
export const modules = [MOD_DUST /* , and each of its submodules enabled */];
// in `entries`:
MOD_DUST.entry({ start: 0, config: { folder: "data/mod-dust" } }),
```

- **Its submodules** are modules of their own, each enabled with an entry beside it. `mod-dust-spends` writes the
  Dust spend file and its index in the era folder's `mod-dust-spends/` (about 8.4 MB and 1.8 KB for Mainnet's 923,157
  spends); it has no settings and needs `core-dust-spends`. A name is published only when every submodule that gives a
  part of it runs: `date-map` needs `spends` and `first-coins`.

  ```ts
  CORE_DUST_SPENDS.entry({ start: 0, config: {} }),
  MOD_DUST_SPENDS.entry({ start: 0, config: {} }),
  ```

- **It serves the current ledger era only** ([private-sync/dust/era.md](private-sync/dust/era.md)): from the first
  block of ledger 9 (Mainnet 3,346,139, Preprod 3,348,434, Preview 1,572; an undeployed 2.x chain from its genesis).
  Its files, tree positions and date map count from that block, whatever height it starts at.
- **On a chain still in ledger 8** it serves nothing: every route answers `503 not-ready`, no file is written and no
  submodule is called; it starts once the chain's head is in ledger 9 and the indexer is within `startWithin` of it.
  It logs the reason once.
- **On a database whose stored blocks begin after genesis** it serves nothing either (the era's first block is not
  stored, or may not be): it logs the stored blocks' first height and why. Sync the database from height 0 to serve it.
- **Added to a database that already runs**, its entries start above the database's cursor, as `mod-shielded`'s do
  (above): each with a start above it, or with `start: 0` and the database's own history file, from which `start: 0`
  resolves to the height after the file's ([Recorded history](#recorded-history)). Whatever height its
  entry starts at, the module serves from the era's first block: its files, tree positions and date map count from
  there, read from what the core stored.
- **Its settings**, all operational: `folder` (`$HOME/.umbradb-data/mod-dust`), `startWithin` (100), `windowHeights`
  (20), `loadedHeights` (3), `recentCopies` (3), and `chunks` and `margins` per table (`paths`, `first-coins`,
  `generation-paths`), as `mod-shielded`'s.
  - `folder` is made when absent, and its default is one folder a user, as `mod-shielded`'s (above). It holds one folder
    per ledger era, `era-<first block>`, each with the era's public files, its date map and its record. Opening an era's
    folder removes the folders of other eras. The folder is
    the module's own, as `mod-shielded`'s is: a start refuses (logged, its routes answering `503 not-ready`, tried again
    at each block) a folder that holds anything but era folders, removing nothing, and checks the era's folder as
    `mod-shielded` checks its own. The public files grow with the era: about 9 bytes a Dust spend, 4 a first coin and 8
    a change of one, and 32 a full group of each tree; about 9 MB for Mainnet's era as read on 2026-11-23 (923,157
    spends, 10,392 first coins).
  - `answerBackends` and `deviceMemoryBudget`, as `mod-shielded`'s ("Answer backends", above), with the same values as
    `mod-shielded`'s in one process: the module that starts second with other values is refused.
  - **A new ledger era** (a later fork that empties the Dust state) stops what it serves and starts again at its first
    block, in a new era folder: every submodule is started again (one dropped in the earlier era too), every table is
    built again and the window holds one height. Earlier heights answer `410 era-changed`.
- **A block's budget is 1 s for all its tables.** Beyond the measured cases above (every served block of
  `first-coins` and `generation-paths` changed in one chain block: 1.7 s on the CPU), two cases pass it and are left
  for the performance work: hashing alone takes 1.24 s when Nights are spent in about 100 different groups of the
  generation tree in one block, plus about 1.1 s once when those groups' records are loaded for the first time.
- **The submodule `mod-dust-paths`** (`MOD_DUST_PATHS.entry({ start: 0, config: {} })`, no setting; it needs
  `core-dust-generations`, `core-dust-spends` and `core-ledger-state`) gives `paths`, the Dust commitment tree's group
  roots and groups, which wallets read at every sync. Its file is 32 bytes a group of 256 commitments (about 114 KB on
  Mainnet's era today, which grows by about 54,000 commitments a day). A restart restores its tree from that file; a
  first start in an era hashes every full group once on the main thread, about 12 ms a group on an Apple M4 Max (about
  44 s on Mainnet's era today), and the module answers `503 not-ready` meanwhile; a stop continues from the roots
  written. Its tree in memory holds 32 bytes a full group and the open group's 8 KB, so it does not grow with the time
  the process runs. It loads the vendored `v9` ledger package on the main thread once for both path submodules (about
  70 MB of memory). A file or a block whose root is not the stored one leaves `paths` out until a restart.
- **The submodule `mod-dust-generation-paths`** (`MOD_DUST_GENERATION_PATHS.entry({ start: 0, config: {} })`, no
  setting; it needs `core-dust-generations` and `core-ledger-state`, and its name is published only beside
  `mod-dust-first-coins`) gives `generation-paths`, the Dust generation tree's group roots and groups, which wallets
  read to pay a fee. Its file is 32 bytes a full group of 256 Nights (about 1.3 KB on Mainnet today), rewritten whole at a
  block that changes it. A restart restores its tree from that file and gives it the blocks after the file's height; a
  first start in an era gives it every block of the era from the stored rows, in ranges of 10,000 heights. Each group a
  Night of which is spent, or that fills, keeps its leaves and inner nodes in memory (24 KB) until the next restart:
  under 1 MB on Mainnet today. A file or a block whose root is not the stored one, or a group whose stored leaves do not
  hash to its root, leaves `generation-paths` out until a restart; `first-coins` stays. Its share of a block's budget
  is in the paragraph above (Nights spent in many groups of the generation tree in one block).

### `mod-dust-first-coins`: the first coins

`mod-dust-first-coins` gives `mod-dust` its first coins: the map `first-coins` (4 bytes a first coin), the table of
64-byte first-coin records a wallet reads by PIR, and the change log `first-coins-changes` (8 bytes each time a
Night is spent) ([private-sync/dust/first-coins.md](private-sync/dust/first-coins.md)). Enable it beside `mod-dust`
and `core-dust-generations`, from which it reads the first coins and their updates:

```ts
MOD_DUST_FIRST_COINS.entry({ start: 0, config: {} }),
```

- **It has no setting**: its files are in `mod-dust`'s era folder (`mod-dust-first-coins/`), and the table's chunk
  is `mod-dust`'s `chunks["first-coins"]` (110,000 records by default). It keeps no table in the database and no copy
  of the first coins beyond its two files: at a start it checks both files against the stored rows and brings each
  from its own height in pieces, then builds the table from the rows.
- **Without it** (or once it is dropped), `first-coins`, `first-coins-changes`, `generation-paths` and `date-map` are
  absent from the manifest and their routes answer `404`; `spends` and `paths` are served.
- **It stops rather than serve a wrong record**: at a stored value its record cannot hold (an initial value of 2^96
  specks or more, a Night value of 2^64 stars or more, a time before 2000-01-01 or past 2^32 − 2 seconds after it, a
  position of 2^32 or more), a first coin out of order, an update of an index the era does not have, or a count that
  is not the generation tree's, it is dropped with its names, and the log says which and where. A restart starts it
  again.
- **Its share of a block's budget**: a usual block appends to the open column block (one compile; two when a first
  coin crosses into the next block); each Night spent rewrites 4 bytes of one record, one compile for each distinct
  served block holding such a record. Mainnet today serves one block (10,410 records of 131,072), so the table's
  work is one compile a block. At the 10-million shape (12 served blocks), Nights spent in one chain block whose records
  lie in all 12 blocks cost 12 compiles one after another, about 1.7 s on the CPU with `generation-paths`' (measured
  for the table layer, above): over the 1 s budget, left for the performance work (blocks built on the GPU, or a
  table's blocks compiled in parallel); the height is published late and nothing is skipped.

## Backups

A backup is a `pg_dump` file of the indexer's database at one committed height, with UmbraDB's manifest as its first
line. Use it to move an indexer to a new server, or to start a new instance mid-chain without syncing from
genesis. Checking that two databases hold the same data is a different job: compare their contents hashes and per-table
digests (`/status`), not their backup files — two backups of equal data need not be equal byte for byte.

### Writing a backup

```sh
umbradb backup --out indexer-1774000.backup [--config umbradb.config.ts]
```

The command reads the configuration file — `--config`, or `umbradb.config.ts` in the working directory, as `umbradb
run` does — for the database and the development opt-in, and writes the file once the
backup is complete: a failed or interrupted backup leaves no file at that path, and an earlier file there is kept. It
prints the file, the height and the tool, and exits 0; it exits 1 when refused, and 2 on a wrong
argument.

- **On PostgreSQL** it runs the PostgreSQL 18 client's `pg_dump`, in the snapshot of a read that also reads the
  manifest: the backup holds exactly one committed height while the indexer goes on writing beside it. `pg_dump` is
  not a dependency of UmbraDB: install the PostgreSQL 18 client (`postgresql-client-18` on Debian and Ubuntu,
  `postgresql18` on Alpine and Fedora, `postgresql@18` with Homebrew) and put its `pg_dump` on `PATH`, or name it with
  `UMBRADB_PG_DUMP=/path/to/pg_dump`. A missing `pg_dump`, or one of another major version, fails with
  `backup-tools-missing` and says what to install. The database's parts reach `pg_dump` in libpq's environment (see
  "TLS to PostgreSQL" above), the password as `PGPASSWORD`, never on its command line.
- **On PGlite** (a development database, under the development opt-in) it runs `pg_dump` of
  `@electric-sql/pglite-tools`, which is not installed with UmbraDB either: `npm install
  @electric-sql/pglite-tools@0.4.10`, the version made for UmbraDB's PGlite 0.5.10. A PGlite directory opens in one
  process at a time: while the indexer runs on it the command refuses with `writer-lock-held`. Back a running PGlite
  indexer up through the process itself — set `backupOnSignal` and send it SIGUSR2, or set `backupAtStop`, both
  below, or, from a host program, call its handle's `backup(file)`, which runs between two blocks.

### A backup at the core's stop

Set the `core` entry's `backupAtStop` to a file path (relative to the process's working directory): right after the
core's stop height commits, the process writes a backup of that height there. A restart with the
cursor at the stop writes none while the file there is a backup of that height; a backup of another height there is
replaced once the new one is complete. A file there that is not an UmbraDB backup is never overwritten: the process
logs `backup at stop failed (backup-format-unknown)` and stays `stopped`.

### A backup of a running process (SIGUSR2)

Set the `core` entry's `backupOnSignal` to a file path (relative to the process's working directory) and send the
running process SIGUSR2 — `kill -USR2 <pid>` — to write a backup there without stopping it: the process finishes the height it is on, pauses between two heights, writes the backup of its last committed
height, and goes on from the next one. This is how to back up a running PGlite indexer from a shell; it works the same
on PostgreSQL. At startup the process logs `SIGUSR2 writes a backup to <path> at the loop's next pause
(backupOnSignal)`; for each signal it logs what it did:

- `backup on signal written to <path>: height <h>`;
- `backup on signal: <path> holds a backup of height <h> already, so none was written` — nothing committed since that
  backup;
- `backup on signal failed (<code>): …` — the file at the path is not an UmbraDB backup and is left as it is
  (`backup-format-unknown`), the tool is missing (`backup-tools-missing`), or nothing is committed yet
  (`no-committed-height`).

The file is written as `umbradb backup` writes one: under a temporary name, renamed only once complete. A SIGUSR2
while a backup is pending or being written adds none; one after the process stopped at the core's stop height writes
the backup of that height at once; a stop while a backup is written waits for it.

Without `backupOnSignal`, `umbradb run` still listens for SIGUSR2: a SIGUSR2 sent by mistake
logs `SIGUSR2 ignored: backupOnSignal is not set, so no backup is written`, writes no file, and the indexer keeps
running. While it is still starting it logs `SIGUSR2 ignored: the process is starting and has not listened for it
(backupOnSignal not set or not yet read)` instead: a process that sets `backupOnSignal` listens once its configuration
is validated, so send the signal once it has logged `SIGUSR2 writes a backup to <path> …`. A process a host program
starts with `startUmbraDB` adds no SIGUSR2 listener: it refuses `backupOnSignal` and `backupAtStop`
(`library-setting-refused`), so SIGUSR2 there does what Node.js or the host program's own handler does (by default, it
ends the process). A host program writes its backups with its handle's `backup(target)`, and can pause and resume the
loop itself with `pause()` and `resume()`.

### What a backup holds

Every table of the database, as plain SQL (`--no-owner --no-privileges`, rows as `COPY` data; on PGlite, whose
`pg_dump` adds `--inserts`, as `INSERT`s), at the manifest's height — tables
declared `deterministic: false` with their rows and their sequences' positions. A sequence is not transactional:
taken beside a running indexer on PostgreSQL, its position in the file can be ahead of its table's rows (never behind
them), so values a restored indexer gives such a column may skip some numbers.

A backup holds every row of the database, so every backup file UmbraDB writes (`umbradb backup`, at the core's stop, on
SIGUSR2, a handle's `backup(file)`) is created with mode `0600`, whatever the process's umask: its owner, the user the
indexer runs as, can read and write it; no one else can. Its temporary file has that mode from its creation, before its
first byte, and keeps it when it is renamed to the path; a file it replaces there does not pass its own mode on. Where
file modes do not apply — on Windows, where Node.js's file modes set only whether a file can be written, and on file
systems mounted without POSIX permissions — the folder's or the mount's permissions decide who can read a backup; a file
system that refuses to set the mode fails the backup, and no file is written. UmbraDB neither encrypts nor signs a
backup: storing, moving and encrypting backups, and knowing where each one came from, are the operator's (the threat
model's [Backups and restore](THREAT_MODEL.md#backups-and-restore)).

### Restoring a backup

```sh
umbradb restore indexer-1774000.backup [--config umbradb.config.ts]
```

**Restore only backups from a source you trust — your own.** A restore runs the file's SQL with the database login's
rights: a file that was changed, or written by someone else, can create functions, triggers or views, change any
table, and on a server whose login is a superuser do more than that, before any check after loading can refuse it
. The manifest's checks catch a backup from another chain or configuration, and the ledger root one whose
ledger state is not the node's; they do not make a hostile file safe to run. UmbraDB keeps it that way on purpose —
a restore runs the file's SQL with the writer's rights before its checks after loading, so restore only backups you
wrote (the threat model's [Backups and restore](THREAT_MODEL.md#backups-and-restore)).

The command restores into the configuration file's database, which must be empty — a new PostgreSQL database, or a
PGlite directory with no database in it (the command creates it, with any missing parent directory, once the checks
before loading have passed: a refused restore creates nothing). The configuration must have the backup's S, and it must
name a history file ([Recorded history](#recorded-history)) or list the entries the backup's indexer ran with up to the
backup's height (later changes, above it, are allowed). Its build must carry the versions of the modules it enables and
every migration they applied in the backup's database. The command reads the configuration's node to check the chain. It
refuses, and leaves the target as it was, when:

| Code | Why |
|---|---|
| `restore-target-not-empty` | the target holds a schema, or anything in `public` |
| `backup-format-unknown` | the file is no backup of format 1, or its SQL holds what a restore does not run (a `psql` meta-command other than `\restrict`/`\unrestrict`, a cut-off end) |
| `backup-history-mismatch` | the configuration's S or its history up to the backup's height differs from the backup's |
| `backup-build-mismatch` | the build lacks the version of an entry at the backup's height + 1, or a migration an enabled module applied |
| `backup-genesis-mismatch` | the node serves another chain |
| `backup-block-not-finalized` | the node has not finalized the backup's block, or finalized another one at its height |
| `backup-root-mismatch` | with `core-ledger-state`, the stored ledger state root at the backup's height is not the node's |

The first six are checked before anything is loaded; the last one after loading, inside the restore's one transaction,
which then rolls back. A restore interrupted halfway — a crash, a kill — leaves the target empty, and can be run again.
The restored database gets UmbraDB's module roles (created on the server if missing: the login needs `CREATEROLE`, as
for a first start) and the owners and grants a database built by migrations has. Start the indexer on it with the same
configuration: it keeps the backup's S and resumes from the backup's height + 1.

### Starting from a public snapshot

[Public snapshots](https://snapshots.umbradb.com) are backups of databases synced from block 0, one for each network.
This configuration restores Preview's: S is 0, and `history` names a file that does not exist yet.

```ts
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, coreEntry, defineConfig, MOD_CHAIN } from "umbradb";

export const modules = [MOD_CHAIN]; // the optional modules, UmbraDB's or yours

const start = 0; // a snapshot's database starts at block 0

export default defineConfig({
  history: "./umbradb.history.json", // the restore writes it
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

```sh
zstd -d <file>.backup.zst                # the page gives the file's SHA-256
npx umbradb restore <file>.backup
npx umbradb run
```

- **For Preprod or Mainnet**, change `network`, `node` and `database`: their snapshots hold tens of gigabytes, so use
  PostgreSQL.
- **The modules the snapshot ran and this file does not enable** are skipped: the restore and each start name them in
  one line. Their tables are restored and then stay as they are, up to the snapshot's height
  ([Recorded history](#recorded-history)).
- **Enable now what you will need.** A module enabled here continues the snapshot's tables without a gap. One enabled
  after the database has moved on misses the heights between.
- **`GET /contracts/…`, token metadata and unshielded outputs** need their modules enabled:
  [optional modules](configuration.md#optional-modules).

### Recorded history

A database records every revision it ran, and its configuration must normally list them all, with their versions and
data. A configuration can instead name a history file and list only the modules it enables now:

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
  the file's. Entries starting above it are kept as written.

**A recorded module without an entry in the configuration is skipped.** It stops at the file's height. It is not run or
checked, so the build need not have it, and its settings and native add-on are not needed. `umbradb restore`,
`umbradb config check` and each start name the skipped modules in one line. A module the configuration has an entry for
must be in the build (`this build has no module …`).

- **Its tables** stay in the database as they are, and backups include them. They stop at the file's height.
- **Its `on-stop-height`** does not run, since no code of it is loaded. No module UmbraDB ships has one.
- **What it stored about its users** stays too, such as the holdings sessions kept with `persistSessions`. Delete it
  yourself if it must go.
- **To enable it again**, stop the process, run `umbradb history export` and add its entry with `start: 0`. It goes on
  in its own tables from the next height, and the heights it was skipped for are missing from them. A module that cannot
  start mid-chain is refused.
- **The file must be this database's.** One that records a skipped module above the database's height, or with another
  stop than the database does, is refused. Write it again with `umbradb history export`.

## Measuring a sync: the block trace

`umbradb run` writes a block trace when its environment names a file for it:

```sh
mkdir -p run
UMBRADB_TRACE=run/trace.jsonl umbradb run [--config umbradb.config.ts]
```

| Variable | What it does |
|---|---|
| `UMBRADB_TRACE=<file>` | Writes the trace to `<file>` (relative to the working directory, in a folder that exists) and two files beside it. Unset or empty: no trace. |
| `UMBRADB_TRACE_STEPS=1` | Beside `UMBRADB_TRACE`: each height's line also holds its reclamation's count changes (`d`), new nodes (`nn`) and deleted nodes (`del`), each key by its first 6 bytes. A line is then several kB long. |

The trace only measures. A process that is not traced computes, stores, logs and sends between its threads what it
did before; a traced one stores the same tables. Only the command starts it: a host program's process
(`startUmbraDB`) is not traced. The files are appended to, so give each run a new file. Lines are written every 200
heights and when the command ends, a stop by SIGTERM or SIGINT included; a process that is killed, or that dies, loses
the lines of up to 199 heights and the worker's lines since the last write.

The command opens the three files before it starts the process, creating those that do not exist. If it cannot (the
folder does not exist, no permission), it says so on stderr and exits 1 without starting anything. A write that fails
later (a full disk) stops processing: at a flush during the sync, the process halts at the height whose line could not
be written, that height committed, with a message that ends `writing the block trace failed: <reason>`; at the
command's end, the command fails with that error.

| File | Holds |
|---|---|
| `<file>` | One JSON line per committed height: what the main thread's time went to. A height whose work after its commit (`on-after-db-write`) fails has none. A height that failed and was made again has the line of the run that committed it, and its reclamation is in `sh` once. A height whose `COMMIT` lost its answer has its line once the next run finds it committed (none if it did not commit); that line also holds what was sent until then, and no `txMs`. |
| `<file>.stmts.json` | One entry per statement text (`q`, its first 260 characters) the main thread sent on PostgreSQL: how many times it was sent (`n`, those that failed included), its client time from send to answer or failure in ms (`ms`) and its slowest call (`max`). The first 1,024 texts sent are kept by name; the statements of any other text are counted together in a last entry whose `q` is `(other statement texts)`, present once it counts one. On PGlite statements are not traced, so it is `[]`. |
| `<file>.worker.jsonl` | One JSON line per block the ledger worker applied: what the worker thread's time went to since the line before. |

**A height's line.** Times are in ms; every number is rounded to 0.001. A key is absent where its stage did not run at
that height.

| Key | What it is |
|---|---|
| `h`, `t` | The height, and the process's clock when it ended. |
| `beginMs` | The wait for the block from its source, and the height's start. |
| `prepareMs` | The points before the block's transaction (`on-fetch` to `on-compute`). It holds `applyMs` and `collectMs`. |
| `applyMs`, `tx` | The block applied by the ledger worker, as the main thread waited for it, and the block's number of transactions. |
| `rootWaitMs` | Of `applyMs`: the wait for the node's state root once the worker had answered. It is the node's time; 0 at a height whose root is not compared (`ledgerRootInterval`). |
| `collectMs` | The block's flush handed over to the reclamation, in memory. |
| `stepMs`, `evictMs` | Inside `txMs`, at `on-settle`: the reclamation of the run of blocks the height ends (one block), its reads included, and the eviction of the nodes it deletes from the worker, awaited. |
| `evictRefused` | 1 when the ledger package refused that eviction: the worker thread was ended and the block committed. |
| `reads` | The reclamation's reads, inside `txMs`, each as `[name, keys asked, ms, entries answered]`; the names are `rows`, `changed`, `missing`, `queue`, `queued`, `counts` and `references`. `missing` holds only the keys asked of the database: those the keys found stored, kept between blocks, did not answer (`knownHits`); `counts` and `references` those the copy of the counts and child lists, kept between blocks, did not hold (`copyMisses`), or with `reclamationCache.verify` every key. |
| `knownHits` | At `on-settle`: how many of the keys the reclamation must find stored the keys found stored, kept between blocks, answered without a read. Those keys are the references in the child lists the block flushed that are new or differ from the row's (a list written again as the row holds it is not checked), and the keys whose root count it raises, less the keys it flushed. |
| `knownEmptied` | 1 when the height's settle did not start from what earlier heights learned: its block did not continue the block before (a process's first height, a height made again after a failure, the height after a `COMMIT` whose answer was lost), so the keys found stored were emptied before it, or, while it ran, a key it found stored would have taken them past 500,000, which empties them before the key enters (growing to 500,000 keys empties nothing). The line of a height that commits after failed attempts has it, whatever those attempts did. |
| `copyHits`, `copyMisses` | At `on-settle`: of the keys the reclamation's `counts` and `references` reads asked, how many the copy of the counts and child lists kept between blocks held, and how many it did not; the database is asked the second (with `reclamationCache.verify`, both). Absent with `reclamationCache.keys` 0. |
| `copyEmptied` | 1 when the height's settle did not start from what earlier heights left in that copy: its block did not continue the block before, as for `knownEmptied`, or, while it ran, an update of the copy would have taken it past its bound, `reclamationCache.keys`, which empties it before the key or list enters. |
| `again`, `againMs` | On the first height after a restart, or after the worker thread was replaced: how many blocks the worker applied again to hold the state before it, and the time that took. Absent when the state was loaded by its key alone. |
| `st` | The reclamation's sizes: new, rewritten and unchanged nodes, count changes, deleted nodes, rounds, keys queued, keys unqueued, and keys whose count stays above 0. |
| `sh` | The chain of reclamation outputs: 16 hex digits of a SHA-256 over what every height so far gave, one link per run settled (its first and last heights, its net write, the keys evicted, the rounds). Two runs of the same heights whose last `sh` are equal computed the same reclamation at every height. A build that ran a reclamation step per block in `on-compute` chained other links, so its `sh` does not compare with this one's. |
| `txMs` | The block's transaction, from its `BEGIN` to its `COMMIT` answered. |
| `writeBlockMs`, `writeRefcountMs` | Inside it: the ledger state's own rows of the block (root counts, `states`, segment results, events) at `on-db-write`, and the reclamation's net write at `on-settle` (nodes, counts, queue, deleted rows). |
| `commitMs` | The client time of the last `COMMIT` sent since the line before: the block's own, unless the process committed another write after it. |
| `sqlN`, `sqlMs` | The statements the main thread sent on PostgreSQL since the line before, and their client time from send to answer or failure. A run's first line also holds the startup's statements, and a module API request's or the admin endpoints' reads during a sync count in the height then in progress. A height that does not commit drops what it counted (the statements' file keeps them). |
| `encMs`, `decMs` | Those statements' parameters encoded, and their rows decoded. |
| `rt.<type>`, `rtN.<type>` | The ledger worker's requests of that type (`apply`, `parse`, `commit`, `evict`, `load`, `release`, …): their round trips, from the post to the answer handled, and how many. |
| `backMs` | From the worker posting an answer to the main thread handling it. |
| `nodeNoticeMs`, `nodeReadMs`, `nodeReads` | The worker's requests for stored nodes: from the worker posting one to the main thread handling it, from then to the worker woken, and how many. |
| `mem` | The main thread's memory in MiB: its JavaScript heap in use, what it holds outside the heap, and the process's resident set. |
| `node` | The node requests since the line before, per method: `[calls, attempts, frames, failures]` as `/status`'s `node.calls` counts them (failures of all codes together). A height that does not commit keeps them for the next line, so the lines together hold every request until the last line; a run's first line also holds the startup's. Absent when nothing was sent since the line before. |

Later changes may add keys to a line for the work they measure; the files and the shape of a line do not change.

**A worker's line.** One per applied block; what ran since the block before is in this block's line.

| Key | What it is |
|---|---|
| `h`, `tx` | The height applied and its number of transactions. |
| `spanMs` | The thread's wall time since the line before. The requests' time and the idle time add up to it. |
| `rq.<type>`, `rqN.<type>` | The time the thread ran requests of that type, node waits included, and how many started. |
| `post.<type>` | Of `rq.<type>`: the time posting the answers. |
| `parse`, `adapterApply`, `settle` | The phases: a block's parse; the ledger package's apply, with `deserialize`, `segments`, `wellFormed`, `cost`, `stateApply`, `applySystem`, `events` and `postBlockUpdate` inside it; and what follows the apply, with `stateKey`, `stateRoot`, `summary`, `persist`, `contracts`, `release` and `flush` inside it. |
| `task.<module>.<task>` | Of `rq.tasks`: the time a module's ledger task ran (for `core-contract-logs`, `task.core-contract-logs.contract-log-sites`, its reading of the transcripts). A task's time counts in the line of the next block applied. |
| `nodeWaitMs`, `nodeWaits` | The time the thread was blocked while the main thread read stored nodes for it, and how many times. |
| `nodeGets`, `nodeGot` | The nodes the package asked its store for, and the nodes the main thread's answers carried. |
| `cacheHits` | Of `nodeGets`, the nodes the worker's node cache answered (`ledgerNodeCacheBytes`). |
| `cacheNodes`, `cacheMib` | How many nodes that cache held when the block was applied, and their bytes in MiB. |
| `reset` | On the block after a multiple of 10: the time the worker took to empty the ledger packages. |
| `node.<phase>`, `node.rq.<type>` | Of `nodeWaitMs`: what fell inside that phase, and inside a request of that type. |
| `idleMs`, `transitMs` | The time no request ran, and of it the time a request already posted had not reached the thread. |
| `queuedMs` | What the requests waited between their post and their start, less their transit. It overlaps the requests before them and is not a part of `spanMs`. |
| `gcMs`, `gcN`, `gcMajorMs` | The garbage collections of the thread's JavaScript heap that began in the span, and of them the major ones. A collection reported after its span's line was written is in a later line as `gcOf.<height>` and `gcNOf.<height>`; `gcOf.0` and `gcNOf.0`, in the thread's first line, are collections that began before its trace started. |
| `ext`, `heap`, `rss` | The thread's memory in MiB when the block was applied: what it holds outside its JavaScript heap (the ledger packages' WebAssembly memory), its JavaScript heap in use, and the process's resident set. |

**Reading a trace.** The range bench ([`bench/range/`](../bench/range/README.md)) syncs a stretch of a chain from a
copy of a database with the trace on and reads these files: speed with and without the waits for the node, each
stage's mean, statements per block, the worker thread's time, and two runs side by side.
