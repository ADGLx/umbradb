# UmbraDB 0.10.0 threat model

This covers UmbraDB's standalone Midnight indexer, its Node.js and browser processes, databases, network
services, ledger packages and backups. Its `path:line` references were checked by reading the code on 2026-10-28,
against the tree of the commit that adds this file (on `69dba1f`); the test
(`test/library-surface/threat-model.test.ts`) keeps every cited file in the tree and at least as long as the cited
line. References are relative to the repository root. Current controls are distinguished from work still planned.

## Assets and actors

| Asset | Property to protect |
|---|---|
| Database | Finalized-only, atomic block writes; reproducible module data, cursor and digests. |
| Private module data | Confidentiality of what a module keeps private in the database and its backups. |
| Secrets and keys | Database passwords, node credentials and keys held by modules. |
| Node connection | Correct chain identity, authentic peer, intact replies and continued availability. |
| Backups | Consistent height, intact contents, known origin and confidentiality where data is private. |
| Build and configuration | Reviewed executable code, checked ledger identities and recorded data settings. |

The operator controls configuration, modules, deployment, credentials and backups.
The host, database administrator and storage are trusted. Module authors supply trusted executable code,
including SQL; modules within a process are not mutually isolated. Database roles protect against mistakes,
not malicious modules (`src/db/roles.ts:26`).

Network peers and readers of exposed services can be hostile. Admin callers should be restricted to operators,
but the server does not authenticate them (`src/admin/serve.ts:65`).
The backup producer and browser hosting origin must also be trusted. Dependency producers, local patches and
build tools supply executable code within these trust domains.

The core does not manage private keys or provide TEE attestation; modules that hold keys own their key handling.
The configured Midnight node is trusted for finality and block
contents, subject to the consistency checks described below.

## Boundaries, threats and controls

### 1. Operator files and module code → process

The TypeScript configuration executes before its exported data is checked
(`src/config/load.ts:96`, `src/config/load.ts:120`). Settings validation and configuration history catch
malformed settings and changes to already processed data settings; they do not sandbox imports
(`src/config/validate.ts:680`, `src/config/history.ts:504`).
A malicious configuration or module has process privileges.

Secret-kind settings are redacted, and text redaction covers known configuration secrets and URL credentials
(`src/config/redact.ts:223`, `src/config/redact.ts:216`). Redaction cannot catch arbitrary encodings or values
unknown to configuration (`src/config/redact.ts:24`). Modules must classify secrets correctly and protect their
own logs, responses and keys.

### 2. Midnight node → process

WebSocket RPC supplies headers, extrinsics, events, metadata and ledger state
(`src/node/methods.ts:9`). Startup checks compare genesis and the stored cursor with the configured node;
conflicting finalized notifications and stored parent mismatches halt processing
(`src/backbone/core-chain/core-chain.ts:230`, `src/backbone/core-chain/core-chain.ts:257`,
`src/backbone/core-block-fetch/node-source.ts:464`,
`src/backbone/core-block-commit/core-block-commit.ts:194`).

These are consistency controls. Their trust limit, optional ledger replay check and transport exposure are
described in “The Midnight node”. Heartbeats and bounded prefetch help with stalled connections and queued work;
they do not establish that node data is honest
(`src/node/ws-socket.ts:37`, `src/backbone/core-block-fetch/node-source.ts:20`).

### 3. Runner and modules → PostgreSQL 18 or PGlite

SQL, parameters and computed block data cross into storage. The runner puts a finalized height's writes in one
transaction and checks that its cursor matches the block before commit
(`src/runner/loop.ts:701`, `src/runner/loop.ts:722`).
PostgreSQL writer sessions take the writer lock and run the durability probe
(`src/db/postgres.ts:507`, `src/db/postgres.ts:508`).
These controls depend on cooperating code and trusted database administration.

Per-module `NOLOGIN` roles, role switching and restricted routine grants limit accidental cross-module writes
(`src/db/roles.ts:452`, `src/db/roles.ts:475`, `src/db/roles.ts:476`,
`src/db/roles.ts:485`). They do not isolate hostile module code.

Canonical row encoding, primary-key order and captured changes support reproducible contents hashes and digests
(`src/determinism/contents-hash.ts:53`, `src/determinism/digest.ts:70`,
`src/backbone/core-digest/core-digest.ts:15`).
These unsigned comparisons do not protect against an administrator rewriting both data and hashes.

`database` is given as parts, never a connection string, and only its `password` is secret
(`src/config/core-settings.ts:142`, `src/config/core-settings.ts:155`, `src/config/redact.ts:129`).
Its `ssl` reaches the PostgreSQL driver as the driver reads it
(`src/db/postgres.ts:100`, `src/db/postgres.ts:571`); see “Exposure defaults and hash limits”.

### 4. Main thread ↔ ledger worker

Block bytes, requests and plain results cross a worker message channel; stored ledger node keys and bytes cross
shared memory. Native ledger objects remain in the worker
(`src/ledger/worker/host.ts:6`).
The shared memory grows to at most 256 MiB
(`src/ledger/worker/node-bridge.ts:50`).
A WASM trap marks the worker failed, fails requests and halts processing through the failed callback
(`src/ledger/worker/run.ts:102`, `src/ledger/worker/host.ts:22`).
The worker is not a security sandbox for malicious packages.

Startup now checks ledger packages before use. In `Process.#open`, startup invokes `checkLedgerPackages`
before starting the worker when the graph requires ledger parsing or replay; a graph loading no ledger package
does not invoke that check, as decided
(`src/runner/process.ts:1865`, `src/runner/process.ts:1869`, `src/runner/process.ts:1870`).
The check validates recorded manifests and their listed files, refusing unavailable `released` sources
(`src/ledger/identity.ts:200`, `src/ledger/identity.ts:168`, `src/ledger/sources.ts:24`).

Each package's `import()` also follows `checkLedgerPackage`; successful file checks are cached once per thread
(`src/ledger/load.ts:28`, `src/ledger/load.ts:31`, `src/ledger/load.ts:34`,
`src/ledger/identity.ts:190`).
This checks package identity against the build's recorded identity, not whether that code is benign.
Ledger work has no execution deadline; expensive or stalled work remains an availability risk
(`src/ledger/worker/host.ts:16`).

### 5. Module API readers → process

Optional HTTP routes and WebSocket subscriptions carry requests, parameters and module responses.
HTTP handlers read a committed snapshot with the configured PostgreSQL read timeout
(`src/runner/module-api.ts:710`).
Default limits are 1 MiB for HTTP bodies, 64 KiB for WebSocket messages and 1 MiB buffered output before a slow
subscriber is disconnected (`src/runner/api-session.ts:66`, `src/runner/api-session.ts:70`,
`src/runner/api-session.ts:72`, `src/runner/api-session.ts:303`).

A binary query route declares its own body limit, `maxRequestBytes`, which may be far above 1 MiB (a padded private
query of several megabytes) but not above 16 MiB, and its answer limit not above 64 MiB: a declaration above either is
refused at registration (`src/runner/route-binary.ts:87`, `src/runner/route-binary.ts:136`). Its body reaches the
module as bytes, never parsed by the core (`src/runner/route-binary.ts:290`). Only a binary query route takes
`maxRequestBytes`; given on another route, it is refused at registration. The route is found before the body is read,
so the body is read up to that route's limit: it is counted as it arrives and refused 413, its rest unread, the
moment it passes the limit; the connection is then closed, and a refused body is never joined
(`src/runner/api-socket.ts:273`, `src/runner/api-socket.ts:367`, `src/runner/api-session.ts:212`,
`src/runner/module-api.ts:567`). Every other route keeps the 1 MiB limit.
A body within the limit is held in memory, once, while its request runs: its pieces are released once joined
(`src/runner/api-session.ts:141`), so each request in flight to such a route holds up to its limit. A join whose
memory cannot be had is answered 500, not thrown (`src/runner/api-session.ts:139`). Nothing bounds the number of such
requests, the bytes they hold together, or a slow sender beyond Node.js's request timeout; the 1 MiB
`MAX_BUFFERED_BYTES` counts only what a WebSocket subscriber holds unsent, not request bodies
(`src/runner/api-session.ts:72`). So the bodies' memory is part of gap 4: a module should set the limit at its largest
query, and an operator who exposes such routes should bound connections in front of the listener.

A route may hold a request for the next height before its read opens, private sync's among them, for at most
`apiNextHeightWaitMs`, never above 20 seconds (`src/config/core-settings.ts:71`). A held request keeps its
connection and its body, and no database session. At most 256 are held at once, with at most 64 MiB of bodies
between them; one past either bound is answered at once (`src/runner/height-holds.ts:17`,
`src/runner/height-holds.ts:19`). One caller can take all 256 places, over one connection if it sends its
requests in a row, for as long as it stays connected: the other requests for the next height are then answered
as without the wait, and no other request is affected. A middleware of a module's own has no time limit from
the core.

A subscription may give a filter for each topic that declares one, in a `subscribe` message
(`src/runner/api-session.ts:345`). A subscribe sets a topic's whole filter and never adds to it, so a connection
makes the process hold at most one filter per declared topic, each read from one message of at most the session's
limit, 64 KiB by default. The filter's values are kept as the field's type writes them, each value given twice held
once (`src/modules/topic-filter.ts:165`), and listed under the topic's index field (`src/runner/topic-bus.ts:177`);
they are released when the connection unsubscribes from the topic or ends (`src/runner/topic-bus.ts:206`). A topic's
declaration may bound a field's values with `max` (`src/modules/topic-filter.ts:191`); the core adds no limit of its
own and nothing bounds the number of connections, so the filters' memory is part of gap 4. A subscription that does
not name the topic's index field is checked against every message of that topic at each commit, and can receive all
of them in one frame; the 1 MiB rule for a slow subscriber applies to it as to any other.

The listener supplies no authentication, authorization, TLS or WebSocket Origin policy
(`src/runner/api-socket.ts:459`, `src/runner/api-socket.ts:416`).
A handler serving private data can therefore disclose it to anyone reaching the listener.
Cross-origin answers are off unless the core entry sets `apiCorsOrigins` (`src/config/core-settings.ts:283`). With it,
pages of the listed origins, or of any origin under `"*"`, read the answers through their visitors' browsers; no
answer allows credentials, and a WebSocket upgrade is accepted from any origin, with the setting or without
(`src/runner/api-cross-origin.ts:25`, `src/runner/api-socket.ts:138`, `src/runner/api-socket.ts:416`). The setting
is no access control: a client that is not a browser reads every route either way.
Aggregate connection and subscription admission limits are also absent
(`src/runner/api-socket.ts:428`, `src/runner/api-session.ts:289`; gaps 3 and 4).

Every HTTP answer identifies the build and configuration hash. View, height and block-hash envelopes require
module use of the envelope helpers (`src/runner/api-answers.ts:57`, `src/runner/api-socket.ts:134`).
These fields neither authenticate the server nor prove its database contents.

Unexpected handler failures receive a fixed client-facing error, while the error itself reaches the reporting
callback and process log (`src/runner/module-api.ts:740`, `src/runner/process.ts:1926`).
This limits disclosure to API callers without establishing that logs contain no private values.

### 6. Admin callers → admin worker

The admin service exposes `/health/live`, `/health/ready`, `/status` and `/config`, including operational,
and module metadata (`src/admin/routes.ts:3`).
Only mounted GET routes are served. Answers use published snapshots, in a separate Node.js worker, without
database reads on the request path
(`src/admin/routes.ts:77`, `src/admin/serve.ts:67`, `src/admin/server.ts:85`).

Responses disable caching, and displayed errors use fixed messages and allowlisted details
(`src/admin/serve.ts:75`, `src/admin/errors.ts:92`, `src/admin/errors.ts:103`).
These controls reduce accidental disclosure and keep monitoring separate from database work.
They do not authorize callers or conceal metadata from the network: the HTTP request path has no authentication
(`src/admin/serve.ts:65`), and admin defaults to all interfaces
(`src/config/core-settings.ts:68`; gap 3).

### 7. Database ↔ backup file → restore target

Plain SQL and a manifest cross the filesystem boundary.
PostgreSQL dumps use the manifest read's exported snapshot; PGlite gathers facts and dump text in one exclusive
queued job (`src/backup/backup.ts:219`, `src/backup/backup.ts:205`,
`src/backup/pglite-backup.ts:78`).

Task 15.1b creates backup files owner-only from creation: `ownerOnlyFile` opens a new file with
`BACKUP_FILE_MODE` (`0600`) and applies that mode before writing, regardless of umask
(`src/backup/backup.ts:65`, `src/backup/backup.ts:94`, `src/backup/backup.ts:96`).
A refused `chmod` fails the backup and removes the temporary file; completion renames the temporary file
(`src/backup/backup.ts:95`, `src/backup/backup.ts:254`).
Where POSIX modes do not apply, folder or mount access controls determine confidentiality
(`docs/operator-guide.md:1262`).

Restore checks compatibility before loading and contents after loading
(`src/backup/restore.ts:214`, `src/backup/restore.ts:302`).
These checks do not make hostile SQL safe. Restore authority, origin and encryption are addressed in
“Backups and restore”.

### 8. Browser origin → page, workers and storage

The browser build runs its process in a dedicated worker with its own PGlite database; module API and admin calls
use a page-controlled message channel
(`browser/src/process-worker.ts:2`, `browser/src/process-worker.ts:11`).
Web Locks prevent cooperating tabs or workers from opening the same OPFS database
(`browser/src/db/web-lock.ts:83`).

The build checks each ledger version's `SHA256SUMS` against the recorded manifest hash and checks every package
file it bundles against that manifest (`browser/build.ts:168`, `browser/build.ts:180`,
`browser/build.ts:291`).
The ledger worker also hashes fetched WASM before instantiation
(`browser/src/ledger/instantiate.ts:29`, `browser/src/ledger/instantiate.ts:37`).
Displayed log lines use text content (`browser/src/page.ts:294`).

Trust in the hosting origin is separate from those checks: that origin supplies the executable bundles and
expected hashes (`browser/src/ledger/identity.ts:8`).
A compromised origin can replace both and access same-origin data. Workers and OPFS do not protect secrets
from that origin. Trust its scripts and do not bundle production secrets.
The node's acceptance of a page's WebSocket Origin is not authentication of the page's user.

### 9. Dependency producers and build pipeline → installed code

npm dependencies, vendored ledger JS/WASM, Rust crates and local patches become executable code.
The supply-chain workflow installs from the lockfile, asserts lifecycle scripts are disabled and blocks
high or critical runtime npm advisories
(`.github/workflows/supply-chain.yml:65`, `.github/workflows/supply-chain.yml:56`,
`.github/workflows/supply-chain.yml:78`; `.npmrc:8`).
Its secret scan covers full history (`.github/workflows/supply-chain.yml:39`,
`.github/workflows/supply-chain.yml:109`).

Vendored ledger sources are commit-pinned, and their build image is digest-pinned
(`vendor/ledger/v8/upstream.json:3`, `vendor/ledger/v9-rc3/upstream.json:3`,
`vendor/ledger/v9-rc5/upstream.json:3`, `vendor/ledger/v9/upstream.json:3`, `vendor/ledger/Dockerfile:16`).
CI is configured to rebuild all four carried versions on amd64 and arm64 and compare them with `SHA256SUMS`
(`.github/workflows/vendored-ledger.yml:30`, `.github/workflows/vendored-ledger.yml:44`).
Runtime and browser package checks are described above.

Pins, byte comparisons and package checks do not establish that upstream code is benign.
Vendored Rust advisory coverage and release provenance remain open.
Workflow definitions are evidence of configured controls, not evidence that this commit passed them.

## The Midnight node

The owner's resolution on 2026-10-28 adds no new check: the core trusts its one configured Midnight node
for finality and block contents.
The process constructs its node connection from that configured URL
(`src/backbone/core-chain/core-chain.ts:274`).

The checks compare configured genesis, stored genesis and cursor hashes, stored parent links, and conflicting
finalized notifications (`src/backbone/core-chain/core-chain.ts:230`,
`src/backbone/core-chain/core-chain.ts:247`, `src/backbone/core-chain/core-chain.ts:258`,
`src/backbone/core-block-commit/core-block-commit.ts:194`,
`src/backbone/core-block-fetch/node-source.ts:464`).
With `core-ledger-state`, the replayed state root must match the root served by that same node
(`src/backbone/core-ledger-state/core-ledger-state.ts:469`,
`src/backbone/core-ledger-state/core-ledger-state.ts:522`).
These checks catch an inconsistent node, not a lying one that supplies consistent answers.

Finality justifications are not verified: finalized head comes from RPC, and the block decoder retains header
and extrinsics while leaving justifications unused
(`src/node/client.ts:247`, `src/node/decode.ts:100`).
The `node` setting accepts `ws://` to any host; the socket uses the configured URL without a TLS-only policy
(`src/config/core-settings.ts:296`, `src/node/ws-socket.ts:30`).

Run or trust your own node, and use `wss://` across networks.
An authenticated channel protects the connection to that node; it does not remove trust in the node's answers.

## Backups and restore

The owner's resolution on 2026-10-28 leaves restore unchanged: restore only backups you wrote.
Restore runs the file's SQL with the database login's, or writer's, rights. The load loop executes statements
before restoring ownership and checking the loaded ledger root
(`src/backup/restore.ts:293`, `src/backup/restore.ts:298`, `src/backup/restore.ts:302`,
`src/backup/restore.ts:317`).

Before loading, restore checks the target, manifest, configuration history, migrations and chain identity
(`src/backup/restore.ts:341`, `src/backup/restore.ts:213`, `src/backup/restore.ts:211`,
`src/backup/restore.ts:224`, `src/backup/restore.ts:251`).
The splitter is a format reader, not a SQL safety policy: apart from malformed or truncated input, it refuses
`psql` meta-commands other than matching `\restrict` and `\unrestrict`, and passes a `COPY … FROM stdin`'s data
lines to the server unparsed (`src/backup/statements.ts:76`, `src/backup/statements.ts:237`,
`src/backup/statements.ts:102`, `src/backup/statements.ts:207`).
It does not restrict SQL to safe data-loading operations.

Post-load checks can refuse damaged or incompatible data, but run after the file has exercised the writer's
authority. The enclosing transaction is not a security boundary for hostile SQL
(`src/backup/restore.ts:350`, `src/backup/restore.ts:293`).
The operator guide therefore says to restore only backups from a trusted source, your own
(`docs/operator-guide.md:1274`).

The owner assigns backup origin and confidentiality to the operator.
UmbraDB neither signs nor encrypts backups: it writes a manifest and plain dump output
(`src/backup/manifest.ts:53`, `src/backup/manifest.ts:72`, `src/backup/backup.ts:172`,
`src/backup/backup.ts:246`).
The manifest's hashes identify the chain and block the backup claims; nothing checks the loaded rows against the
file's own claims, and nothing establishes who wrote the file or whether its SQL is safe.

Storing, moving and encrypting backups, and knowing their origin, are the operator's responsibilities.
A backup holds the database's rows in clear, private module data included
(`src/backup/backup.ts:247`, `docs/operator-guide.md:1258`).
Owner-only file permissions reduce local exposure; they do not provide encryption or authenticate origin.

## Exposure defaults and hash limits

The current defaults are:

- **Admin:** plain HTTP on `0.0.0.0:8081`, without caller authentication
  (`src/config/core-settings.ts:68`, `src/admin/serve.ts:81`).
- **Module API:** no listener unless `listen.api` is set; then HTTP and WebSocket
  (`src/runner/api-socket.ts:441`, `src/runner/api-socket.ts:459`,
  `src/runner/api-socket.ts:416`). Cross-origin answers only with `apiCorsOrigins`
  (`src/config/core-settings.ts:283`).
- **PostgreSQL:** the database's parts, `ssl` passed to the driver explicitly: `require` unless the host is loopback
  or a socket directory, where it is `disable` (`src/config/database.ts:66`, `src/db/postgres.ts:245`,
  `src/config/database-parts.ts:72`).
  The lockfile pins `postgres` 4.2.0.
- **API reads:** a default 30-second PostgreSQL statement and idle timeout; PGlite validates the option but does
  not apply it (`src/config/core-settings.ts:272`, `src/db/postgres.ts:369`, `src/db/pglite.ts:307`).
- **Development features:** opt-in defaults to false; PGlite requires it
  (`src/config/core-settings.ts:288`, `src/db/durability-probe.ts:10`).
- **Browser:** development opt-in, memory storage by default, optional OPFS, and a new database starting at the
  node's finalized head (`browser/src/config.ts:33`, `browser/src/page.ts:103`,
  `browser/src/db/database.ts:32`, `browser/src/process-worker.ts:152`).

Browser admin monitoring shares its process worker and can stall with it
(`browser/src/process-worker.ts:11`, `browser/src/process-worker.ts:195`).

`database` uses parts:
`{ kind: "postgres", host, port, user, password, name, ssl }`,
`{ kind: "pglite", path }` or `{ kind: "pglite", memory: true }`.
Connection strings are refused by the schema, and only `password` is secret; the host, port, user, name, `ssl` and
a PGlite `path` are shown in `/config` and the log
(`src/config/core-settings.ts:142`, `src/config/core-settings.ts:167`, `src/config/redact.ts:224`).
A process or restore that creates a PGlite directory logs the path
(`src/config/database.ts:85`).

`ssl` reaches the PostgreSQL driver. It defaults to `require`, except for `localhost`, `127.0.0.1`, `::1` and
socket-directory hosts, which default to `disable` (`src/config/database-parts.ts:72`).
A port forwarded to `localhost` therefore runs in clear unless its configuration sets `ssl`.
`require` encrypts without checking the server's identity; `verify-full` checks the certificate and host name against
Node.js's built-in roots only, with no CA setting (`src/db/postgres.ts:100`).
A server with a private CA can therefore be reached only with `require`, which an active network attacker can
impersonate. Backups hand `pg_dump` the same parts through libpq's environment, `verify-full` against the system's
roots (`src/backup/backup.ts:130`).

The configuration hash covers recorded revision identities, heights, versions, data hashes and provided table
items, including scheduled revisions. It excludes operational settings and secrets
(`src/config/history.ts:320`, `src/config/history.ts:331`).
It detects changes; it is not a credential, code attestation or contents hash.

The contents hash excludes `public`, PostgreSQL's own schemas and capture scratch tables, and does not attest
every database object (`src/determinism/module-tables.ts:5`, `src/determinism/module-tables.ts:15`).
A `deterministic: false` table contributes its schema and name but no rows
(`src/determinism/contents-hash.ts:43`).
Those tables are also excluded from change capture and digests (`src/db/change-capture.ts:116`).
Comparison requires compatible chain, configuration, modules and module inputs; hashes do not force trusted
module code to compute deterministically.

## Residual risks and scope

The operator must protect database access, host files, executable configuration, backups and TLS keys.
Module trust and database administration remain outside the protection supplied by module roles
(`src/db/roles.ts:26`). Modules that hold private data must define their own key custody, API authorization and
retention; core key handling and TEE attestation are outside scope.

The core does not authorize module API callers (`src/runner/api-socket.ts:459`).
No independent consensus verification is claimed (`src/node/decode.ts:105`).
The default browser configuration omits `core-ledger-state`, so it performs no ledger root replay check
(`browser/src/config.ts:6`).
PGlite and browser operation are development facilities, not a production privacy boundary
(`src/db/durability-probe.ts:10`, `browser/src/process-worker.ts:5`).

Resource exhaustion and node unavailability remain availability risks
(`src/runner/api-session.ts:141`, `src/ledger/worker/host.ts:16`).
The controls described here do not establish protection against a hostile host, database administrator,
module, backup producer or browser origin.

Vulnerability reporting, including the private reporting route and fallback contact, belongs in
[SECURITY.md](../SECURITY.md#disclosing-a-security-issue).

## Commit policy

What may go into this repository's git history:

- **No secret of any value is committed.** No key, seed, password or credential with any value, ever: not a mainnet
  one, not a testnet key with funds, not "for now". A file that holds a secret is generated locally, ignored by git and
  created with a restrictive mode, 0600 (only its owner reads and writes it). The Preview test wallet is the example:
  `nix/midnight-env/test-wallets/generate-test-wallet.sh` writes `preview-test-wallet.json` with mode 0600,
  `.gitignore` lists it, and only `preview-test-wallet.example.json`, which holds placeholders, is tracked (see
  `nix/midnight-env/test-wallets/README.md`).
- **One historical finding is suppressed, by its exact fingerprint.** A Preview testnet wallet,
  `nix/midnight-env/test-wallets/preview-test-wallet.json`, was committed before this policy. Preview tDUST has no
  monetary value, so the history was not rewritten, and the file's bytes stay in it. That one finding is suppressed in
  `.gitleaksignore` by its exact fingerprints (commit, path, rule and line: the file's seed and the key derived from
  it), not by a path allowlist in `.gitleaks.toml`, which would exempt the path for ever and hide a real key committed
  there later. `.gitleaks.toml` has no global path allowlist. Each of its two allowlists requires both a path and a
  value (`condition = "AND"`): the template's all-zero placeholder, only in the template, and the RFC 6455 example
  WebSocket nonce, only under `test/`.
- **CI enforces it.** The `deps` job of `.github/workflows/supply-chain.yml` runs `gitleaks detect` with
  `.gitleaks.toml` over the full git history on every pull request and every push to `main`. A new secret fails it on
  any path, the historical wallet file's included, since the suppression names the finding, not the path.

## Known gaps

1. **Database parts and TLS — fixed, as built.** The setting is parts with only `password` secret, and
   `ssl` reaches the driver; what remains is the default `disable` on loopback hosts and `verify-full`'s built-in
   roots only, both described above (`src/config/core-settings.ts:142`, `src/config/redact.ts:129`,
   `src/db/postgres.ts:100`, `src/config/database-parts.ts:72`).

2. **Ledger verification invocation — fixed, as built.** Startup checks precede the ledger worker when
   the graph loads ledger packages, checks precede package imports once per thread, and browser build checks plus
   fetched-WASM hashing are present; browser hosting-origin trust remains separate
   (`src/runner/process.ts:1869`, `src/ledger/load.ts:28`, `src/ledger/identity.ts:190`,
   `browser/build.ts:168`, `browser/build.ts:291`, `browser/src/ledger/instantiate.ts:29`).

3. **Admin and module API access policy — open.** Admin defaults to all interfaces, and HTTP services
   supply no caller authentication or WebSocket Origin policy
   (`src/config/core-settings.ts:68`,
   `src/admin/serve.ts:65`, `src/runner/api-socket.ts:459`, `src/runner/api-socket.ts:416`).

4. **Service resource bounds — open.** Connections, subscriptions, their topic filters (one per topic and
   connection, each at most one 64 KiB message) and request bodies (up to 16 MiB each on a binary
   query route) have no aggregate admission limit, PGlite read timeouts are not applied and ledger work has
   no deadline. Requests held for the next height are bounded: 256, with 64 MiB of bodies
   (`src/runner/height-holds.ts:17`, `src/runner/height-holds.ts:19`;
   `src/runner/api-socket.ts:274`, `src/runner/api-session.ts:289`, `src/db/pglite.ts:307`,
   `src/ledger/worker/host.ts:16`).

5. **Backup file mode — fixed, as built.** Files are created owner-only and set to `0600` before writing,
   with backup failure if `chmod` is refused; encryption and origin remain the operator's responsibilities
   (`src/backup/backup.ts:65`, `src/backup/backup.ts:94`, `src/backup/backup.ts:96`,
   `src/backup/backup.ts:95`).

6. **Vendored Rust advisories and release provenance — open.** Ledger rebuild comparisons do not provide
   an advisory scan of the patched crate graphs or release provenance
   (`.github/workflows/vendored-ledger.yml:44`, `.github/workflows/supply-chain.yml:78`).

7. **Commit policy — fixed, as built.** [The commit policy](#commit-policy) above holds the
   no-secrets rule and locally generated, ignored `0600` secret-file policy, with exact historical fingerprints in
   `.gitleaksignore` and full-history gitleaks configured in CI
   (`nix/midnight-env/test-wallets/generate-test-wallet.sh:170`, `.gitignore:24`, `.gitleaksignore:17`,
   `.github/workflows/supply-chain.yml:109`).
