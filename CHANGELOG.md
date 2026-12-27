# Changelog

All notable changes to UmbraDB are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.20.1] - 2026-12-27

Fixes for starting from a public snapshot, stopping, and the Docker example. Moving from 0.20.0 changes no stored data: a
database that ran 0.20.0 starts on 0.20.1 as it is.

### Changed

- `deploy/docker/compose.yaml`'s default database password is `change-me`, not `umbradb`. The logs hide the password
  wherever it appears, so with the old default every "umbradb" in them read `[redacted]`, file paths included. A volume
  created with the old default keeps that password: change it in the database, or set `POSTGRES_PASSWORD=umbradb`
  ([how](deploy/docker/README.md#the-databases-password)).

### Fixed

- A process that had read a contract's state exits after SIGTERM. The worker thread that reads states kept it alive
  until a second signal, so `docker stop` waited out its timeout and killed the container. The stop now ends that thread,
  in a host program too.
- `umbradb restore` and `umbradb run` check only the modules the configuration enables. With a `history` file, a module
  the database or the backup records and the configuration has no entry for is skipped: the build need not have it, its
  settings and native add-on are not needed, and its tables stay as they are. Both commands name the skipped modules. A
  short configuration now restores a public snapshot, with no stand-in modules for private sync
  ([Starting from a public snapshot](docs/operator-guide.md#starting-from-a-public-snapshot)).

## [0.20.0] - 2026-12-27

The changes since the `v0.10.0-rc.2` pre-release. Moving to 0.20.0 changes no stored data: a database synced by the
current `main` starts on 0.20.0 as it is.

### Breaking changes

- `GET /contracts/state` answers the state's bytes (`application/octet-stream`), not JSON: the asked block and the block
  the state was recorded at are in `X-Umbra-Block-…` and `X-Umbra-State-…` headers, the state's key is the `ETag`
  (`If-None-Match` gets a 304), and the answer is gzip-compressed for a client that takes it. `format=json` gives the
  former answer. `GET /chain/parameters` gives the ledger parameters, which only the JSON holds.
- A block context's `continues` is renamed `refetch`, with the opposite value (#60): `refetch` true means the module
  must read the block before from the database again instead of what it kept in memory. A module that read
  `!b.continues` reads `b.refetch`.
- The module API is named by area, not by module (#55): routes are served at `/<area>/…` with the id
  `<area>.<name>`, and topics are `<area>.<name>`, so a route can move between modules without breaking its clients.
  Paths lose their `/v1`. Routes and topics declare an `area` (`defineArea`, or a standard one such as `CHAIN_AREA`),
  `defineTopic` takes it first, and a route's `http` is required. Startup refuses two routes or topics of one id
  (`duplicate-api-route`) and an area given two descriptions (`conflicting-api-area`). Paths and topics moved:
  - `/mod-chain/v1/…` → `/chain/…`, and `/core-ledger-parameters/v1/parameters` → `/chain/parameters`;
  - `/mod-contracts/v1/…` → `/contracts/…`, `/mod-unshielded/v1/…` → `/unshielded/…`;
  - `/mod-shielded/…` → `/shielded/…`, `/mod-dust/…` → `/dust/…`;
  - `/token-metadata-api/v1/tokens` → `/token-metadata/tokens`;
  - `/holdings-rest-api/v1/…` → `/holdings/…` (the holdings themselves at `POST /holdings`), and
    `/holdings-evm-rpc/v1/…` → `/evm-rpc/…`;
  - topics `contracts.states`, `contracts.events`, `unshielded.changes`, `shielded.generations`, `dust.generations`.
- `GET /token-metadata/tokens` without a selector lists every token the last updated first (the position of its newest
  field), not by contract, and an earlier build's cursor of that list is refused. `token-metadata`'s migration `002`
  adds the position and its index to `tokens`, and fills it on a database already synced: no resync.
- Every list route gives 10 items when the request does not say how many: `/contracts/events`, `/contracts/states`,
  `/unshielded/outputs` and `/unshielded/changes` (100 before), `/token-metadata/tokens` (20 before), and
  `/chain/blocks` without `to` (`apiRangeHeights` heights before). The maximums are the same, and so is following
  `nextCursor` or `next` to the rest. A client that reads a whole list has to send `limit` (`to` for blocks), or it
  gets 10 items a request. The number is `DEFAULT_LIST_LIMIT`, exported for a module's own list routes (module guide
  §7).
- Module subscriptions are replaced by topics: modules declare `topics` and emit to them from `on-db-write`
  (`api.subscription` is removed), and subscribers get one frame per committed height. The WebSocket protocol changed
  to match (module guide §7, A.5).
- `core-ledger-state` stores each zswap output's preimage evidence (in its migration `001`; in `zswap_outputs` since
  the ledger events are stored by kind, below).
  A database synced by an earlier build must be synced again (see the next entry). The four vendored ledger packages
  are rebuilt with one more patch each, so their identities and the core version change.
- The core tables store each fact once. A database synced by an earlier build is refused at start with
  `migration-checksum-changed`, before any other read of it (startup checks `core-chain`'s first migration first), and
  must be synced again from an empty database:
  - no core table is partitioned by height;
  - a block's hash is stored once, in `core_block_commit.blocks`, where it is unique (a repeat halts with
    `duplicate-block-hash`). `core_block_commit.hashes` and `blocks.parent_hash` are removed: a block's parent hash is
    the hash at the height below, and block S's is `core_chain.identity.start_parent_hash`, which replaces
    `anchor_hash`;
  - the runtime versions are in `core_block_commit.runtimes`, a row at the first stored height and where the spec or
    the ledger version changes, in place of `blocks.spec_version` and `ledger_version` on every row;
  - `core_ledger_parameters.fee_prices` holds a row where the fee prices change, not one a height. The parameters
    route answers `height-not-stored` for a height after the module's stop, as below its start;
  - transaction, event, log and extrinsic positions are `integer`, `core_unshielded.outputs`' `tx_index` and
    `spent_tx_index` included. A writer given one outside 0 to 2^31 − 1 halts the block with the new halt
    `position-out-of-range`, naming the column and the value.
- The admin configuration's `anchorHash` is renamed `startHash`: block S's hash, read from `core_block_commit.blocks`.
- The four vendored ledger packages are rebuilt with one more patch each, which gives a claim's output hash
  (`claimIntentHash`; it reads and changes nothing), so their identities change again. `ParsedTransaction` has a new
  required field, `unshielded`.
- `ParsedTransaction` has a new required field, `identifiers`: the transaction's `Transaction.identifiers()` as bytes,
  `[]` for a system transaction, or `{ unread }` with why they were not read.
- `core-contract-logs-full` and `core-contract-logs-fast` are one module, `core-contract-logs` (`CORE_CONTRACT_LOGS`,
  in place of `CORE_CONTRACT_LOGS_FULL` and `CORE_CONTRACT_LOGS_FAST`), which may use `vm-logs`: with
  `core-ledger-state` it stores the ledger's logs, and without it reads them from the transcripts and starts at any
  height. Read from the transcripts, a partially successful transaction's fallible logs are taken as failed, also
  those of a segment that applied (best effort), so an unresolved site's `reason` is `not-a-literal` or `conditional`,
  no longer `partial-transaction` (`contract_logs` migration `002` changed). A database that ran either earlier module
  is refused at startup and must be synced again.
- Chain events are stored in typed tables, and each transaction's outcome on its own row. A database synced by an
  earlier build must be synced again, as above (`core-chain-events`' migration `001` changed):
  - `core_chain_events.events` is replaced by one table per kind of event, a column per field: `extrinsics`
    (`System::ExtrinsicSuccess` and `ExtrinsicFailed`), `contract_actions`, `system_transactions`,
    `cnight_transactions`, `cnight_observations`, `authority_sets` and `sessions`. An event takes its table only with
    exactly the shape the protocol defines (every field with its type and no other, no topic, its usual phase, a
    contract address with the `[v2]` tag);
  - every other event, of a name no table takes or of another shape, goes to `other_events` with its phase, pallet,
    name, fields as JSON and topics, so a runtime upgrade never stops storage. A reader of an event reads its table and
    `other_events`;
  - `Midnight::TxApplied`, `TxPartialSuccess` and `UnshieldedTokens` of the expected shape are not stored as events
    (with `core-unshielded`, `core_unshielded.outputs` holds each output `UnshieldedTokens` reports);
  - `core_block_parsed.transactions` holds each transaction's `outcome` and the `event_index` and `phase_index` of the
    chain event that placed it (null at block 0, and `phase_index` null for a system transaction applied outside an
    extrinsic). `core_tx_results.results` is removed: `core-tx-results` provides `tx-results` from `block-parsed`
    and has no table, and without `core-block-parsed` no outcome is stored;
  - an event's index under `apply-extrinsic` is `phaseIndex` (`phase_index`; only `extrinsics` has
    `extrinsic_index`): the `chain-events` item's `extrinsicIndex` and `bytes` are removed, and `block-parsed`'s
    transactions have `phaseIndex` and `outcome`;
  - `cnight_transactions.utxo_offset` is an `integer`: a value above 2^31 − 1 halts the block with
    `position-out-of-range`.
- `core-block-parsed` and `core-ledger-state` read `TxApplied`, `TxPartialSuccess`, `SystemTransactionApplied` and
  `ContractMaintain` only in the protocol's exact shape (a contract address only with the `[v2]` tag), and halt the
  block on any other with the new halt `chain-event-shape`, whose details hold the height, the event's index and its
  `Pallet::Name` (operator guide). `taggedAddress` is no longer exported, and `MIDNIGHT_SYSTEM` has no `bytes` key.
- `core-ledger-state` stores the ledger events by kind and each tree only where it changes, and the Dust tables drop
  the columns another row holds. `core-ledger-state`'s, `core-dust-spends`' and `core-dust-generations`' migration
  `001` change, so a database synced by an earlier build is refused at start with `migration-checksum-changed` and
  must be synced again from an empty database:
  - `core_ledger_state.events` is replaced by `zswap_inputs`, `zswap_outputs`, `contract_deploys` and `other_events`
    (`param-change`), each keyed `(height, tx_index, event_index)` with `logical_segment` and `physical_segment`.
    No table stores an event's serialization (`bytes`); it stays on the `ledger-events` item's events. The Dust kinds
    are stored only by the Dust modules, and ledger 8's Dust events nowhere. `event_index` keeps its numbering: the
    event's number among its transaction's ledger events, every kind but contract logs counted;
  - `contract_deploys.contract_address` is unique: a block that deploys an address already stored halts with the new
    halt `duplicate-contract-address`;
  - `core_ledger_state.states` keeps `height`, `state_key` and `state_root`. Each tree's size and root are in
    `zswap_tree`, `dust_commitment_tree` and `dust_generation_tree`, a row at the first stored height and where the
    tree changes; `treeAt(read, tree, height)` reads one, refusing a height above the committed height or outside the
    module's configuration entries;
  - `core_dust_spends.spends`, `core_dust_generations.first_coins` and `updates` gain `logical_segment` and
    `physical_segment`. `first_coins` drops `dtime` (always null) and `updates` drops `owner`, `initial_nonce` and
    `night_value` (its first coin's). `core-dust-generations` now requires `blocks` and checks each update against
    its first coin within the Dust era, halting with the new halt `dust-generation-mismatch` on a difference, on an
    update with no first coin, or on a first coin whose `dtime` is set;
  - `holdings-passport` declares its `(contract_address, height) WHERE contract_address IS NOT NULL` index on
    `zswap_inputs` and on `zswap_outputs` in place of `events`. A module declaring a `tableIndexes` entry on
    `ledger-events`' `events` table is refused at start (`invalid-declaration`): name the kind's table instead.

### Changed
- A route's JSON answer is checked and written in one pass, by a writer the core makes from the route's output schema,
  where it was copied to check it and then written. Answers and errors are the same, byte for byte. A schema with a
  part the writer does not cover (a record, a tuple, a default, a codec other than `uintText` and `bigintText`) is
  answered as before.
- A `bytea` value read from the database is checked by its length, not by a pattern: about half the time for 32 bytes,
  a sixth for 1,000.
- The README is shorter: what UmbraDB does, two quick starts, the modules, and links. Its reference parts moved to the
  new `docs/configuration.md` (every setting and module), the operator guide (the command, admin endpoints, process
  states, recorded history) and `docs/building-from-source.md` (the tests).
- A module's `version` is its own, not UmbraDB's. Every backbone part, core module and feature module declares
  `0.10.0`, and the core version's `umbradb` is the core's own version (`CORE_VERSION`, `0.10.0`), so a release that
  changes no module leaves every synced database as it is. `UMBRADB_VERSION`, the release (`0.20.0`), is what
  `X-Umbra-Version`, the API documents and backups carry; no database records it.
- The transcript reading of `core-contract-logs` is linear in a program's length (one pass), where it scanned the
  operations before each `log`.

### Added
- A route may finish its answer after its database read ended: its handler returns `afterRead(finish)` in place of its
  output, and `finish` holds no database session while it runs (module guide §7). The core's new setting
  `apiFinishTimeoutMs` (20,000 ms) bounds it, with a 504 `query-timeout`.
- A binary route may give its file `headers`, answer it gzip-compressed (`gzip`) to a client that takes it, and answer
  JSON (`json`) to an input that asks for it. A binary route and a binary query route may finish their answer after the
  read (`afterRead`), and a binary route that names its file's `ETag` before answers 304 without making the file.
  Handlers and middleware get the request's `Accept-Encoding` (module guide §7).
- `POST /contracts/state` (`getStateFields`): single values of a contract's state, each by its path of array indexes, map
  keys and Merkle tree positions, without the rest of the state. The paths and the results are those of the node's
  `midnight_queryContractState`. It also answers states recorded under ledger 8.
- `mod-contracts`' setting `stateCacheBytes` (64 MiB; 0 for none): the most bytes of contract states kept in memory,
  compressed or not.
- `mod-shielded` and `mod-dust` start without a `folder` setting: their files go to `$HOME/.umbradb-data/mod-shielded`
  and `$HOME/.umbradb-data/mod-dust`, made when absent. Processes that run at once on one machine still need a folder
  each.
- A route may list `middleware`: functions UmbraDB runs, before the request's read opens, on one object with the input,
  the route, the headers, the client's `signal` and the latest height (module guide §7). UmbraDB ships one,
  `waitForHeight`, which holds a request for exactly the next height until the module serves it, for at most
  `apiNextHeightWaitMs` (new core setting, 10,000 ms by default, 0 for none, 20,000 at most), instead of letting the
  route refuse it. At most 256 requests are held, with at most 64 MiB of bodies. A module that serves a height some time
  after its commit gives its latest one with `api.servedHeight`.
- Private sync waits for the next height: a height's manifest, a height's file, a call and a block's masks, asked for
  exactly the height after the latest, are answered once that height is served; `409 height-ahead` comes only after the
  limit. A client's timeout must be above the limit ([refusals.md](docs/private-sync/common/refusals.md)).
- Transaction lookup by identifier. The core module `core-tx-identifiers` (`CORE_TX_IDENTIFIERS`, off by default, may
  start at any height) stores each transaction's identifiers (`Transaction.identifiers()`, read by the ledger adapter
  into `ParsedTransaction.identifiers`) in `core_tx_identifiers.identifiers`, indexed by identifier.
  `mod-chain`'s `getTransaction` takes `?identifier=` as well as `?hash=`, exactly one, and finds a transaction merged
  with another, whose hash changed; without the module that lookup is refused `identifiers-unavailable`. Each
  transaction it answers gains `hash` and `identifiers` (null where the module did not run at its height), and so
  does each transaction of `getBlock` and `getBlocks` ([docs/mod-chain.md](docs/mod-chain.md)).
- `mod-chain` (`MOD_CHAIN`, a feature module without state): `GET /mod-chain/v1/transaction?hash=` (every stored
  transaction with a hash, by height, with its block, protocol version, kind, size, outcome and segment results),
  `GET /mod-chain/v1/block?height=` or `?hash=` (a block's header and transactions) and `GET /mod-chain/v1/head`
  ([docs/mod-chain.md](docs/mod-chain.md)). It declares an index on `core_block_parsed.transactions (tx_hash)`.
- A GraphQL client pointed at UmbraDB fails at once with one plain message: `mod-chain` answers `POST` and
  `GET /api/<version>/graphql` with status 200 and one GraphQL error (`UMBRADB_GRAPHQL_NOT_IMPLEMENTED`), and the
  module API's WebSocket listener completes an upgrade offering `graphql-transport-ws` or `graphql-ws` with that
  subprotocol and closes it with code 4400 and the same text. An upgrade offering other subprotocols is answered with
  the first offered, as before.
- Unshielded outputs by address, in two modules. `core-unshielded` (`CORE_UNSHIELDED`, a core module, off by default,
  from height 0 only) keeps one row per unshielded output in `core_unshielded.outputs`, inserted when the output is
  created and updated once when it is spent, and refuses a block whose spend matches no unspent row or whose created
  output is stored already. `mod-unshielded` (`MOD_UNSHIELDED`, a feature
  module without state) serves the table: `GET /mod-unshielded/v1/outputs` (every output of an address) and
  `GET /mod-unshielded/v1/changes` (those created or spent above a height; one created and spent above it is given
  twice), and the topic `mod-unshielded.changes`,
  filtered by address ([docs/mod-unshielded.md](docs/mod-unshielded.md), module guide §9, operator guide).
  An address is Midnight's Bech32m text of the configured network, `mn_addr1…` or `mn_addr_<network>1…`
  (`src/helpers/bech32m.ts`, over `@scure/base`, a new runtime dependency).
- API handlers can write: `queueWrite(sql, params?)`, in a route's context and a raw handler's third argument, writes the
  module's tables declared `deterministic: false` once the handler returned, and the answer is sent once they are
  committed. No block is needed; a write to any other table is rolled back (module guide §7).
- `mayUse` in a module declaration: items a module reads only when some part provides them. Where a provider
  is active the item counts as required (order, cycles, mid-chain starts, process items); where none is, startup
  accepts the module and the item is absent, and an index it declares on the item is built only once some part
  provides it (module guide §13). `p.provided(item)` says whether one is.
- `token-metadata` publishes `token-metadata-lookup`, a process item giving ledger tokens' usable name, symbol and
  decimals. `confidential-holdings` may use it, to fill the metadata a source left out.
- Topic filters: a topic declares the top-level fields of its message a subscriber may filter by,
  `defineTopic(name, schema, { filter, indexBy })`, and a `subscribe` gives `topics` as an object from a topic id to a
  filter. A subscriber then gets only the messages whose fields share a value with each field its filter names; the
  module's emit does not change, and the list form of `topics` keeps its meaning (module guide §7, A.5).
- `tableIndexes` in a module declaration: indexes on tables of items the module requires, which UmbraDB builds at
  startup as the table's owner, shares between modules declaring the same one, and drops once none does (module guide
  §14).
- Confidential holdings, a hub with pluggable sources and frontends: `confidential-holdings` (`CONFIDENTIAL_HOLDINGS`)
  holds sessions, opened with a credential per source and open until closed, dropping only each account's cache when it
  is idle, in memory or, with `persistSessions`, also in a table that keeps them over a restart; `holdings-oz-cft` (`HOLDINGS_OZ_CFT`) reads
  OpenZeppelin's ConfidentialFungibleToken v0.4 balances with a holder's key; `holdings-rest-api` (`HOLDINGS_REST_API`)
  serves sessions and holdings as JSON routes. `src/standards/oz-cft/` decodes the token's state and decrypts amounts
  with no ledger package, for wallets to reuse. `holdings-passport` (`HOLDINGS_PASSPORT`) reads a Passport account's
  shielded coins from its inbox with the account's X25519 secret (or several, across key rotations), matched against the chain's outputs and spends
  through a `tableIndexes` index, and its unshielded balances; `src/standards/passport/` opens inbox entries and
  derives the coins' commitments and nullifiers with no ledger package. `holdings-evm-rpc` (`HOLDINGS_EVM_RPC`) shows a
  session's holdings in MetaMask: an Ethereum JSON-RPC network whose ERC-20 tokens are the session's assets, with
  routes that bind the session to an EVM address and list its tokens, and Multicall3 at its usual address, through
  which MetaMask reads the balances. Its ABI is encoded with `ox`, a new dependency.
- `native/ipir-sp/`: a Cargo workspace holding five crates of IPIR+SP (`valargroup/ipir-sp` at `791b528`, `MIT OR
  Apache-2.0`; one file holds code of YPIR, MIT, named in `NOTICE` with its licence), copied unchanged into
  `vendor/ipir-sp/` with `vendor/ORIGIN.md`, the licence texts, `vendor/check-copy.sh`, which compares every path of
  the copy with upstream's commit, and `vendor/check-sources.sh`, which checks that every package of the lock comes
  from crates.io with a checksum. The workflow `ipir-sp.yml` runs both checks and the crates' tests, with their default
  features and with all of them as upstream does, and reports published advisories against the lock weekly. Not in
  the npm package; nothing uses it yet.
- `native/ipir-sp/patches/`: the vendored IPIR+SP crates change only through numbered patches, which `apply.sh`
  applies to a fresh archive of upstream; the copy is committed with them applied, and `vendor/check-copy.sh` now
  compares it with upstream plus the patches. The first, `NativePublicSetup::new_without_columns` in
  `ipir-native-client`, gives a table a public setup that depends on its rows but not its column count, so a table
  can gain column blocks without changing the masks of the blocks it has. Its checks (`native/ipir-sp/checks/`, run
  by `ipir-sp.yml`) compare with the values recorded when it was written, among them upstream's correctness
  certificate below 2^-128 at every recorded shape.
- `native/ipir-sp/patches/`: two more patches. 0002 carries a faster CPU compile of a column block from the NVIDIA
  benchmark, behind the Cargo feature `fast-block-compile` (off in the vendored crates, on in the checks crate), with
  upstream's code kept for the build without it; both builds give the same output words, checked by digests at 2,048
  to 32,768 rows. 0003 adds `NativeServer::compile_block` and the calls that put separately compiled column blocks into
  a table (`from_blocks`, `replace_block`, `push_block`), so a block is compiled alone and a table gains a block without
  compiling the others; tables put together this way equal whole builds byte for byte. `ipir-sp.yml` runs the tests
  and checks in both builds.
- `native/ipir-sp/patches/`: patch 0004 cuts `NativeServer::respond` into its stages (`read_request`, `first_pass`,
  `pack_response`), which give the same answers, and adds `NativeServer::take_back`, which takes changed cells, each
  named with its earlier value, back from a first pass, so the first pass of an answer at an earlier height comes from
  the current cells at one multiply-add a changed cell. `ipir-sp.yml` also runs the tests of `ipir-sp`'s native
  server, the patches' own among them, in both builds.
- `native/ipir-sp/patches/`: patch 0005 answers with a chosen packing state per column block (`pack_blocks`, and on
  `NativeServer` `pack_response_with` and `respond_earlier`, the whole answer at an earlier state), and writes a block's
  packing state to bytes and reads it back (`packing_state_to_bytes`, `packing_state_from_bytes`: 33.6 MB a block,
  under a label that names its table, block and height, refused with the reason when it belongs elsewhere); the table's
  own state is refused for a block that changed since; `replace_block` hands back the state it replaces. From a
  table followed block by block, the answers at earlier heights equal those of tables built whole at those heights.
  The client document `docs/private-sync/ipir-sp/answer-at-a-height.md` says what a wallet may assume of such an
  answer, with test vectors in `test/private-sync/vectors/answer-at-a-height/`.
- `native/ipir-sp/patches/`: patch 0006 adds two read-only accessors to `reinspiring`, `NativeSetup::gadget_masks` and
  `aggregate_masks_reference`, for a column block's compile on a GPU and its checks; no computation changes.
  `native/ipir-sp/core/src/device/` holds the host side of such a compile, taken from the NVIDIA benchmark: the
  constant tables of a table shape over three 30-bit primes (`BuildPrep`, `rns32`) and the CPU's output of each stage
  of a block's compile. Its tests show the tables equal the benchmark's byte for byte, a block compiled by a table
  gives the benchmark's digest of every output word, and each stage, also when computed from the tables alone, gives
  the benchmark's values. Nothing runs on a GPU yet; tables are compiled and answered as before.
- The wallet's IPIR+SP client: a request for one row of a table with its keys, and the decoding of the answer, for the
  profile `ipir-sp-1`. `native/ipir-sp/client/` is the Rust crate; `native/ipir-sp/wasm/` builds it into a
  WebAssembly module with a C ABI and one host import for randomness, committed as `ipir-sp-client.wasm` with its
  SHA-256. `native/ipir-sp/build.sh wasm` builds it, and `build.sh --check` rebuilds it byte for byte (run by
  `ipir-sp.yml`). `src/private-sync/ipir-sp/client/` loads it in Node and in a browser
  (`docs/private-sync/ipir-sp/wasm-client.md`) and checks its bytes against a SHA-256 compiled into the layer;
  test vectors are in `test/private-sync/vectors/ipir-sp-client/`. Decoding binds an answer to a setup and a request,
  not to a table's contents: decoded cells are unauthenticated until the caller checks them, as the document says. A
  request's state is freed by its decode. The WebAssembly is not in the npm package, and nothing in UmbraDB uses it
  yet.
- The server's IPIR+SP tables and their N-API add-on. `native/ipir-sp/core/` holds a table allocated for a capacity of
  column blocks, of which only the blocks holding records are compiled, answered and published: its cells are written
  in place, one block is compiled alone or added, several blocks are compiled aside and served together at one
  moment, and a call of 1 to 32 requests is answered at once, with the blocks served when it was made, each answer
  byte-equal to upstream's server on the same cells. Every change of what a table's answers see raises its
  generation, which answers and masks carry, so that a caller pairs an answer with the masks that decode it.
  `native/ipir-sp/node/` is the add-on, built for the host by `npm run build:native`; `src/private-sync/ipir-sp/` is
  its TypeScript layer (`load()`, `IpirSpAddon`, `IpirSpTable`). Every array a call is given is copied during the
  call; a large table is built block by block; answers run on the add-on's pool, bounded in flight per process (a
  call above the bound is refused with the kind `busy`). The add-on is optional and not in the npm package: without
  it `load()` throws an error naming the command that builds it. The request, answer and masks formats are in
  `docs/private-sync/ipir-sp/request-and-answer.md`, with vectors in `test/private-sync/vectors/ipir-sp/`; what a
  caller of the add-on may rely on is in `docs/private-sync/ipir-sp/server-addon.md`. Nothing in UmbraDB uses it
  yet.
- The IPIR+SP add-on works on two pools of threads. Answers and a block's compile run on the main pool, sized to the
  cores; full builds of a table run on a build pool of a quarter of the cores (no more than the main pool's threads)
  whose threads run at a lower priority (nice 10 on Linux, the utility QoS class on macOS), so that a rebuild gives
  way to the answers, and a build holds none of Node's own threads. A pool's builds run one after another. The design
  gives builds half the cores; in a first measurement on an Apple M4 Max, half let builds raise the answers' p99 to
  1.78 times its value alone, over its bound of 1.5, and a quarter kept it at 1.43, so a quarter is the default. On the
  final code the answers' p99 was 152.1 ms alone, 1,691.4 ms beside builds on the main pool and 111.0 ms beside builds
  on the build pool (`docs/operator-guide.md`; the results in `bench/private-sync/`). A build may be sent to the main
  pool instead (`build({ …, pool: "main" })`); the build pool's size is `load({ buildThreads })`; `pools()` reports
  each pool's threads, their priority as the system reports it and the builds running and waiting, without waiting for
  either pool. A table is the same on either pool. The add-on's interface version is now 4: build it again (`npm run
  build:native`). `bench/private-sync/build-pools.ts` measures what full builds cost the answers on each pool.
- The IPIR+SP add-on answers on a GPU. Its answer backends are `cuda` (a known name, not built in this version), `wgpu`
  (the GPU through Metal on macOS and Vulkan on Linux, running WGSL kernels: a call's requests answered in one scan of
  the table, the packing, the rounding and the packing of the answers on the device) and `cpu`. At its first use a
  process probes the backends its setting lists (`load({ backends })`, `cuda,wgpu,cpu` by default): a probe answers a
  call of 32 requests on a small table and compares the bytes with the CPU's, and the first that passes answers the
  process's tables. A table that does not fit the device or the memory budget (`load({ memoryBudget })`) goes to the
  next listed backend, and a table whose device fails, when it is told of a change or when it answers, is answered by
  the CPU from then on, each answer with a warning; every backend gives the same bytes. A call to a table on a GPU is
  answered on one of the add-on's threads for device calls, so no worker of the CPU's pool waits for a device. A step
  of a table (a block compiled again, blocks served together) returns at once and reaches the GPU whole, in one
  submission; an answer made on the GPU is made from exactly the blocks of the generation it says.
  `IpirSpAddon.backends()` gives the probe's report, `IpirSpTable.info()` the table's backend, why it is there and its
  bytes on the device. The add-on's crate builds `wgpu` by default (Cargo feature `wgpu`);
  `npm run build:native -- --no-default-features --features fast-block-compile` builds it without. The operator
  guide's "Answer backends" section has the settings and the log lines.
- The GPU backend after review. A call made before a step is answered by the GPU, the step's copy waiting for it; a call
  the CPU answers holds no thread for device calls. A table whose GPU fails is answered by the CPU until its next step
  and placed on the GPU again then, at most three times in a row; a lost device is reported by `backends()` (`lost`)
  and needs a restart of the process. A change of a table's placement is said once (`IpirSpAnswers.placement`, and
  `onWarning`), not at every answer. A buffer the GPU refuses is an error, never a panic; a build reaches the GPU a
  block at a time; the GPU's copy threads run at the process's priority; the probe holds no lock for its length. The
  GPU's tests fail with `UMBRADB_IPIR_SP_GPU_REQUIRED=1` where no adapter passes the probe, and the workflow runs them on
  a software Vulkan adapter (Mesa's lavapipe). The add-on's interface version is now 5: build it again (`npm run
  build:native`).
- The private sync table layer (`src/private-sync/tables/`, not exported from the package yet): how IPIR+SP tables
  are laid out, as pure functions the server and a wallet share. The `ipir-sp-1` profile and every byte length of a
  shape (request, answer, a column block's masks, a call, the server's memory); the shape rule, column block first,
  for records and groups of 256 leaves (a group table at most 8 column blocks wide, 4 groups a row); a record's
  table, row and columns from its key, and back, a nullifier's record (33 bytes) by its entry's position in the
  nullifier file; balanced tables (key mod N) and their splits; capacity as the next multiple of the chunk above the
  records, with the default chunks of the six tables, and what the next record does (fits, opens a block, rebuild,
  split). The
  client document `docs/private-sync/common/table-layout.md`, written from the code by
  `scripts/private-sync/table-layout-document.ts`, and its test vectors in `test/private-sync/vectors/table-layout/`.
  The private sync libraries import nothing from the rest of UmbraDB (`test/private-sync/boundary.test.ts`).
- The private sync manifest in the table layer: each sync module's names and fields described once, as data; a strict
  parser (it refuses, among others, a group table wider than 8 column blocks, more tables than a call has requests,
  and a file longer than 2^53 − 1 bytes) and a canonical writer (one writing for given values); every rule a wallet
  derives from a manifest (a record's place, the masks it downloads, the call, the setup inputs, file entries and byte
  ranges, the Dust spend file's chunks, where a wallet of a known date starts, a step back in days it draws included);
  and what a returning wallet reads again since its copy, a group table only in the half of each group that gained
  leaves (a group's record is two column blocks, leaves 0 to 127 in the first and 128 to 255 in the second), and every
  block of a unit new to it, so that it ends with the masks a fresh wallet downloads. The public nullifier file,
  `nullifiers`, holds 7 bytes a nullifier in chain order (a match being a spend), and the 33-byte nullifier record
  (bytes 7 to 31 of the nullifier, the height and the transaction's index) is read by its entry's position; the
  nullifier table is read only for a wallet's history, so a sync downloads none of its masks, and a wallet keeps none
  of them between two reads of its history. A name whose table the server stopped serving keeps its file: its entry
  holds its file's fields only, the table's absent together, and no query, mask or table derivation names it
  (`servesTable`, `queryNames`). The client document `docs/private-sync/common/manifest.md` is written
  from the code and the vectors by `scripts/private-sync/manifest-document.ts`, with its vectors in
  `test/private-sync/vectors/manifest/`.
- The private sync public files (`src/private-sync/tables/files/`, not exported from the package yet): the files a
  wallet reads by byte range, as three classes behind one interface (`PublicFile`), each a `BinaryFile` of its current
  state that a binary route serves as it is. `AppendOnlyFile` (appended at a block), `RewrittenTailFile` (a stable part
  up to a mark that only moves forward, and a tail replaced whole at each block) and `InPlaceFile` (any range changed,
  kept in memory). The `etag` is the SHA-256 of the bytes, kept incrementally so a block hashes only its new bytes (the
  file changed in place is hashed again whole); each file keeps the size and `etag` of the last 20 heights; `snapshot()`
  serves one state whatever is written meanwhile; `close()` waits for a write in progress. On disk, a record per file
  written last by rename at each height that changed the file (a block that adds nothing writes nothing to disk; a start
  reports the last height that changed the file, and the module gives again the blocks after it): a start finds the
  state before or after a block whatever step of its write failed, cuts back data past the record, and refuses data
  shorter than it or not hashing to its `etag`. The date map's writer and reader (T0, then per day a pair of unsigned
  LEB128 counters, block times in whole seconds rounded down); the writer gives a block's bytes as a step that the
  module commits once they are appended, so a block given again after a failed append gives the same bytes; the reader
  gives a date's pointer stepped back the days the wallet drew (`dateMapPointer(map, date, stepBackDays)`) and imports
  nothing of Node.js, for a Web wallet. The client documents `docs/private-sync/common/public-files.md` and
  `docs/private-sync/common/date-map.md`, and the date map's vectors in `test/private-sync/vectors/date-map/`, Mainnet's
  chain among them. The private sync libraries import nothing from the rest of UmbraDB
  (`test/private-sync/boundary.test.ts`).
- The private sync calls, masks route and refusals in the table layer. A call is full or short, the wallet's choice
  at each call: the full call is N × R requests padded with dummies drawn from a cryptographic source, so every full
  call of a name at a height is the same size whatever the wallet reads, and is sent even with nothing to read; a
  short call holds only the requests the wallet needs, as few as one, names them to each table in the route's
  `counts` parameter, and is never longer than the full one. A body is the requests alone, table by table, and its
  answer one answer a request in the same order (`callLayout`, `splitCall`, `joinAnswers`; for a wallet `planCalls`,
  `assembleCall`, `splitAnswers` and `countsParameter`). The refusals are data (`not-ready`, `chain-changed`,
  `era-changed`, `height-gone`, `height-ahead`, `bad-call`, and 404 for a name, table or block not served), checked
  in that order against a sync module's state. The two routes, `POST /:height/query/:name` and `GET
  /:height/masks/:name/:table/:block`, are returned as objects that fit the core's binary query route and binary
  route, for both sync modules, with the seams to the IPIR+SP scheme as interfaces its layer fills. Both routes
  require the `genesis` the wallet's files are of, so a wallet of a restarted chain is told `chain-changed` at any
  height. The query route's limits hold every call of a name of up to 8 tables, and a module's window
  (`servedState`) refuses a manifest that splits a name into more. The client documents `calls.md`, `masks.md` and
  `refusals.md` in `docs/private-sync/common/` are written by `scripts/private-sync/calls-documents.ts`, with their
  vectors in `test/private-sync/vectors/calls/`.
- The private sync tables follow the chain (`src/private-sync/tables/follow/`, server code that the table layer's own
  index does not export). A sync module's names are built at a start from a source of their records, at the shape of
  those records, the nullifier name among them as a name of records (a nullifier's 33-byte record at its entry's position);
  at each chain block every changed column block of every table is compiled aside, and publishing serves every table of
  every name in one synchronous call, so a call is answered with the tables of the height it read. A failure while a
  height is prepared serves nothing, and one height is prepared at a time. When a name nears a multiple of its chunk
  with another shape, or more tables, that layout is built on the add-on's build pool while the chain goes on, and
  served from the block that reaches it; a build that fails is reported and tried again after a backoff by height.
  A name no layout of 8 tables or fewer holds stops following, reported, and the others go on; its query and masks
  routes answer 404 at every height, the window's heights before its stop included (`NoTable`). The follower fills the
  query and masks routes' seams for the height it serves: a call enters when it is made, and one processed after its
  height left is refused as gone; its errors have a kind (`FollowError`), the add-on's `busy` among them. A record's
  bytes as a table's cells, and the runs of cells a change writes, are pure functions of the table layer (`cells.ts`),
  described in `docs/private-sync/common/table-layout.md`. `bench/private-sync/table-follow.ts` times a chain block's
  work at the 10-million shapes; the operator guide has the figures. Nothing in UmbraDB uses it yet.
- The IPIR+SP add-on answers a table as it was at an earlier height. A preparation gives the cells its runs replaced
  (`replaced`); a serve hands back the blocks it replaced as past blocks (`previous`: `IpirSpPastBlock`), whose compiled
  state may be let go from memory (`letGo`), is made again by the next answer that needs it, and is released with the
  block (`release`).
  `IpirSpTable.answerPast(call, { blocks, states, rows, cols, before })` answers with the first pass over the current
  cells of the blocks served then, the cells written since taken back, and each block that changed packed with its
  state of then: the answers a table built whole at that height gives, on the CPU. An answered block that changed but
  is given no state is refused; an answer takes its states when it is called, so it finishes whatever is let go or
  released after. The add-on's interface version is now 6: build it again (`npm run
  build:native`). `docs/private-sync/ipir-sp/server-addon.md` says what a caller may rely on.
- Answers at an earlier height of a table on the GPU are made on the CPU, from the cells and compiled states the table
  keeps on the host, on the main pool (never on a thread for device calls); they carry no device time and no change of
  placement (`deviceMs` and `placement` null), and leave the table's placement as it is. The add-on has the answer
  backends' exports and the answers at an earlier height together: its interface version is now 7, and an add-on
  built with either alone is refused: build it again (`npm run build:native`).
- The private sync tables answer every height of a window: the heights published since the follower started, up to
  the last 20 (`window: { heights?, loadedHeights?, recentCopies? }` of the follower; without it, the latest height
  alone).
  Each height of the window is answered as the tables built whole at that height would answer, with that height's
  shape and masks, for records appended and records rewritten in place alike: the follower keeps, per layout, the cells
  each height wrote with their values before, the blocks each height replaced (which of their states stay in memory,
  below) and the shape before each height; after a rebuild or a split the old layout answers the heights it served until they leave. What leaves is
  released at the publication that makes it leave, which says the heights that left (`left`). A call outside the
  window is `HeightLeft`; one that started inside it is finished. `view(name, height)` gives a name's shape at a height
  of the window, `window()` what the window keeps. `drop(name)` stops following a name its module no longer publishes;
  its tables and what the window keeps of it are released once the last height that published it leaves. The client document `docs/private-sync/common/window.md`, with the
  vectors `test/private-sync/vectors/window/timeline.json`; the operator guide says what the window costs.
- The private sync's copies of older heights stay in memory or are made again; none is written to disk (it was about
  480 GB a day on Mainnet). `mod-shielded` and `mod-dust` take two settings: `loadedHeights` (3 by default), the latest
  heights whose copies are always in memory, and `recentCopies` (3), how many of the others stay for each block of each
  table, the most recently used. A call that needs another waits until it is made again from the cells in memory, about a
  second, and the calls that need the same one share the work. A process makes one at a time for each of its processors,
  at most 4; a call that needs another meanwhile is refused `503 height-busy`, whose body says to ask at the latest
  height or again later (`docs/private-sync/common/refusals.md`). The fixed 512 MiB a module is gone: the two settings
  decide the memory. A `window/` folder that an earlier build left in a module's folder is no longer used: delete it.
  The add-on's interface version is now 10: build it again (`npm run build:native`). Operator guide "The tables
  following the chain" and the two modules' settings.
- On a server whose GPU answers a table, a private sync call at an earlier height is answered by the GPU too when the
  table did not change since, no longer by the CPU. The bytes are the same. A call to a table that changed or was built
  again, and every call on a server without a GPU, is answered as before.
- What both private sync modules do alike (`src/private-sync/tables/module/`, server code the table layer's own index
  does not export): a registry their submodules register with, each giving a name's file, its table or both and a
  builder the sync module calls; which names a manifest holds (every part running, the names it depends on present);
  a start within a distance of the chain's head, after which a generation is published at every height behind the
  after-commit callback, in order, each in one read: the submodules' blocks, the date map's step, the tables
  prepared, then the tables served and the module's state replaced in one synchronous turn, so a request is answered
  from one generation whole. Every height of the follower's window (the last 20 since the start) is served: its
  manifest with the bytes it was published with, and its calls and masks answered as the tables were then. A submodule that fails is dropped with the names that depend on it,
  their tables released once the last height that published them leaves the window; any other failure publishes nothing and the height is tried again. A line at the end of each start gives each running submodule's time, the date map's and the tables'. The module's record in its folder (`module.json`)
  empties what the module owns there (its record, `date-map/`, its submodules' folders) when the folder is
  of another chain at a start, and nothing else; a folder that holds another module's record, or no record and
  anything the module does not own, refuses the start. The manifest routes (`GET /manifest`, `GET /:height/manifest`) and the file route
  (`GET /file/:name`, 8 MiB an answer), and the `generations` topic's message, one per generation published, sent in a
  later block's frame and kept until a frame that carried it commits. The
  client documents `docs/private-sync/common/generations.md` and `generations-topic.md`, with their vectors in
  `test/private-sync/vectors/generations/`.
- `mod-shielded` (`MOD_SHIELDED`), private shielded sync, a public module off by default: a generation at every
  height once the committed height is within `startWithin` (100) of the chain's head, its manifest, public files and
  IPIR+SP tables served under `/mod-shielded` at every height of its window (`windowHeights`, 20), and the topic
  `mod-shielded.generations`. It writes no table: its state is its `folder` of files (the window's among them) and its
  tables in memory. Its names come from submodules, which require its `process` item
  `mod-shielded-registry` and register with it; with none it publishes a manifest with no name. It needs the IPIR+SP
  add-on (startup is refused without it), `core-ledger-parameters`, and a database synced from height 0. It logs the
  add-on's report of its answer backends once at start and each of the add-on's warnings. Module guide §18, operator
  guide "Private shielded sync".
- `mod-shielded-commitments` (`MOD_SHIELDED_COMMITMENTS`), a submodule of `mod-shielded`: the commitments file,
  `GET /mod-shielded/file/commitments`, one 36-byte entry per shielded output in tree order (the point of its
  ciphertext and the first 4 bytes of element 0, zeros for an output without a ciphertext), read from the stored
  outputs, and the date map's first column. A start checks the file against the chain and brings it to the start's
  height in pieces; each block appends its outputs' entries and gives them to the `generations` topic's message. The
  name is published once its table's submodule runs too. The entry's codec (`commitmentEntry`, `commitmentEntryParts`)
  is in the table layer's pure index. Client documents `docs/private-sync/shielded/commitments-file.md` and `scan.md`,
  with their vectors in `test/private-sync/vectors/commitments-file/`; `scan.md` gives Poseidon's every constant, with
  its parameters and hashes in `test/private-sync/vectors/poseidon/`.
- `mod-shielded-outputs` (`MOD_SHIELDED_OUTPUTS`), a submodule of `mod-shielded`: the table part of `commitments`, one
  98-byte read record per shielded output by tree position (the commitment's first 16 bytes and the ciphertext's
  elements 1 to 5 shortened to 82 bytes, zeros for an output without a ciphertext), which a wallet reads by PIR for each
  match of its scan, decrypts with its own pads and checks against the commitment. Its source reads the stored outputs
  by position, in pieces, the block holding a position found by a search over the stored tree sizes; it writes
  nothing. The record's codec (`readRecord`, `readRecordParts`, `rebuildElements`) is in the table layer's pure index.
  Client document `docs/private-sync/shielded/read-record.md`, with its vectors in
  `test/private-sync/vectors/read-record/`.
- `mod-shielded-nullifiers` (`MOD_SHIELDED_NULLIFIERS`), a submodule of `mod-shielded` that gives its name
  `nullifiers`: the public file of 7 bytes a shielded nullifier in chain order, which tells a wallet its spends with no
  request, and the table whose record i (33 bytes: the nullifier's bytes 7 to 31, the height, the transaction's index)
  is entry i's, read by PIR for where a coin was spent. Written from the `zswap-input` rows `core-ledger-state` stores;
  no table, setting or route of its own. In the table layer, `nullifierMatches` gives every entry of a range that a
  coin's nullifier matches (two nullifiers can share 7 bytes) and `settleNullifier` settles the coin from the records
  of all of them. The client documents `docs/private-sync/shielded/nullifier-file.md` and `nullifier-record.md`.
- `mod-shielded-paths` (`MOD_SHIELDED_PATHS`), shielded Merkle path PIR, a submodule of `mod-shielded`, off by
  default: both parts of the name `paths`, the file of the full groups' roots (32 bytes a group of 256 commitments)
  and the PIR table of groups (a group's 256 commitments, 8,192 bytes, in one row as two column blocks), with the
  tree's `root` and the open group's `openRoot` in each manifest; `paths` is published only beside `commitments`. It
  holds the tree in memory with the ledger's hash (the vendored `v9` package, loaded on the main thread): the full
  groups' roots and the open group's record, a full group's record dropped when the group fills (the Merkle library's
  new `GroupedTree` option `dropFullRecords`). It reads the
  shielded outputs and roots `core-ledger-state` stored, refuses a block or a start whose root is not the stored one
  (`paths` then leaves the manifest), and keeps no table. Its builder, the tree with its file of group roots and its
  table's source over a tree's stored rows, is the module library's (`src/private-sync/tables/module/paths/`), for
  the other trees that only grow; the module gives it the Zswap tree's rows and the ledger's hash. The client document
  is `docs/private-sync/shielded/path.md`, with its vectors in `test/private-sync/vectors/shielded-path/`.
- The library of a sync module, for Dust: the files served may begin at a ledger era's first block (`filesFrom` of the
  chain's facts), where the builders, the date map and the module's record begin; at a height where nothing is served
  the module waits and writes nothing; a new era starts the module again in a folder of its own (`folderOf`), every
  submodule with it (one dropped in the earlier era too), and a height below it is `410 era-changed`. A file served
  beside a name's own with no manifest entry (`spends-chunks` with `spends`), and names published together
  (`first-coins` with `first-coins-changes`). The module's record now holds the files' first block: a folder written
  before is emptied once at its next start.
- `mod-dust` (`MOD_DUST`), private Dust sync, a public module off by default, as `mod-shielded` on the same library
  (served under `/mod-dust`, the topic `mod-dust.generations`, its submodules registering with its `process` item
  `mod-dust-registry`), for the current ledger era only: nothing is served before ledger 9, the files, tree positions
  and date map count from the era's first block, which the manifest names with the Dust parameters in force, and the
  era's files live in a folder of their own (`era-<first block>`); a start is refused on a folder that holds anything
  but those, and each is checked as `mod-shielded`'s folder is. It needs the IPIR+SP add-on and
  `core-ledger-parameters`, not `mod-shielded`. It logs the add-on's report of its answer backends once at start and
  each of the add-on's warnings, as `mod-shielded` does. The client documents `docs/private-sync/dust/era.md`,
  `manifest-fields.md` and `generations-topic.md`, with the vector `test/private-sync/vectors/dust-generations/era.json`.
  Module guide §18, operator guide "Private Dust sync".
- `mod-dust-spends` (`MOD_DUST_SPENDS`), a submodule of `mod-dust`: the Dust spend file, `GET /mod-dust/file/spends`,
  every Dust spend of the ledger era as an entry of about 9 bytes (the nullifier's first 4 bytes, the declared time,
  the fee, the new coin's position) in chunks of 4,096 (`PSSDUST1`), the full chunks never rewritten and the chunk
  still filling rewritten as spends arrive, with its index `GET /mod-dust/file/spends-chunks` (8 bytes a chunk, where
  it starts), read from the stored spends of `core-dust-spends`, and the date map's first column. A start checks both
  files against the chain and brings them to the start's height in pieces; each block gives the `generations` topic
  its entries alone as a chunk. The chunk's codec (`encodeSpendChunk`, `decodeSpendChunk`, `findSpendPrefix`, …) and
  the index's reader (`spendIndexStarts(bytes, firstChunk)`, the whole index or the part a returning wallet reads from
  its chunk) are in the table layer's pure index. Client document `docs/private-sync/dust/spend-file.md`, with its
  vectors in `test/private-sync/vectors/dust-spends/`.
- `mod-dust-first-coins` (`MOD_DUST_FIRST_COINS`), `mod-dust`'s first coins, a public module off by default: the map
  `first-coins` (4 bytes a first coin, bytes 0 to 3 of its owner's Dust public key, entry i for generation index i),
  the table of 64-byte first-coin records a wallet reads by PIR (the Night output's initial nonce, the initial value,
  the creation time, the commitment position, the Night value and the time it was spent, the times in seconds since
  2000-01-01), and the change log `first-coins-changes` (8 bytes each time a record's spent time changes in place),
  from the rows of `core-dust-generations`. A stored value the record cannot hold drops it with its names. The formats
  are the table layer's (`dust-first-coins.ts`); the client document `docs/private-sync/dust/first-coins.md`, with the
  vectors under `test/private-sync/vectors/first-coins/`. Operator guide "Private Dust sync".
- `mod-dust-paths` (`MOD_DUST_PATHS`), Dust commitment PIR, a submodule of `mod-dust`, off by default: both parts of
  the name `paths`, the file of the Dust commitment tree's full groups' roots and the PIR table of its groups of 256
  commitments, with the tree's size (`leaves`), `root` and `openRoot` in each manifest. A wallet reads its chains' last
  coins' groups at every sync to check them (the slot holds the commitment it computes, all 32 bytes) and takes the
  same record's lower siblings to pay a fee. It reads the first coins' and spends' commitments and the roots the core
  stored (it requires `core-dust-generations`, `core-dust-spends` and `core-ledger-state`), starts its tree empty at
  the ledger era's first block, refuses a block or a start whose root is not the stored one, and keeps no table. The
  module library's path builder now takes the era's first block (no row below it is read), gives `leaves` when asked,
  and exports its parts for a second builder (`src/private-sync/tables/module/paths/parts.ts`); the ledger's tree hash
  is loaded once for both path modules (`src/ledger/tree-hash.ts`). The client document is
  `docs/private-sync/dust/commitment-path.md`, with its vectors in `test/private-sync/vectors/dust-commitment-path/`.
- `mod-dust-generation-paths` (`MOD_DUST_GENERATION_PATHS`), generation path PIR, a submodule of `mod-dust`, off by
  default: both parts of the name `generation-paths`, the file of the Dust generation tree's full groups' roots, changed
  in place when a Night of a full group is spent, and the PIR table of its groups of 256 leaves, with `root`, `openRoot`
  and `changed` in each manifest. A leaf is the hash of a Night's generation record, rewritten when the Night is spent;
  the tree's size is `first-coins.entries`, so the name is published only with the first coins. A wallet reads its first
  coin's group to pay a fee, checks its slot against the leaf it hashes from its own first-coin record and key, and
  assembles the path without a memo. It reads the leaves and roots the core stored (it requires `core-dust-generations`
  and `core-ledger-state`), refuses a block or a start whose root is not the stored one, and keeps no table. The module
  library gains the builder of a tree whose leaves change in place (`InPlacePathsBuilder`,
  `src/private-sync/tables/module/paths/in-place.ts`): its file an `InPlaceFile`, a full group's leaves loaded from the
  rows the first time one is rewritten. The client document is `docs/private-sync/dust/generation-path.md`, with its
  vectors in `test/private-sync/vectors/dust-generation-path/`.
- The private sync client documents put together: `docs/private-sync/README.md`, an index with the reading order, each
  wallet task's steps linked to the sections that define them, the generated pages, the open items and a glossary; one
  page per part listing its documents in reading order (`common/`, `ipir-sp/`, `shielded/`, `dust/`);
  `what-is-authenticated.md`, for each kind of record what checks it, what it leaves unshown and what a wallet cannot
  detect; and `reaching-a-server.md`, the routes, the genesis check with Preprod's genesis, Preprod's Dust era, a
  first-contact sequence and how to run a server of one's own (no public address is published yet). The vectors bundle:
  `test/private-sync/vectors/bundle.json` lists every vectors folder with the item of the specification's list of
  vectors it serves, its documents, the files that read it, how it is written, and each file's length and SHA-256;
  `README.md` beside it presents the list; both are written by `scripts/private-sync/vectors-bundle.ts`. The tests:
  the documents as one set (`test/private-sync/documents.test.ts`: links and anchors, every page and vectors folder
  reached from the index, a page for every format, one name for each thing, sizes equal to the table layer's, no
  leftover of the earlier nullifier file, no decoded answer called authenticated, no network rule on a client page, no
  invented address), the bundle (`vectors-bundle.test.ts`), the two script-written vector sets written again and
  compared (`vectors-writers.test.ts`), and the first contact against a test listener of both sync modules, or against
  the server `UMBRADB_PRIVATE_SYNC_SERVER` names (`first-contact.test.ts`, `first-contact-addon.test.ts`).
- A zswap output's preimage evidence: `LedgerEvent` (now a type of the package entry, with `ZswapEvidence`) has
  `evidence` (`ciphertext`, `public` or `none` for a `zswap-output`, null for every other kind) and `ciphertext` (for
  `ciphertext` evidence, its 224 bytes: the sender's point in its 32-byte compressed encoding, then six elements, each
  a 32-byte little-endian integer; null otherwise), and `core_ledger_state.events` stores both as columns of the same
  names, with constraints that keep them consistent. Each vendored ledger package exposes the evidence the ledger's
  event holds (`vendor/ledger/<version>/patches/*-ledger-wasm-zswap-output-evidence.patch`). The format is in
  `docs/private-sync/shielded/output-ciphertext.md`.
- A Dust event's values: a `LedgerEvent` of a Dust kind applied with ledger 9 or later has `dust`
  (`DustEventFields`: `DustSpend`, `DustFirstCoin`, `DustGenerationUpdate`), read by the ledger adapter with the block's
  package, null for every other event and for every event of ledger 8. What the event does not carry is computed: a
  first coin's commitment, a generation record's leaf; an update's generation index is read from its path. A field the
  package gives in another form does not fail the apply: the event carries the reason, naming the field
  (`UnreadDustFields`), and both Dust modules refuse its block with it. Where the ledger makes two of an event's values
  agree (a first coin's owner and initial nonce and its record's, its `seq`; an update's `dtime`, path length, carried
  and computed leaf), both are carried as the event has them, and the apply does not check them.
- Two core modules, off by default, store those values (they need `core-ledger-state` and start only at 0 or from a
  backup): `core-dust-spends` (`core_dust_spends.spends`; item `dust-spends`, `dustSpendsItemOf`, `DustSpendRow`) and
  `core-dust-generations` (`core_dust_generations.first_coins` and `.updates`; item `dust-generations`,
  `dustGenerationsItemOf`, `DustGenerations`, `DustFirstCoinRow`, `DustGenerationUpdateRow`), each row keyed as its
  event's row of `core_ledger_state.events`; a block of ledger 8 has none. `core-dust-generations` fails a block whose
  first coin or update disagrees with itself as the ledger never makes it, naming the event and the field, so such a
  block stops only a server that runs it. The formats are in `docs/private-sync/dust/events.md`, with a vector under
  `test/private-sync/vectors/dust-events/`.
- The ledger parameters' values: the ledger adapter reads the parameters after each block with the block's package
  (`ApplyOutput.parameterValues`): `global_ttl`, which no package exposes, and the fee prices from the parameters'
  serialization, checked against the package, and the Dust parameters from its accessors. `core-ledger-state`'s
  `ledger-state` item carries them beside the bytes (`LedgerStateItem.parameterValues`). Parameters the adapter cannot
  read do not fail the apply; the reason is carried instead (a WebAssembly trap still ends the ledger worker).
- A core module, off by default, `core-ledger-parameters` (needs `core-ledger-state`; starts only at 0 or from a
  backup): the parameters in force after the block at each height. `global_ttl` as the parameters hold it, the shielded
  root window (3,600 at a ledger 8 height, fixed in its code; `global_ttl` from ledger 9 on), the Dust parameters and
  the rest but the fee prices are kept in in-memory maps from the height each takes effect at, with a backup table of
  one row a change (`core_ledger_parameters.changes`); the fee prices are stored per height
  (`core_ledger_parameters.fee_prices`); the latest parameters are cached. Its route
  `GET /core-ledger-parameters/v1/parameters` (`?height=`) answers `globalTtl`, `shieldedRootTtl`, the Dust parameters,
  the fee prices and the whole parameters a wallet prices a transaction with; its `block` item `ledger-parameters`
  (`ledgerParametersItemOf`, `LedgerParametersAt`) and `process` item (`ledgerParameterReaderOf`,
  `LedgerParameterReader`) give them to other modules, with the types `DustParameterValues` and `FeePriceValues`. The
  route is in `docs/private-sync/common/parameters.md`, with a vector under `test/private-sync/vectors/parameters/`.
  The exported surface is 115 names, 50 values and 65 types.
- The private sync Merkle library (`src/private-sync/merkle/`, internal): a ledger tree (the Zswap commitment tree, the
  Dust commitment and generation trees) kept as groups of 256 positions. The server's half, `GroupedTree`, takes a
  block's appends and, for the generation tree, values rewritten in place, hashing only what changed, and gives each
  group's 8,192-byte record, the full groups' roots, the open group's root and the tree's root; it is restored from the
  full groups' roots and the open group's values. The wallet's half, `merklePath`, assembles a position's 32 siblings
  from its group's record and those roots and checks them against the published root; an `UpperMemo` keeps the
  subtrees of full groups between calls for one named append-only tree, is refused for another tree and for the
  generation tree, and keeps a node only from a call that led to the expected root. The hash is passed in;
  `ledgerTreeHash` (`src/ledger/merkle-hash.ts`) gives the vendored ledger's, with `generationValue` for a Dust
  generation record. The format is in `docs/private-sync/common/merkle-path.md`, with vectors under
  `test/private-sync/vectors/merkle-path/`.

- API documentation: the core setting `apiDocs` serves an OpenAPI 3.1 document of every route at `/openapi.json` and an
  AsyncAPI 3.0 document of the WebSocket topics at `/asyncapi.json` (`"spec"`), or those and vendored Swagger UI and
  AsyncAPI pages at `/docs` and `/docs/events` (`"ui"`). Off by default. Binary routes may declare a `contentType`, and
  topics a `description`, for the documents.
- Binary routes (`defineBinaryRoute`, `api.binaryRoute`): API endpoints that serve all or part of a file, with byte
  ranges, an `ETag`, and a per-route answer size limit. They answer RFC 9110's conditional requests in its order:
  the answer without them first (a `416`, or a `429` for a whole file over the limit, is sent as it is), then
  `If-Match` (`412`), `If-None-Match` (`304`, no body) and `If-Range` (a range of another version is ignored, and the
  whole file sent). One range over the limit is answered `206` with its first bytes up to the limit, its
  `Content-Range` naming them, so a client reads a large file from any byte to its end with `bytes=<n>-`.
- Binary query routes (`defineBinaryQueryRoute`, `api.binaryQueryRoute`): API endpoints that take a body of bytes by
  `POST` and answer bytes, with path and query parameters checked as a `GET`'s and a per-route body limit,
  `maxRequestBytes`, that may be above the 1 MiB default, up to 16 MiB (64 MiB for `maxAnswerBytes`; a declaration
  above either, or a `maxRequestBytes` on another kind of route, is refused at startup). The module API now finds the
  route before it reads a body, to read it up to that route's limit; a body over the limit is answered 413
  `request-too-large` the moment it passes it, as before, on the listener, the handlers a host mounts and the
  fetch-style handler, and is never joined. A body within the limit is held once while its handler runs, its pieces
  released once joined; one whose memory cannot be had is answered 500 `internal-error`. Every other route keeps
  1 MiB.
- `RouteError` takes an HTTP hint, `new RouteError(kind, code, message, { http: { status, headers?, body? } })`, so a
  route can refuse with a status its kind does not give (410, 409 with `Retry-After`), headers beside the core's and a
  JSON body of its own; other transports still write the kind. A header the core or Node.js writes, one that changes
  how the answer is carried (`Content-Encoding`, `TE`, `Trailer`, `Upgrade`) and `__proto__` are refused when the
  error is made.
- Cross-origin answers on the module API's listener, off by default: the core entry's operational setting
  `apiCorsOrigins`, `"*"` or a list of origins as a browser sends them (`["https://wallet.example"]`), lets web pages of
  those origins call the server from a browser. A preflight from an allowed origin on a served path is answered 204
  with the path's methods, the request headers the routes read (`Content-Type`, `If-Match`, `If-None-Match`,
  `If-Range`, `Range`) and `Access-Control-Max-Age: 7200`; every answer to an allowed origin carries
  `Access-Control-Allow-Origin` and `Access-Control-Expose-Headers`, and every answer carries `Vary: Origin`. Without
  the setting no answer changes. The WebSocket's upgrade, the mounted handlers and the admin listener are unchanged
  (operator guide, "Web pages on another origin").
- Recorded history files: a configuration's `history: "<file>"` supplies every revision the database ran up to the
  file's height, so the configuration lists only what it runs now. `umbradb restore` writes the backup's history there
  once it commits, refusing with `backup-history-mismatch` when the file holds another history unless given
  `--overwrite-history`; `umbradb history export` writes the database's own. The configuration's entries continue the
  recorded revisions when unchanged, and otherwise start at the height after the file's; a recorded module it no
  longer lists stops at that height. A module's stop may now be added at the cursor.

- Routes for a module's API (`src/modules/route.ts`): `defineRoute({ name, input, output, http?, handle })` declares
  one operation with zod schemas and no transport, and `api.route(route)` registers it from `on-start-api`. The core
  keeps every route with its schemas as JSON Schema and serves it over HTTP under `/<module-id>` (`POST
  /<module-id>/<name>` unless `http` gives a method and path). A `GET`'s parameters are read as the numbers and
  booleans the input schema asks for; the input is checked before the handler runs (400 `invalid-request`, naming
  paths and rules, never values) and the output before it is sent (a wrong one is the module API's 500). A handler
  refuses with `RouteError(kind, code, message)`, each kind having its HTTP status; each answer is read at one
  committed height with the chain-data headers, as ASCII-escaped JSON. `bigintText()` (at most 78 digits) and
  `uintText(bits)` (up to 256 bits) are schemas of integers beyond 2^53: a `bigint` to the handler, digits in a string
  to a client (a JSON number is taken too). A route's numbers are read exactly: an integer however it is written, and
  never a fraction rounded to one. `pageCursor(schema)` gives keyset pages' opaque cursors. `api.http` stays for raw
  HTTP handlers. The module API's 404 and 405 messages no longer repeat the request's method and path. The
  `stats-module` and `try-module` examples' APIs are routes.
- MIP-0018 token metadata as two public modules: `token-metadata` (`TOKEN_METADATA`) creates, fills and guards its
  tables. Added to a database that already ran, it starts when the stored contract logs hold no MIP-0018 event below
  its start, and is refused otherwise with `TokenMetadataStartAfterDatabase` as the cause;
  `token-metadata-api` (`TOKEN_METADATA_API`) serves them on one route, `getTokens` (`GET
  /token-metadata-api/v1/tokens`, `docs/token-metadata-api.md`), whose query parameters select tokens by colors,
  contract, domain separator and kind, and which lists every token, a page at a time, without any. Its bytes are `0x` lowercase hex and its heights and `UInt` values digits in a string.
  `TokenMetadataRevisionGap` is the cause of a refused gap between its revisions.
- `contractLogsItemOf` and `unresolvedLogSitesOf`, with the types `ContractLog` and `UnresolvedLogSite`: a module's
  reads of the `contract-logs` item. The exported surface is 84 names, 40 values and 44 types.
- A module declaration's optional `latestStarts` (`{ [network]: height }`): a new database whose start would be above
  an enabled module's height on its network starts there, with the entries starting with it; the process logs the
  move and `umbradb config check` notes it. `token-metadata` declares each official network's first block with
  contract logs, so every new database holds every MIP-0018 event.
- The network `undeployed`, Midnight's local standalone node, beside `mainnet`, `preprod`, `preview` and `stagenet`.
  Each local chain has its own block 0, so the build records no genesis hash for it: a new database takes its node's
  and records it, and every later start is held to the recorded one (`genesis-mismatch` for a node restarted from a
  new genesis). Its ledger table is the official networks'. `token-metadata`'s latest start on it is 0.
- Node call counts: the node client counts, per method, the calls made, the tries sent, the frames they went in and
  the calls that failed, by code. `/status` shows them as `node.calls` and the batches as `node.batches`
  (`{ frames, refused }`); the block trace (`UMBRADB_TRACE`) adds a `node` key to each height's line.
  `scripts/call-budget/count.ts` replays a recorded tape through the tape node and prints the calls per method and
  per block, the frames, and a fingerprint of the stored tables.
- Core settings `ledgerRootInterval` (default 600) and `nodeBatchBlocks` (default 8), both operational. Set both to 1
  for the previous behaviour.
- The sync modules' answer-backend settings: `mod-shielded` and `mod-dust` take `answerBackends`, the IPIR+SP add-on's
  answer backends to try, in order, and `deviceMemoryBudget`, the bytes it may hold on a GPU, both operational and
  passed to the add-on's `load` (`backends`, `memoryBudget`); without them the add-on's defaults hold. A list of one
  backend forces it, the process building no table where it fails its probe; one backend followed by `cpu` uses it
  where it passes. The add-on has one setting a process: a start whose two sync modules give different values is
  refused at the second module's start, naming both. The add-on knows a fourth answer backend, `metal` (Apple GPUs
  through Metal, natively, below), and tries `cuda,metal,wgpu,cpu` by default; a backend not built is reported
  `not-built` and the next listed one is probed. The add-on's interface version is now 8: build it again (`npm run
  build:native`). Operator guide "Answer backends" and the two modules' settings.
- The IPIR+SP add-on's `metal` answer backend: Apple GPUs through Metal, called directly, with the NVIDIA benchmark's
  Metal fetch kernels (`native/ipir-sp/core/src/metal/`, compiled by the GPU's driver at the probe): a call's first
  pass for all its requests in one dispatch, the packing product of every block in one, the rounding on the GPU, the
  answers packed by the host as the CPU's. Built by default on macOS (Cargo feature `metal`; on Linux it is not
  built), it is tried before `wgpu`, gives the CPU's bytes at every shape the tests run, and a table it does not take,
  a call it fails or a lost device goes to the next listed backend as with `wgpu`; `["wgpu", "cpu"]` keeps a Mac on
  `wgpu`. On an M4 Max a call of 32 through the add-on took 15.4 ms (`wgpu` 17.3, the CPU 64.8) at 4,096 × 12,288 and
  53.9 ms (`wgpu` 71.8, the CPU 393) at 14,336 × 34,816. Its host code uses the `objc2` bindings `wgpu` already
  brings: no new package. `native/ipir-sp/core/src/device/call.rs` holds how a native backend lays a call out on its
  device (the benchmark's planner and request layout), for the CUDA backend too. The add-on's test hooks
  (`testing.injectFault`, `testing.uploads`) act on the process's first device backend, `metal` or `wgpu`.
- The IPIR+SP add-on's `cuda` answer backend: NVIDIA cards through CUDA, called directly, with the NVIDIA benchmark's
  CUDA fetch kernels (`native/ipir-sp/core/src/cuda/`, compiled by NVRTC at the probe): a call's first pass for all its
  requests in one launch, the packing product of every block in one, the rounding on the card, the answers packed by
  the host as the CPU's. `npm run build:native` builds it on a Linux host where it finds NVRTC, with the bindings of
  that NVRTC's CUDA release (Cargo feature `cuda-13` or `cuda-12`; `UMBRADB_IPIR_SP_CUDA_FEATURE` chooses outright);
  elsewhere it is reported `not-built` (``this add-on was built without the Cargo feature `cuda-13` or `cuda-12` ``,
  in place of "this add-on has no CUDA backend"). It is tried first, gives the CPU's bytes at every shape the tests run,
  and a probe that fails (no driver or NVRTC, an NVRTC of another release, an NVRTC newer than the driver, each
  reported with what it means), a table larger than the card, a call it fails or a lost device goes to the next listed
  backend as with `wgpu`. On an RTX 2060 a call of 32 at 4,096 × 12,288 through the add-on took 22.0 ms (`wgpu` 29.0,
  the CPU 346); the kernels themselves 6.4 ms, as in the benchmark. Its bindings, `cudarc`, were already in the lock
  through the vendored `simplepir-kernel`: no new package. The operator guide says what an NVIDIA host needs and what
  each probe failure means.
- `native/ipir-sp/core`: a device answer backend may compile column blocks on its device. The table asks it for each
  block compiled alone or prepared aside while the table is on it, on a thread of its own (never a rayon worker) and
  without the table's lock; the device reads the block's masks and compiled matrix back, so the table keeps its CPU
  state as before, and keeps the block on the device, where the step that serves it is put in place with no copy from
  the host. What a compile holds counts against the memory budget; a compile that fails or has no room is the CPU's,
  with a warning in the step's result. No backend compiles yet (`metal` and `wgpu` behave as before); a stand-in
  device that compiles with the CPU's code shows a table compiled this way equal to one compiled on the CPU at every
  step. Vendored patch 0007 adds `NativePreprocessed::from_two_mask_parts` to `reinspiring`, which makes a block's
  state from those parts (0.43 ms a block on an M4 Max); the wallet's WebAssembly is unchanged.
- `native/ipir-sp/core`: the `metal` backend compiles column blocks on the GPU: a block compiled alone or prepared for
  a table on `metal` (what a chain block changes) is compiled with the IPIR benchmark's Metal block build kernels
  (`src/metal/shaders/build.metal`, `build32.metal`, the benchmark's files unchanged after their headers), on a GPU
  queue of its own apart from the answers', its masks and compiled matrix read back, and copied into the table on the
  GPU when its step is served. Every block equals the CPU's compile word for word (the benchmark's digests, a run of
  changes beside a table on the CPU). One block's update took 36 ms at 4,096 × 12,288 and 42 ms at 14,336 × 34,816 on
  an M4 Max, against 96 and 113 ms for the CPU's compile; a chain block's six updates took 111 to 119 ms at 1 million
  outputs and 130 to 145 ms at 10 million, against 504 to 610 ms compiled on the CPU and copied. A compile holds
  352 MiB of working buffers and the block's cells, which the memory budget counts; without a budget the working
  buffers are kept for the next compile of the same table shape. The probe of a device that compiles also compiles its
  table's block there and compares it with the CPU's compile: a difference leaves every block to the CPU, with a
  warning. The add-on's exports are unchanged.
- The IPIR+SP add-on's `cuda` answer backend compiles a table's changed column blocks on the NVIDIA card, with the
  NVIDIA benchmark's CUDA block build (`native/ipir-sp/core/src/cuda/cuda_build.cu`, its file unchanged, compiled by
  NVRTC at the probe): each compile on a thread and a stream of its own, apart from the calls', its buffers allocated
  for it alone (256 MiB on the card while it runs, and its block's cells and matrix until the block is on the card,
  both counted by the memory budget); the masks and the matrix read back through page-locked memory, so the table keeps
  its CPU state; the block put in place on the card with no copy from the host. Every block built equals the CPU's
  compile word for word (the benchmark's recorded digests at 2,048 to 32,768 rows); a compile that fails or has no
  room is the CPU's, with a warning. On an RTX 2060 one block's update at 4,096 × 12,288 took 62 ms instead of 533 on
  the CPU, and a chain block's six updates 156 ms instead of 2.0 s (the benchmark's 1-million set) while calls of 32
  went on in 16 ms (24 at most). The add-on's test hook `testing.uploads()` also gives `compiled`, `installed` and
  `installSubmissions`.
- `native/ipir-sp/core`: the `wgpu` backend compiles column blocks on the GPU where the GPU offers the block build's
  workgroups (1,024 invocations a workgroup, 32 KB of workgroup memory: the device is opened with them when the adapter
  has them, as before when it has not, and then compiles none): a block compiled alone or prepared for a table on `wgpu`
  is compiled with the IPIR benchmark's WebGPU block build, whose WGSL `src/gpu/build_kernels.rs` makes for each table
  shape as the benchmark's `gpu/block-build.ts` makes it (every kernel's text checked against the benchmark's own at
  four shapes), its masks and compiled matrix read back, and put in place in the table on the GPU by the copy's own
  kernels when its step is served. Compiles asked for at once are gathered into one submission, their collapse chains in
  one dispatch, as the benchmark builds a chain block. Every block equals the CPU's compile word for word (the
  benchmark's digests, a run of changes beside a table on the CPU). On an M4 Max one block's update took 51 ms at
  4,096 × 12,288 and 59 ms at 14,336 × 34,816, against 96 and 112 ms for the CPU's compile, and a chain block's six
  updates 193 ms at 1 million outputs and 246 ms at 10 million, against 535 and 589 ms; on an RTX 2060 through Vulkan a
  chain block took 262 ms at 1 million and 376 ms at 10 million, against 2.0 s at 1 million on that host's CPU. The
  compiles and the calls share `wgpu`'s one queue: a call made meanwhile waited 35 to 107 ms longer. A compile holds 224
  MiB of working buffers, a 32 MiB read-back buffer and its shape's tables, which the memory budget counts; without a
  budget they are kept for the next compiles. Mesa's lavapipe, allowed by the tests' switch only, compiles too. The
  add-on's exports are unchanged.
- The IPIR+SP add-on builds a whole table on the GPU (`metal`, `cuda`, `wgpu`): at a start, and when a table gains rows
  and is built again, the table is placed first and its blocks are compiled on the GPU, each put in place there as it
  comes, none copied from the host; every block equals the CPU's compile. A build on the main pool (a start, before
  anything is answered) compiles four blocks at once, as the IPIR benchmark builds a table; a build on the build pool (a
  rebuild or a split while the tables answer) compiles one at a time, so that another table's calls wait about as long
  as during a build on the CPU (four at once made them wait up to 0.2 s longer on an M4 Max). A block the GPU does not
  compile (a fault, no room in the memory budget) is the CPU's, on the build's pool, and the build's `warnings` say why.
  From the cells to every block on the GPU, four at once, the benchmark's 1-million table took 112 ms through Metal and
  223 ms through `wgpu` on an M4 Max and 166 ms through CUDA on an RTX 2060, its 10-million table 319, 665 and 593 ms,
  against 1.2 s and 4.5 s on the M4's CPU and 3.4 s and 12.2 s on the RTX 2060 host's, compiled on the build pool and
  copied; one at a time about twice as long as four.
- The workflow `ipir-sp.yml` covers the native backends: a job builds and lints the server's tables and the add-on
  with the `cuda` backend, with CUDA 13's bindings and with CUDA 12's, and runs the tables' tests with CUDA 13's, on a
  runner without an NVIDIA card (the probe fails, the tests on a card are skipped with its reason); a job on macOS on
  Apple silicon builds the add-on with the `metal` backend, prints the probe's report, and runs the tables' tests and
  the add-on's TypeScript tests, on the runner's GPU where it passes the probe and on the CPU where it does not. What
  the workflow does not check (an NVIDIA card, column blocks compiled on a real GPU, the measurements) is in the
  operator guide with the commands to run it by hand.

### Changed

- `GET /chain/blocks` counts the size of its answer from the values, without writing each block as JSON first. The
  answers are the same, byte for byte, also where they stop at `apiRangeBytes`; a range of 1,000 blocks takes 30%
  less of the main thread's time.
- The ledger worker uses less memory, and holds the same ledger nodes at a height whether or not the process was
  restarted (`core-ledger-state`; no resync, and no table changes):
  - After each block whose height is a multiple of 10 it frees the ledger state it holds and empties the ledger
    packages' caches (it did the first every 1,000 blocks from the process's start, and the second never).
  - It keeps the stored bytes of the nodes used last, up to the new `core` setting `ledgerNodeCacheBytes` (192 MiB; 0
    for none; operational).
  - After a restart it loads the state of the last multiple of 10 and applies the up to nine blocks after it again,
    which it asks of the node. It writes nothing for them, and halts if a state differs from the stored one. The states
    since the last multiple of 10 stay stored for that, whatever `retainStates` says.
  - A node stored in another form than its size gives halts the block (`ledger-refcount-invalid`, reason `node-form`)
    and fails the contents hash (check `form`): up to 1,024 bytes inside its parent's row, above that a row of its own.
  - The block trace gains `again` and `againMs`, and the worker's lines `cacheHits`, `cacheNodes`, `cacheMib` and
    `reset`.
- The module API sends an answer of 204, 205 or 304 with no body and adds no `Content-Type` to it, whatever body its
  handler gave. A handler gets the request's `If-None-Match` and `If-Range` besides its `Range` and `If-Match`.
- A private-sync public file's `etag`, in its manifest and as its file route's `ETag` (`spends-chunks`' included), is
  the SHA-256 of the chain's genesis, the ledger era, the module, the file's name and the SHA-256 of its bytes
  (`docs/private-sync/common/public-files.md`, vectors in `file-etag/`), so a wallet checks a copy it read by range
  against it. The files' records name that inner hash `contentHash` and are of format 2; a start on a module folder
  of format 1 writes its files again from the stored rows. Each file is also served as of a height of the window,
  `GET /<module>/<height>/file/<name>`, with that height's size and etag (`410 file-changed` for `spends` or
  `generation-paths` rewritten since), so a wallet reads every file as of one height.
- A private sync table's shape follows from its records and its module's `chunks` setting alone, and changes at the
  block whose records reach it, so instances with the same `chunks` serve the same shapes at every height and can share
  one address (operator guide). `margins` decides only how early the next tables are built; its default is smaller.
- The IPIR+SP add-on checks a call's requests at once instead of one after another: before any is answered, the
  thread that answers the call and the main pool's threads each check the next request (its length, magic and setup
  identifier, its key and query decoded canonically, its SHA-256). The thread that answers never waits for the pool, so
  a pool busy with a block's compile leaves it checking alone, as one thread did. Refusals, the request a refusal names
  and the answers are unchanged; a call of one request is checked on its own thread and takes the time it took. On an
  M4 Max the check of a call of 32 takes 0.7 ms instead of 5.6 at 4,096 rows and 1.5 ms instead of 12.4 at 14,336, and
  a call of 32 through the add-on 11.1 ms instead of 15.7 on `metal` (`wgpu` 12.8 instead of 17.2) at 4,096 × 12,288,
  43.8 instead of 54.0 (`wgpu` 61.5 instead of 71.6) at 14,336 × 34,816.
- `native/ipir-sp/core`: the `wgpu` answer backend's bookkeeping (which blocks the GPU holds, a step's copy after the
  calls made against the blocks it replaces, the CPU's answers instead, the memory budget, the copy thread, the faults
  tests inject, the probe) is shared by every device backend, over a trait of the operations a device supplies, for
  the native `metal` and `cuda` backends to implement. The add-on behaves and reports as before.
  `UMBRADB_IPIR_SP_GPU_REQUIRED=1` asks every device backend a build has to pass its probe (`metal` on macOS, `wgpu`).
- A PostgreSQL backup holds its rows as `COPY … FROM stdin` data instead of one `INSERT` per row (`pg_dump` without
  `--inserts`), and a restore loads that data through the driver's `COPY`, still in one transaction: a restore of a
  1.5 GB backup took 19 s instead of 11 minutes. Earlier backups, and PGlite's, which stay `INSERT`s, restore as
  before. A build without this change refuses the new backups (`backup-format-unknown`).

- `core-contract-logs-fast` records a log site it cannot read from the transcripts (`not-a-literal`, `conditional`,
  `partial-transaction`) as an unresolved site, in the new table `contract_logs.unresolved` (the shared item's
  migration `002`) and in the `contract-logs` block item, instead of halting with `fast-log-unsupported`, which is
  removed.
- `contract_logs.logs` stores each log's physical segment, the segment of the intent whose call logged it, in the new
  column `physical_segment` (the shared item's migration `003`), with or without `core-ledger-state`. A row written
  before the migration has none. `mod-contracts` gives it as `physicalSegment` on each event of `getEvents` and of the
  topic `mod-contracts.events`: null for such a row. The event's logical segment is now `logicalSegment` (it was
  `segment`).
- Fewer node calls per block: about 3 in a catch-up and 2 at the tip, down from 4 without the ledger state and 5 with
  it. Stored data is unchanged.
  - The runtime version is asked once per runtime, at its first block, not at every block. A block whose extrinsics or
    events do not decode with the cached metadata gets the full runtime check before its error is reported.
  - `core-ledger-state` compares its root with the node's at block 0, every `ledgerRootInterval` blocks, each run's
    first height and each ledger or runtime change, not at every block. A mismatch is found up to
    `ledgerRootInterval − 1` blocks late; `root-mismatch` names `lastMatchedHeight`, and recovery is a backup restore
    at or below it. `/status` `ledger` is now `{ lastRootMatch }` once a check passed (it was always `null`).
  - While following the tip, finalized hashes come from the finalized-head notifications and the queued best blocks,
    not from `chain_getBlockHash` per height. Every hash learned is checked against the one known at its height.
  - The calls made together go to the node as one JSON-RPC batch frame (up to `nodeBatchBlocks` blocks' calls). A node
    that refuses a batch, or answers none of it, gets single calls for the rest of that connection; the calls are sent
    again on their own (`node-unreachable`, reason `batch-refused`).
- Backups no longer carry a contents hash, and restores no longer check one; `contents-hash-mismatch` is removed.
  Computing it took most of a backup's time and a large part of a restore's. A restore still checks the manifest
  against the chain and the configuration, and the ledger state root. A backup's manifest stays format 1, and a
  `contentsHash` in an earlier build's backup is ignored. The backup and restore lines no longer print the hash, and
  the browser page's records no longer hold it. The contents hash itself, its export and `/status` are unchanged.
- Nothing is fetched above the core's `stop` or an upgrade boundary.
- The tape node answers JSON-RPC batch frames (`batches: false` keeps the old −32600 refusal). The tape recorder still
  takes no batches: record with `nodeBatchBlocks: 1`.
- Coverage floors are checked per directory, not per file. The single-file floors (`durability-probe`, `migrate`, both
  `errors`, `run-reclaim`) are removed; those files count toward their directory's floor.

### Fixed

- `GET /chain/blocks` with `include=zswap-root` gives the root as 32 bytes. It gave the stored form, whose length varies:
  most blocks were answered 500 `internal-error`, and a block whose root ends in a zero byte got a wrong root.
- The ledger parameters at height 0 are the chain's (`GET /chain/parameters?height=0`). Where the genesis state already
  includes block 0, they were those of an empty state after block 0's transactions: other fee prices on Preview and
  Preprod, and a `globalTtl` of 3,600 instead of 1,209,600 on Mainnet. No other height changes. A database keeps the
  row it has; one synced again from genesis stores the right one, so its `core_ledger_parameters` digests differ.
- Reading contract states no longer keeps the other routes from answering. `GET /contracts/state`, and
  `GET /chain/blocks` with `include=contracts`, held a database session while a state was rebuilt, so ten such requests
  held them all. The rebuild now runs after the request's read: requests for one state share it, the states used last
  are kept in memory (up to 64 MiB in each of the process's two readers), and at most four have their nodes in memory at a
  time. Such a request is answered 504 `query-timeout` when its states are not ready after `apiFinishTimeoutMs`.
- Private sync calls no longer keep the other routes from answering. `POST /shielded/<height>/query/<name>` and
  `POST /dust/<height>/query/<name>` held a database session while their answer was made, so ten such calls held them
  all. The answer is now made after the request's read. One that is not made within `apiFinishTimeoutMs` is answered 504
  `query-timeout`.
- A private sync call to a server that is making as many answers as it takes at a time (64) is refused `503
  server-busy` with `Retry-After`, not answered 500. The wallet sends the same call again
  (`docs/private-sync/common/refusals.md`).
- The lookup of a contract's last state reads one row of the primary key. PostgreSQL could choose another index and
  read every row since the contract's last change.

- The ledger worker's memory no longer grows for as long as a sync runs, until a package aborts at the 4 GiB a 32-bit
  package can address (Mainnet from genesis, at block 2,947,480). The worker held one ledger state from block to block,
  so every node a block loaded stayed loaded; it now frees that state and loads it again from its key every 1,000
  blocks. Over 14,808 Mainnet blocks from 3,581,192 its memory levelled off at 1.1 GiB, where it reached 2.3 GiB and
  still grew before. The vendored packages also no longer keep a dead cache entry for each node key they hand out
  (`hold_as_node` in patch `0003-ledger-wasm-node-store-exports`). The four packages are recorded again, so the core
  version changes: a database an earlier build synced continues as an upgrade, its `core` revision kept as a
  `versionEntry`.

- A backup or restore of a database whose ledger state holds more than 2^24 node keys (stored and embedded; Preprod
  at height 3.5 million) no longer fails with `RangeError: Set maximum size exceeded`: the contents hash of
  `core-ledger-state`'s node tables holds the keys in sets sharded by their first byte and hashes the node set key by
  key. The contents hash is unchanged.

- A restore, or a run with a history file, no longer refuses a configuration that drops a recorded module with a
  required operational setting (`holdings-oz-cft`'s `contracts`, restoring a snapshot that ran it): the history does
  not record such settings, and a revision that stops at or below the history's height never runs again, so they may
  be missing from it. A module whose revisions all end at the cursor no longer runs `on-start-api` or declares its
  topics: it serves nothing, as one that ended below the cursor already did.

## [0.10.0] - 2026-10-27

### Breaking changes

UmbraDB 0.10.0 is a new architecture: nothing of 0.9.5's API or databases is carried over.

### Added

- **The indexer core.** It reads finalized blocks from a Midnight node and commits each height in one database
  transaction, on PostgreSQL 18 or PGlite, in Node.js or (for development) a browser: bootstrap and startup checks,
  finalized processing with prefetch, the in-memory best-block queue, block 0, start and stop heights, the upgrade
  boundary stop, and refusals and halts with their codes.
- **The runner and modules.** Modules attach to the runner's named points; module APIs answer with a view, height and
  hash envelope and `X-Umbra-Version`. The backbone parts `core-chain`, `core-block-fetch`, `core-block-commit`,
  `core-digest`, `core-health`, `core-status` and `core-config` (and `core-private-source` on a private process), and
  the core modules `core-chain-events`, `core-block-parsed`, `core-tx-results`, `core-ledger-state`,
  `core-contract-states`, `core-contract-logs-full` and the development-only `core-contract-logs-fast`, each off unless
  the configuration enables it. Each part and core module carries the build's version.
- **The database API** over PostgreSQL and PGlite: read and write handles, a role and schema per module, per-module
  migrations, the single-writer lock, the durability probe, and the `deterministic_postgresql` rules.
- **Configuration in TypeScript** (`umbradb.config.ts`): zod settings schemas, a recorded configuration history with
  future-only revisions, and one version per build. The database is given as parts with an `ssl` mode, never a
  connection string, and a core on PostgreSQL reads its transport with a login that may only read.
- **The ledger:** version selection from the runtime's digest with built-in network tables, the vendored ledger
  packages v8 and v9 (the rc.3 build runtime 2.0 uses, the rc.5 release runtime 2.1.0 uses and `ledger-9.1.0.1`, which
  runtime 2.1.100 on uses) behind one adapter interface, the v8 to v9 conversion, the ledger worker and its tasks, the
  ledger state stored in the database with a retention window and a mark-and-sweep, and the state-root check on every
  block.
- **Private processes:** binding to a public database, block intake from it, the process transport with opt-in mutual
  TLS, independent and lockstep instances, and the public configuration hash a private process accepts.
- **Determinism and backups:** the canonical encoding, the contents hash, per-table digests with checkpoints every
  14,400 heights, and backup and restore (`pg_dump` on PostgreSQL, `pglite-tools` on PGlite).
- **Storage helpers:** the cursor table and the height-versioned table.
- **Admin endpoints** `/health/live`, `/health/ready`, `/status` and `/config`, and timeouts by connection role with
  the `slow-block` condition.
- **The `umbradb` command:** `run`, `config check`, `backup` and `restore`.
- **Testing tools:** the test tape (record and replay of a node's answers) and the tape-apply baseline.
- **Ingest speed:** the ledger root is requested in the finalized prefetch, PostgreSQL prepares the statements it
  repeats, and the fixed statements of each block are fewer (about 77 per block instead of 101 on PostgreSQL, 72
  instead of 111 on PGlite). On the 2,000-block preprod tape: 22.1 → 11.7 ms per block on PostgreSQL and 32.3 → 19.8 ms
  on PGlite, with every core table unchanged.

### Changed since `v0.10.0-rc.1`: UmbraDB as a library (`start-umbradb`)

**Breaking for users of `v0.10.0-rc.1`.** A program that ran UmbraDB through `startProcess` moves to `startUmbraDB`,
whose defaults, refusals and rejections differ, and a configuration that writes `listen.transport` or `coreTransport`
is refused. For the `umbradb` command, only those two keys break. The change is the OpenSpec change
`start-umbradb`.

- **Breaking: the renamed settings.** `listen.transport` is now `listen.privateLink`, and `coreTransport` is now
  `privateLink`. A configuration that writes an old key is refused by every command and by `startUmbraDB`:
  `invalid-configuration`, with the finding `renamed-setting` at the old key's path, naming the new key.
- **Breaking: the removed exports.** `startProcess`, `ProcessHandle`, `ProcessState`, `runLedgerWorker` and
  `BlockSource` are no longer exported; the engine they started is internal. A host program calls `startUmbraDB`
  instead, which assembles UmbraDB's own parts and core modules itself, from the user modules alone (issue 00053), and
  gives a module file that declares ledger tasks as `modulesFrom`, which the ledger worker imports too, in place of a
  worker entry of its own calling `runLedgerWorker`.
- **Breaking: what a host program gets by default.** Nothing that `startProcess` did to its program: no log on stderr
  (lines go to `log` when given, with the worker threads' output), no admin listener at `listen.admin`'s address or
  `0.0.0.0:8081`, no module API or private link at their written addresses, no SIGUSR2 listener, no
  `umbradb.config.ts` read unless named. Each surface listens only when the `network` option asks; an address the
  configuration writes that the request does not use is refused, `network-address-conflict` (`unused`), so a file
  shared with `umbradb run` that writes `listen.admin` needs `network: { admin: true }`. `backupAtStop` and
  `backupOnSignal` are refused there (`library-setting-refused`): the host calls `backup(target)`.
- **Breaking: `started`'s rejection.** It rejects with an `UmbraError` whose code is the reason code `status()` shows
  (the failure itself when it is one, else a new one whose `cause` is the failure: `callback-error` for a module
  callback, `listen-failed` for a listener, `database-error` otherwise), and, when `stop()` or the host's `signal`
  stopped startup, with the abort reason: the signal's `reason`, or an `AbortError` for `stop()`.
- **Breaking: the browser demo.** Its configuration writes no address: `listen.api`, `listen.privateLink` and
  `privateLink` are refused there (`network-address-conflict`, `unused`). Its private link runs over a `MessageChannel`
  the page makes for each connection (a `tls` setting has no effect there), its module API and admin are answered by the
  engine's own handlers, and the console's subscriptions open on a channel, `umbradb.core.openApi()`, in place of its
  `subscribe` and `unsubscribe` calls; `umbradb.links` and `dropLink` show and drop the link's channels. A user module
  with ledger tasks is refused in the page (`ledger-tasks-need-modules-from`, issue 00063).
- **Added: `startUmbraDB(options)`.** UmbraDB in the host's own process, with a handle returned at once: `status()`
  (with `listening`, each surface's bound address), `started`, `ended`, `closed` (always resolves), `stop()`,
  `pause()`, `resume()`, `backup(target)`, and handlers to mount in the host's server — `api.http` and `api.upgrade`
  (the module API, with its listener's limits and headers) and `admin.http` (the four admin endpoints, answered from
  memory). The module API answers 503 `not-serving`, with the state and the reason, while the process cannot serve.
  Options: `config` (`{ file }` or `{ data }`), `cwd`, `modules`, `modulesFrom`, `source` (an `InMemoryBlockSource`:
  then no node client is made), `signal`, `log`, `acceptPublicConfigHash` and `network`. The module guide's "trying a
  module" recipe is back, as a module test on an in-memory chain (`examples/try-module/`).
- **Added: the network request** — `api`, `admin`, and `privateLink` with `publicSide` and `privateSide` —, each off
  unless asked: `true` for the written address, `{ host, port }` for one given in code, and for the link
  `{ channels: true }` with `privateLink.accept(channel)` or `{ connect }`, over channels the host provides. Over
  channels the link keeps its socket's checks and adds its own envelope with pings, a size limit and backpressure;
  `messagePortChannel(port)` adapts a `MessagePort`. `finalizedHeight(node)` answers a node's finalized height, a start
  for a new database. The exported surface is 66 names, 28 values and 38 types, with the types of these:
  `UmbraDBOptions`, `UmbraDBHandle`, `UmbraDBStatus`, `UmbraDBStarted`, `UmbraDBEnd`, `UmbraDBBackup`,
  `UmbraDBReason`, `UmbraDBCondition`, `UmbraDBNetwork`, `PrivateLinkChannel`, `MessagePortLike`, `Address`,
  `NodeHttpHandler`, `NodeUpgradeHandler`.
- **Added: codes.** Six refusals, each before anything opens: `network-address-conflict` (`both`, `no-address`,
  `unused`), `private-link-misconfigured` (`wrong-side`, `reader-missing`), `source-refused`, `modules-given-twice`,
  `ledger-tasks-need-modules-from` and `library-setting-refused`. `callback-error` and `listen-failed`, reason codes
  already, are now `ERROR_CODES` entries too; no reason code changed, so `/status` and the log are as before.
- **Added to the admin endpoints:** `/config` has a `network` field naming how each surface is served, and shows a host
  process's addresses as bound; `/status`'s `instance.role` is null until the side is known.
- **Changed, not breaking:** the `node:sqlite` `ExperimentalWarning` (printed when a PGlite directory's lock first
  loads `node:sqlite`) no longer prints, for the command too.
- **Changed, not breaking: `/status`'s finalized head follows the node during a batch** (issue 00074). `status().head`,
  `/status`'s `head` and `node.finalizedHead`, the lag, the state and readiness come from the latest finalized head the
  block source holds (on the core, from the node's finalized-heads subscription, read without a node call), where
  before they stayed at the head the loop read when its batch began — on a new database, the chain's head when
  processing started —, so the lag was understated and the state could turn `following` near a batch's end, then
  `syncing` again. Processing is unchanged. `InMemoryBlockSource` has `latestHead()`, the block at its finalized head.
- **Changed, not breaking: a stop is logged** (issue 00072). `umbradb run` on SIGTERM or SIGINT, and a host's `log` on
  `stop()` or its `signal`, get two lines, where before they got none: when the stop begins, what asked for it and the
  height in progress (`stopping (signal: SIGTERM): height 412 is in progress; …`), and once processing has ended by it,
  the last height the process saw committed (`processing stopped (signal: SIGTERM): the last height this process saw
  committed is 412; a restart resumes after the stored cursor`).

### Changed since `v0.10.0-rc.2`: ledger nodes reclaimed by reference counting (`ledger-refcount`)

- **Ledger nodes are reclaimed by reference counting**, in place of the mark-and-sweep: each block counts the
  references its nodes gain and lose and deletes the stored nodes that nothing references or persists any more, so its
  cost follows what the block changes; a node the ledger writes again replaces its stored child list, as the node's own
  storage does; the contents hash takes the ledger's node tables (`nodes`, `ref_counts`, `unreferenced`) by the nodes
  they hold, not by their bytes; every core part with migrations has one, `001`; a failed check halts with
  `ledger-refcount-invalid`. A database or a backup written by an earlier build, `v0.10.0-rc.1` and `rc.2` included,
  is refused (`migration-checksum-changed`, `backup-build-mismatch`): resync into a new database. The change is the
  OpenSpec change `ledger-refcount`.

### Changed since `v0.10.0-rc.2`: ledger v9 at `ledger-9.1.0.1`

**Breaking for a `custom` network whose ledger table names `v9` for runtime 2.1.0, and for a module test that
depends on the in-memory source's runtime.** A ledger table's row that gives `spec_version` 2,001,000 to 2,001,099 the
name `v9` must name `v9-rc5`: the configuration is accepted as before, but those blocks are then applied with
`ledger-9.1.0.1`, and the sync halts at the first block the two releases apply differently. The blocks of
`InMemoryBlockSource` are of runtime 2,001,100 (`spec_version`), where they were of 2,001,000: a test that asserts the
number changes it, and a custom ledger table that covers 2,001,000 only halts on them with `unknown-runtime`.

- **Ledger v9 is `ledger-9.1.0.1` from runtime 2.1.100 on** (`spec_version` 2,001,100), the release `midnight-node`
  2.1.101 builds, which mainnet, Preprod and preview run. Before, every runtime from 2.1 on was applied with
  `ledger-9.1.0.0-rc.5`, whose transaction pricing and outcomes differ: a Preprod sync halted with `root-mismatch` at
  height 3,349,443, soon after the network's change to ledger v9 at 3,348,434. The rc.5 package stays, under the
  ledger name `v9-rc5`, for runtime 2.1.0 (`spec_version` 2,001,000 to 2,001,099; devnets that `midnight-node`
  2.1.0-rc.4 built): the built-in ledger tables map that range to it and 2,001,100 on to `v9`, the ledger worker
  converts a v8 state to either and carries a `v9-rc3` or `v9-rc5` state on to the next package, and `ledgerSources`
  and a ledger table's rows take `v9-rc5` as a name. The core version changes with the packages, so a database synced
  by a build that has the reference counting above continues as an upgrade: its `core` revision kept as a
  `versionEntry`, and this build's `core` entry from the next height.

### Changed since `v0.10.0-rc.2`: sync speed

- **A block trace for measuring a sync.** With `UMBRADB_TRACE=<file>` in its environment, `umbradb run` writes where
  each committed height's time went: the ledger worker's apply, the reclamation step and its reads, the block's
  transaction, every statement's client time, and the phases inside the worker with the worker thread's whole time
  between two applied blocks. It is off unless the variable is set and changes nothing that is stored. The command
  exits 1 without starting anything when it cannot open the file; a write that fails later halts processing, with
  that write's error.
  The statements' totals keep the first 1,024 texts by name and count the others in one entry, failed statements
  included. A height that failed, or whose `COMMIT` lost its answer, has one line once it is committed, and its step
  is in the chain of step outputs once.
  `UMBRADB_TRACE_STEPS=1` beside it adds each step's count changes, new nodes and deleted nodes. The trace also records
  memory at every block: `mem` in a height's line for the main thread, `ext`, `heap` and `rss` in the worker's line.
  The operator guide's "Measuring a sync: the block trace" lists the files and their keys.
- **A range bench for measuring a change of the sync** (`bench/range/`, `npm run bench:range`). A run clones a
  template database that stops at a height, syncs it on with `umbradb run` and the block trace for a number of heights
  against a node, and its readers give heights per second by the clock and without the waits for the node, each
  stage's time per block, statements and keys read per block, and where the worker thread's time went. `compare.mjs`
  reads two runs side by side; `equal.sh`, `contents-hash.sh` and `tables.sh` say whether two builds stored the same.
  It is not part of the package and changes nothing under `src/`. `bench/range/README.md` says how to make a template,
  choose a range, make a run and read it.
- **`on-settle`, a module point for a run of blocks.** A module can now declare
  `"on-settle"(processContext, run, writer)`. UmbraDB calls it for a run of heights, `{ first, last }` both included,
  inside the transaction that holds the run's last block: after every module's `on-db-write` of that block and before
  the `COMMIT`, in `on-db-write`'s order, with that transaction's block write handle. A failure there is handled as
  one of `on-db-write`. The engine chooses the runs. In this version a run is always one block. `core-digest` now
  computes a block's digests and checkpoint at `on-settle`, last, so they take what every module's `on-settle` wrote;
  a sync whose modules declare no `on-settle` sends the same statements, in the same order, as before. `BlockRun`, the
  run's type, is exported. The module guide's §3 describes the point.
- **The ledger state's reclamation runs at `on-settle`.** `core-ledger-state` now declares the point. It hands each
  block's flushed nodes and root-count changes over in memory at `on-compute`, writes only the block's own rows (root
  counts, `states`, segment results, events) at `on-db-write`, and computes the node tables once per run of blocks at
  `on-settle`, inside the transaction of the run's last block (a run is one block in this version): it reads `nodes`,
  `ref_counts` and `unreferenced`, has the ledger worker evict what it deletes, then writes the nodes, counts, queue and
  deleted rows. It reads the counts of the keys whose count falls, not of every key it reaches, so a block sends far
  fewer count reads. A refused eviction now ends the worker thread, once per attempt of the height, and the block
  commits; the next block loads the state from the database, and the refusal itself has no block applied again. The
  computation assumes undamaged count tables: on tables that lost a count row a block can commit where the earlier
  per-block step halted, and the damage is found by a later block (`ledger-refcount-invalid`) or by a backup's contents
  check. A reclamation check halts in `on-settle`, its details naming the run's `first` and `last` heights, and a block
  that breaks the ledger package's flush rule halts it too (`unreached-node`). In the block trace `stepMs`, `evictMs`
  and `reads` (now also `missing` and `queued`) are inside `txMs`, `writeBlockMs` is the block's own rows,
  `writeRefcountMs` the whole net write, `sh` has one link per run, and `collectMs` and `evictRefused` are new; the
  operator guide lists them.
- **The engine tells the ledger worker's host what became of each block's transaction; `continues`.** The engine tells
  the host when a block is written in the open transaction, committed, or rolled back. When the block's `COMMIT`
  answered, the host sends the worker the block's commit, if it had the worker apply the block, then the release of
  the parses kept up to it. `core-ledger-state` and `core-block-parsed` no longer declare `on-after-db-write`, so a
  slow-block report never names them there. The release now comes after the commit, where it came before it; a block
  the worker did not apply (where `core-block-parsed` runs without `core-ledger-state`, and the last committed block
  delivered again after a restart) gets the release alone. After a lost `COMMIT` the host is told nothing until the
  cursor is read again: a cursor at the block tells it committed, one at the block before tells it rolled back, and
  any other halts without telling the host anything, since the outcome is not known. The same holds when another
  failure is reported first (a module's handle used while the `COMMIT` runs). A stop in between tells the host
  nothing; the next start delivers the last committed block again. A block whose `on-fetch` or `on-parse` failed
  while the node source prepared it ahead is told rolled back when processing reaches its height.
  A block context now has `continues`: true when the block before was committed by this process with no failure
  between (its `COMMIT` answered in the same run of processing) and the writer still has the database session that
  committed it when the callback's context is made, false at the first height after a start or a retry, for a height
  processed again, at the re-delivery after a restart, from the first context made after the writer's session was
  replaced (on PostgreSQL a connection lost while idle, also during a block's own callbacks or after its `COMMIT`), and
  always at `on-fetch` and `on-parse`. A block some of whose callbacks were told true and whose transaction then finds
  the writer's session replaced fails before it writes, as a lost connection (retryable), and is made again. A
  database now says which session its writer has (`Database.writerSession`). It may be false at any block. The module
  guide's §3 describes it.
- **`core-ledger-state` and `core-block-commit` take the block before from memory when the block continues it.** Each
  keeps, once it has written a block's rows, its own copy of what the next block reads of them, taken before those
  writes and the one the rows are written from: `core-ledger-state` the state's key and root, the block's hash, ledger
  and time, and the keys of the states of the retention window; `core-block-commit` the block's hash. A block whose
  context says `continues` and whose kept block is the one at h − 1 takes them from memory, so per block up to three
  reads fewer at `core-ledger-state`'s `on-compute` (the state at h − 1 and the parent time, and the keys of the
  states it releases where it releases any: while a retention window fills a block releases none, and no key read was
  sent there before either) and one fewer at `core-block-commit`'s `on-db-write` (the parent's hash). Those reads are
  sent only at a run's first block: after a start, any retry, a replaced writer's session, and for a height made
  again. There `core-ledger-state`'s read of the keys also takes the window's, from the first state the block releases
  to h − 1: the retention window after the block before, up to its `retainStates` + 1 rows (after a lowered
  `retainStates` that is the earlier, larger window: 7 rows at a restart where 6 was lowered to 1), in the same
  statement, which it now sends at a run's first block also when that block releases nothing, so that no block
  continuing it reads a key. A row of that window missing from `states` fails only the block that releases it, as
  before. The block trace's `sqlN` and the statement totals show the difference; the stored rows and the failures are
  the same, except that the parent check does not see a block at h − 1 changed by a writer that ignores the writer
  lock. A new option of `coreLedgerState` and of `core-block-commit`'s `coreBlockCommit`, `checkKept`, also reads every
  value taken from memory, and at every block every key kept of the retention window, and compares them, a difference
  failing the block; the tests and the replays of recorded chains use it.
- **The ledger state's reclamation remembers the keys it finds stored.** `core-ledger-state` keeps, from block to
  block, the keys its reclamation's `missing` read found stored, so a block's references are asked about only when no
  earlier block found them stored. It uses them only while each block continues the one before (`continues`: the
  block before's `COMMIT` answered in the same run of processing, on the same writer's session) and empties them
  otherwise: at a process's first block, at a block made again after a failure, and after a `COMMIT` whose answer was
  lost, so a height another writer committed meanwhile is never taken from memory. The keys a block deletes leave
  them, and they are emptied when `on-settle` fails. At most 500,000 keys (32.9 MiB of heap at that bound, measured):
  a key that would pass the bound empties them first. A node row deleted by hand while the process runs is seen at
  once if its key is not remembered; if it is, the deletion goes unseen while the key stays remembered, until a block
  that does not continue the one before, or the bound, empties the remembered keys. In the block trace, `missing`
  holds only the keys asked of the database, and `knownHits` and `knownEmptied` are new (`knownEmptied` is also set
  at a process's first height); the operator guide lists them.
- **The ledger state's reclamation keeps the counts and child lists it read or wrote.** `core-ledger-state` keeps, from
  block to block, a copy of what its reclamation's `counts` read gave (whether a key is a stored node, its reference
  count, its root count) and of the child lists of the nodes it wrote, as the tables are after the block before,
  brought up to date from each block's net write; a block's `counts` and `references` reads ask the database only what
  the copy lacks. It is used only while each block continues the one before and is emptied otherwise, and when
  `on-settle` fails, as the keys found stored are. A new operational setting of the `core` entry, `reclamationCache`
  (`{ keys: 100000, verify: false }`): `keys` bounds the copy, in keys of counts and in child lists each (an update that
  would pass it empties the copy first; 71.9 MiB of heap at 100,000 with lists of 16 references, measured), 0 for no
  copy; `verify` also reads from the database every key the copy answers and halts with `ledger-refcount-invalid`
  (`copy-mismatch`) on a difference. The copy equals the tables given tables that were undamaged when the process
  started and that only this process writes. On tables already damaged it can differ from the database (a positive
  reference count for a key that is no row, which a block then writes new without reading its counts), so the height
  and the reason of a halt can change with no hand edit while the process runs; `verify` finds the difference at the
  first read of that key. A count or node row changed by hand while the process runs is read at once if the copy does
  not hold its key; if it does, the change goes unseen, but by `verify`, until a block that does not continue the one
  before, or the bound, empties the copy. In the block trace, `counts` and `references` hold only the keys asked of the
  database, and `copyHits`, `copyMisses` and `copyEmptied` are new; the operator guide lists them.
- **PostgreSQL sessions prepare the statements without parameters that every block repeats.** The head read, the
  queue read of a run that sweeps, the digest read, and the shadow tables' probe and drains are now prepared once per
  session and run by name, as a text with parameters already was, within the session's bound of 256 texts. While its
  statement stays valid, an execution by name is not parsed again, and PostgreSQL reuses the plan it keeps for it
  where it chooses to. Each of these texts names its tables with their schema and holds no literal whose value depends
  on a setting. UmbraDB's own code hands each of them to its handle as a marked statement, an object only that code
  makes, and a handle's `query` takes one where it takes a text. Every text without parameters handed over as a
  string, a module's among them and one equal to a marked text, runs unnamed as before. A marked statement also runs
  unnamed when it is asked for while another statement of its session has no answer yet; on a session that held it
  prepared when a schema change the process made was counted (a migration, a writer's rollback); and on a session
  where an execution of it by name failed. While a marked statement's execution by name has no answer, its session
  sends nothing else: a statement asked for meanwhile is sent after that answer.
- **A contract's zswap state key is built only when the zswap tree changed.** The ledger worker keeps, per contract,
  the key it built and the tree (first free index and root) it built it from, and asks the package again only for
  another tree, another package, or a state that does not hold the contract; the key is still persisted in every
  block that touches the contract, so a block writes the same. The kept keys are forgotten whenever the worker drops
  a state it applied or held (a pending block replaced by another, a state loaded in place of the one it holds, an
  apply that failed), and at most 16,384 are kept, about 8 MB, the least recently used dropped first.
- **The vendored ledger packages are built for speed.** `vendor/ledger/build-in-container.sh` builds them at
  `opt-level = 3`, where upstream's `wasm` profile is `opt-level = "z"`, and blst's C code at `-O3` with an inline
  threshold meant to inline its field multiplication. No ledger source changes, and every state root is the same. The
  `.wasm` files about double, from 10 to 15 MB each to 21 to 29 MB. The four packages are recorded again, so the
  core version changes: a database an earlier build synced continues as an upgrade, its `core` revision kept as a
  `versionEntry` and this build's `core` entry from the next height.
- **The vendored ledger keeps the Poseidon pre-computation between hashes.** `midnight-circuits` computed its
  Poseidon round constants and matrices again at every hash; the build now patches the crate, at the version each
  ledger's `Cargo.lock` pins and checked against the checksum recorded there, so that it keeps one copy per thread and
  field type and hands each hash a copy. They depend on the field alone, so a hash's result does not change: the
  packages give the unpatched ledger's tree roots on the test states. The four packages are recorded again, so the
  core version changes: a database an earlier build synced continues as an upgrade, its `core` revision kept as a
  `versionEntry`. The patch is dropped once a ledger release keeps the pre-computation itself.

## [0.9.5] - 2026-07-25 — "Penumbra"

The first importable, published public surface. Everything below is imported from the package root
(`import { ... } from "umbradb"`); there is no supported deep import of an internal module (the
`package.json` `exports` map exposes only `"."`).

**SemVer status — read this before depending on it.** This is a `0.y.z` release, so under SemVer the
surface carries **no compatibility guarantee yet**. The surface *is* frozen in the engineering sense —
it is enumerated, drift-tested against the exported classes, and documented in
`docs/STABILITY.md` — but the *promise* not to break it in a minor or patch
release is a commitment that takes effect **at 1.0.0**, not here. Treat 0.9.5 as the release
candidate for that promise: depend on it, report what breaks, and expect the surface to be identical
at 1.0.0 unless something found in the interim justifies changing it.

### Added

Initial public API surface — the five storage primitives plus the wallet-state-envelope capability:

- **`PgTemporalKV`** (`TemporalKV`) — a versioned key-value store with point-in-time reads
  (`put`/`get`/`getAt`/`listKeys`) over a `kv_current`/`kv_history` schema.
- **`PgTransactionLeaseLayer`** (`TransactionLeaseLayer`) — real Postgres transactions and
  connection-pinned advisory locks; the `withTransaction` and `withLease` combinators are `async`
  **methods** of this class (there are no standalone `withTransaction`/`withLease` exports).
- **`PgCheckpointStore`** (`CheckpointStore`) — content-addressed, deduplicated, chunked storage
  for large periodic snapshots, with integrity verification and reachability-based garbage
  collection (`save`/`load`/`history`/`prune`).
- **`PgWatermarks`** (`Watermarks`) — simple, unversioned sync-progress cursors with transactional
  composition (`set`/`get`).
- **`PgTransactionHistoryStorage`** (`TransactionHistoryStorage`) — per-wallet transaction history
  with lifecycle-aware upsert/merge and identifier-subset pending-clear.
- **`PgWalletStateEnvelopeStore`** — persists shielded/unshielded/dust wallet-sync snapshots as a
  single `CheckpointStore.save()` call per `(walletId, networkId)`. A capability on top of the five
  primitives, not a sixth primitive (it adds no table or migration of its own).

Also part of the frozen surface:

- **`createClient`** / **`UmbraDBConnectionOptions`** / **`UmbraDBSql`** / **`DEFAULT_SCHEMA`** — the
  connection factory and its types.
- **`runMigrations`** / **`Migration`** / **`RunMigrationsOptions`** — the forward-only migration
  runner (which also runs the startup durability probe).
- **`saveAndAdvance`** (with `SaveAndAdvanceDeps` / `SaveAndAdvanceCursor`) — the G5 co-transactional
  composition primitive that persists a checkpoint and advances its sync cursor in one transaction.
- **`Rollback`** — the control primitive a caller throws inside a `withTransaction` callback to
  request a deliberate rollback (an `Error` subclass with **no** catalog `code`).
- Every `interfaces/` contract and value type (`TransactionHandle`, versioned-entry types,
  wallet-envelope types, etc.).
- The full **`StorageError`** hierarchy (base + every concrete subclass **except** the six
  deferred chain-archive classes), each carrying a machine-readable `retryable: Retryability`
  field. The frozen `{code → meaning → retryable}` catalog (24 codes) is
  `docs/ERROR-CATALOG.md`.

### Contract documents

- SemVer stability policy: `docs/STABILITY.md`.
- The eight release contracts (durability, forward-only migration, cancellation, save-retry caveat,
  lease limitation, backup/restore, threat-model pointer, format headroom): `docs/CONTRACT.md`.
- Frozen error-code catalog: `docs/ERROR-CATALOG.md`.

### Deferred to a 1.1 fast-follow (explicitly outside the frozen 1.0 surface)

- Full-chain archival storage (the `chain_archive` schema and its error classes) — a 1.1 preview.
- Automatic save idempotency (the `idempotency_key` UNIQUE migration).
- Keyed/per-consumer chunk addressing and at-rest encryption.
- A public observability/tracing seam.

[Unreleased]: https://github.com/midnightntwrk/umbradb/compare/v0.20.1...HEAD
[0.20.1]: https://github.com/midnightntwrk/umbradb/releases/tag/v0.20.1
[0.20.0]: https://github.com/midnightntwrk/umbradb/releases/tag/v0.20.0
