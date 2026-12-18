# `mod-chain`

The API of the `mod-chain` module over core tables: a transaction by its hash or an identifier, a block by its height or its hash, a
range of blocks, and the head. A page that submitted a transaction polls the transaction route until the transaction is
stored, then reads its block, outcome and segment results. A sync reads a range of blocks in one request.

- **Routes:** `mod-chain.getTransaction`, `mod-chain.getBlock`, `mod-chain.getBlocks` and `mod-chain.getHead`,
  registered with the core (module guide §7), which serves them over HTTP on the module API (`listen.api`):

  | Route | HTTP |
  |---|---|
  | `getTransaction` | `GET /mod-chain/v1/transaction?hash=<0x…>` or `GET /mod-chain/v1/transaction?identifier=<0x…>` |
  | `getBlock` | `GET /mod-chain/v1/block?height=<digits>` or `GET /mod-chain/v1/block?hash=<0x…>` |
  | `getBlocks` | `GET /mod-chain/v1/blocks?from=<digits>&to=<digits>&include=<parts>&contract=<0x…,…>&skip=empty` |
  | `getHead` | `GET /mod-chain/v1/head` |

  They are listed in `/openapi.json` (with `apiDocs` on). Implementation: `src/features/mod-chain/`.
- **The GraphQL path**, `POST` and `GET /api/<version>/graphql`: a GraphQL client pointed at UmbraDB fails at once with
  a plain message ([below](#a-graphql-client)).
- **A feature module:** it owns no table and may start at any height. It reads the core's tables:

  | Item it requires | Core module | What each answer reads |
  |---|---|---|
  | `blocks` | `core-block-commit` (always on) | `core_block_commit.blocks` (hash, time) and `runtimes` (protocol version) |
  | `chain-identity` | `core-chain` (always on) | block S's parent hash |
  | `config` | the core | the network, for unshielded addresses |
  | `chain-events` | `core-chain-events` (off by default) | required by `block-parsed` too |
  | `block-parsed` | `core-block-parsed` (off by default) | `core_block_parsed.transactions`: hash, kind, size, outcome |
  | `segment-results`, if a part provides it | `core-ledger-state` (off by default) | `core_ledger_state.segment_results` |
  | `ledger-state`, `ledger-events`, if a part provides them | `core-ledger-state` | `getBlocks`' parts `zswap-root` and `zswap` |
  | `unshielded-outputs`, if a part provides it | `core-unshielded` (off by default) | `getBlocks`' part `unshielded` |
  | `contract-states`, if a part provides it | `core-contract-states` (off by default) | `getBlocks`' part `contracts` |
  | `contract-tx-states`, if a part provides it | `core-contract-tx-states` (off by default) | `getBlocks`' part `contracts`: the states after each transaction |
  | `tx-identifiers`, if a part provides it | `core-tx-identifiers` (off by default) | `core_tx_identifiers.identifiers`: `getTransaction` by identifier, and each transaction's `identifiers` in every route |

  Without `core-ledger-state`, every `segments` is `null`; the outcome is still given. Without `core-tx-identifiers`,
  every `identifiers` is `null` and a lookup by identifier is refused.
- **One setting**, `networkId` (operational): the network identifier of the unshielded addresses `getBlocks` writes
  (`mn_addr_<networkId>1…`), required on a `custom` network that runs `core-unshielded` and refused on a known network,
  whose addresses carry its own identifier (`mn_addr1…` on Mainnet, `mn_addr_preprod1…` on Preprod).
- **Indexes** on core tables, which the module declares and UmbraDB builds at startup under the table's owner
  (module guide §7, `tableIndexes`), each only where the module that provides its table runs:

  | Index | Serves |
  |---|---|
  | `core_block_parsed.transactions (tx_hash)` | `getTransaction`; not unique: one transaction can be stored at two heights |
  | `core_unshielded.outputs (height, tx_index, seq)` | `getBlocks`: the outputs a range created |
  | `core_unshielded.outputs (spent_height, spent_tx_index) WHERE spent_height IS NOT NULL` | `getBlocks`: the outputs a range spent |
  | `core_contract_states.states (height, contract_address)` | `getBlocks`: the contracts a range touched |
  | `core_contract_tx_states.states (height)` | `getBlocks`: the states after each transaction a range recorded |
- **Start it with `core-block-parsed`.** A configuration enables the module with the core modules it needs, from the
  same height:

  ```ts
  export const modules = [MOD_CHAIN];
  // in `entries`, each from the same start (S, or any height):
  CORE_CHAIN_EVENTS.entry({ start, config: {} }),
  CORE_BLOCK_PARSED.entry({ start, config: {} }),
  CORE_LEDGER_STATE.entry({ start, config: {} }), // for segment results; from S only
  CORE_TX_IDENTIFIERS.entry({ start, config: {} }), // for lookups by identifier; any height
  MOD_CHAIN.entry({ start, config: {} }),
  ```

  Below `mod-chain`'s own first height a block may not have been parsed, if `core-block-parsed` started above it, and
  the module cannot tell such a block from an empty one: started at `core-block-parsed`'s first height, `mod-chain`
  never has to say "unknown" (`transactions: null`, below).
- **Values:** hashes are `0x` and 64 lowercase hex digits, in a request and in an answer. A hash in another case or
  without the prefix is refused: Midnight writes hashes as plain hex, so a client adds `0x`. Heights are digits in a
  string; a transaction's index, its size, a segment's number and a protocol version are JSON numbers. A block time is
  RFC 3339 in UTC, with milliseconds when it has any. The protocol version is the spec version of the runtime in force
  at the block's height, the official indexer's `protocolVersion`.
- **One read per answer.** Each answer is read at the latest committed height; nothing above that height is shown.
  Every answer's headers give that height and its block hash, `X-Umbra-Height` and `X-Umbra-Hash` (module guide §7).
  Only `getHead`, whose answer they are, gives them in the body.

## `getTransaction`

Every stored transaction with a hash, or with an identifier, by height, then index: exactly one of `hash` and
`identifier`. Nothing found gives an empty list, status 200, so a client that polls after a submission gets the height
read, in `X-Umbra-Height`, either way.

```jsonc
// GET /mod-chain/v1/transaction?hash=0x5b1e…09c4, before the block that holds it commits
// X-Umbra-Height: 3672992
{ "transactions": [] }

// The same request one block later
// X-Umbra-Height: 3672993
{
  "transactions": [
    { "hash": "0x5b1e…09c4", "height": "3672993", "txIndex": 0, "blockHash": "0x2c4b…7e",
      "blockTime": "2026-12-02T14:03:12Z", "protocolVersion": 2001100, "kind": "regular", "size": 2201,
      "outcome": "success", "segments": [{ "segment": 0, "success": true }, { "segment": 1, "success": true }],
      "identifiers": ["0x00d41f…a7"] }
  ]
}
```

| Field | Meaning |
|---|---|
| `hash` | its hash: by identifier, not always the one the client submitted |
| `height`, `txIndex` | the block that holds it and its index there |
| `blockHash`, `blockTime` | that block's hash and time |
| `protocolVersion` | the spec version in force at that height |
| `kind` | `regular` or `system` |
| `size` | its size in bytes |
| `outcome` | `success` (every segment applied), `partial` (segment 0 and some fallible segments) or `failure`; a failed transaction was included in its block and is answered like any other |
| `segments` | each segment's result, segment 0 (the guaranteed one) first; `[]` for a system transaction; `null` on an instance without `core-ledger-state` |
| `identifiers` | its identifiers, as `0x` hex, in the ledger's order (`Transaction.identifiers()`); `[]` for a system transaction; `null` at a height `core-tx-identifiers` did not run at |

- **A hash can name two transactions.** Preprod holds one 86-byte transaction at heights 232,486 and 232,495: its hash
  gives two rows, lower height first. A client that submitted takes the first row above the height it read before
  submitting.
- **An empty list proves nothing below `mod-chain`'s first height**, where a block may not have been parsed.
- **By identifier.** A wallet watches its pending transaction by an identifier (`Transaction.identifiers()` of what it
  submitted, with `0x` added), not by its hash: a transaction merged with another party's keeps its identifiers and
  gets a new hash. Every stored transaction holding the identifier is answered, each with its own hash. The lookup
  needs `core-tx-identifiers`, refused `identifiers-unavailable` without it; that module may start at any height, and a
  transaction stored below its first height has no identifier stored, so it is not found by one.

## `getBlock`

A block by exactly one of `height` and `hash`: its header and its transactions by index, each as in `getTransaction`
without the block's own fields. By height and by its hash, the answer is the same.

```jsonc
// GET /mod-chain/v1/block?height=3672993  (or ?hash=0x2c4b…7e)
// X-Umbra-Height: 3705915, the committed height read at; the body holds the block asked for
{
  "block": {
    "height": "3672993", "hash": "0x2c4b…7e", "parentHash": "0x8d0f…a1", "blockTime": "2026-12-02T14:03:12Z",
    "protocolVersion": 2001100,
    "transactions": [
      { "hash": "0x5b1e…09c4", "txIndex": 0, "kind": "regular", "size": 2201, "outcome": "success",
        "segments": [{ "segment": 0, "success": true }, { "segment": 1, "success": true }],
        "identifiers": ["0x00d41f…a7"] }
    ]
  }
}
```

- `parentHash`: the hash stored at the height below; for block S, the parent hash stored with it
  (`core_chain.identity.start_parent_hash`).
- `transactions`: a list, empty for a block without a transaction, or `null` for a block below `mod-chain`'s own first
  height with no transaction row: not parsed, or empty.
- `identifiers`: as in `getTransaction`, so a client following blocks can match a pending transaction without a
  lookup per transaction.

## `getBlocks`

A range of blocks in height order, each in `getBlock`'s shape, with the parts `include` names. A sync reads the chain a
range at a time and continues from `next`.

```jsonc
// GET /mod-chain/v1/blocks?from=3672992&to=3672993
{
  "from": "3672992", "to": "3672993", "next": null,
  "blocks": [
    { "height": "3672992", "hash": "0x8d0f…a1", "parentHash": "0x55e2…10", "blockTime": "2026-12-02T14:03:06Z",
      "protocolVersion": 2001100, "transactions": [] },
    { "height": "3672993", "hash": "0x2c4b…7e", "parentHash": "0x8d0f…a1", "blockTime": "2026-12-02T14:03:12Z",
      "protocolVersion": 2001100,
      "transactions": [
        { "hash": "0x5b1e…09c4", "txIndex": 0, "kind": "regular", "size": 2201, "outcome": "success",
          "segments": [{ "segment": 0, "success": true }, { "segment": 1, "success": true }],
          "identifiers": ["0x00d41f…a7"] } ] }
  ]
}
```

| Parameter | Meaning |
|---|---|
| `from` | the first height; at or above `mod-chain`'s own first height, at or below the committed height |
| `to` | the last height; the committed height without it |
| `include` | the parts, comma-separated, each once: `contracts`, `zswap`, `unshielded`, `zswap-root`, `mints` |
| `contract` | only with `include=contracts`: 1 to 100 contract addresses, comma-separated |
| `skip` | `empty`: leave out each block with no transaction and nothing in the requested parts, except the answer's last block |

- **The bounds are the core's.** An answer covers `from` up to the smallest of `to`, the committed height and
  `from + apiRangeHeights − 1`, and stops after the block with which its UTF-8 length (the whole answer ending at
  that block: its fields, its blocks and the commas between them) reaches `apiRangeBytes`. So no answer passes
  `apiRangeBytes` by more than its last block, and it always holds at least one block. A block whose contract states
  do not all fit is left for the next answer; only an answer's first block can hold states without their bytes
  (`refused` `answer-full`). Both are settings of the `core` entry (1,000 heights and 16 MiB by default); the module
  holds no limit of its own.
- **`to` and `next`.** `to` is the last height given, and `next` the height after it, or `null` when `to` is the
  request's `to` (the committed height when the request gives none). A client asks again from `next`; a `next` above
  the committed height is answered once `getHead` passes it.
- **One read.** Every block of an answer is read at one committed height, the one in `X-Umbra-Height`, so none is
  newer than it.
- **A part's core module** must run where the part is read. A part whose module this instance does not run, or which
  a revision stopped below the committed height, is refused `part-unavailable`. A `from` at which the module was not
  active is refused `not-recorded`, naming the heights it covers; a range that passes a height at which it stops is
  cut there, as the byte bound cuts it, and `next` says where to continue.
- **A part this build does not serve:** `mints` is refused `part-unavailable`.

| Part (`include`) | Field of each block | Read from | Core module it needs |
|---|---|---|---|
| `contracts` | `contracts`: `perTransaction`, `actions` (each chain event naming a transaction that called, maintained or deployed a contract: `txIndex`, `eventIndex`, `kind`, `address`, by transaction then event) and `states` (by contract address: the state after the block, or, where `core-contract-tx-states` was active at the block, after each transaction that touched the contract, in transaction order) | `core_chain_events.contract_actions` with `core_block_parsed.transactions`; `core_contract_states.states`; `core_contract_tx_states.states`; the stored nodes | `core-contract-states` (`core-contract-tx-states` for the states after each transaction) |
| `zswap` | `zswap`: `inputs` (nullifiers) and `outputs` (commitments with their tree index), each with `txIndex`, `eventIndex`, `logicalSegment`, `physicalSegment` and `contract` (the owning contract, or `null` for a user's coin), by transaction then event | `core_ledger_state.zswap_inputs`, `zswap_outputs` | `core-ledger-state` |
| `zswap-root` | `zswapRoot`: `root` and `firstFree` (the tree's size) of the zswap commitment tree after the block | `core_ledger_state.zswap_tree`, its last row at or below the block | `core-ledger-state` |
| `unshielded` | `unshielded`: `created` (by transaction and position) and `spent` (by spending transaction, intent hash and output number, with `createdHeight` and `createdTxIndex`), each with `txIndex`, `intentHash`, `outputNo`, `owner`, `tokenType` and `value`, every address | `core_unshielded.outputs`, by `height` and by `spent_height` | `core-unshielded` |

```jsonc
// GET /mod-chain/v1/blocks?from=3672993&to=3672993&include=zswap,zswap-root,unshielded  (one block's parts)
"zswap": {
  "inputs":  [ { "txIndex": 0, "eventIndex": 0, "logicalSegment": 0, "physicalSegment": 0,
                 "nullifier": "0x9e02…44", "contract": null } ],
  "outputs": [ { "txIndex": 0, "eventIndex": 1, "logicalSegment": 0, "physicalSegment": 0,
                 "commitment": "0x1c7d…e8", "treeIndex": "61234", "contract": null } ] },
"unshielded": {
  "created": [ { "txIndex": 0, "intentHash": "0x…", "outputNo": 1, "owner": "mn_addr_preprod1q…7k",
                 "tokenType": "0x00…00", "value": "400000" } ],
  "spent":   [ { "txIndex": 0, "intentHash": "0x…", "outputNo": 0, "owner": "mn_addr_preprod1q…7k",
                 "tokenType": "0x00…00", "value": "1000000", "createdHeight": "3650112", "createdTxIndex": 1 } ] },
"zswapRoot": { "root": "0x0b5e…d1", "firstFree": "61236" }
```

```jsonc
// GET /mod-chain/v1/blocks?from=3673010&to=3673010&include=contracts&contract=0x3f7a…c2
// Where core-contract-tx-states was not active at the block: one state, after the block
"contracts": {
  "perTransaction": false,
  "actions": [
    { "txIndex": 0, "eventIndex": 4, "kind": "call", "address": "0x3f7a…c2" },
    { "txIndex": 2, "eventIndex": 9, "kind": "call", "address": "0x3f7a…c2" } ],
  "states": [ { "address": "0x3f7a…c2", "txIndex": null, "ledger": "v9", "state": "0x…" } ] }

// Where it was active: a state after each touching transaction, the last the state after the block
  "perTransaction": true,
  "states": [
    { "address": "0x3f7a…c2", "txIndex": 0, "ledger": "v9", "state": "0x…" },
    { "address": "0x3f7a…c2", "txIndex": 2, "ledger": "v9", "state": "0x…" } ]
```

- **`contracts`, actions.** Each `contract_actions` row of the block, with the regular transaction at the same height
  and phase; its stored hash must be the event's, or the request fails as a defect. These are the node's events: a
  call whose own segment failed is not among them, even when its guaranteed transcript ran.
- **`contracts`, states.** One entry per contract `core_contract_states` has a row for at the block, `txIndex` null,
  where `core-contract-tx-states` was not active at the block (`perTransaction` false). Where it was, by the
  configuration history with each revision ended at the next revision of its entry, the module's rows in transaction
  order, each with its `txIndex` (`perTransaction` true); a contract the module has no row for there (only actions
  that did not apply named it) gets its state after the block, `txIndex` null, and `perTransaction` stays true. That
  module does not cut a range: a block where it was not active gets the states after the block.
- **Only while `core-contract-tx-states` is in the build.** The states after each transaction are served only while
  the instance's build runs that module. Once it is removed, the blocks it recorded earlier are answered with their
  states after the block (`perTransaction` false), though its rows stay in the database. At the ledger 8 → 9 conversion block every contract
  has a state and most have no action.
- **A state entry** gives `address`, `txIndex`, `ledger` (the ledger version its bytes decode with) and `state`, the
  state's tagged serialization as `ContractState.serialize` gives it, in `0x` hex, as `mod-contracts`' `getState`
  gives it. Without its bytes, `state` is `null` and `refused` says why: `ledger-v8` (a ledger 8 state, which is not
  loaded), `too-large` (over the state reader's bound, 16 MiB of nodes), `answer-full` (the answer reached
  `apiRangeBytes` before it, in the answer's first block only). `mod-contracts`' `getState` serves the state after a block only: a refused entry's
  state after the block (`txIndex` null, or the block's last transaction for the contract) is read through `getState`
  at the block's height; a refused state after an earlier transaction of the block has no other route yet.
- **`contract`** keeps only the actions and states of the contracts it names.
- **Values:** an unshielded owner is its Bech32m address of the instance's network (`networkId` on a `custom`
  network); contract addresses, nullifiers, commitments, roots, intent hashes and token types are `0x` and lowercase
  hex; tree indexes, values and heights are digits in a string; transaction, event and output indexes and segments
  are JSON numbers.
- **With `skip=empty`** a block is left out only when it has no transaction and nothing in any requested part;
  for `zswap-root`, a block has something only where the tree changed at it; for `contracts`, where it has an action or
  a state (the conversion block has states and no transaction).
- **An output created and spent in one block** is in that block's `created` and `spent`. Spent outputs of one
  transaction are listed by intent hash and output number, not in the order the ledger spent them: no column holds
  that order.

## `getHead`

The committed height a read sees, its block hash, time and protocol version.

```jsonc
// GET /mod-chain/v1/head
{ "height": "3705915", "hash": "0x91aa…03", "blockTime": "2026-12-08T10:41:30Z", "protocolVersion": 2001100 }
```

## A GraphQL client

A client built for the official Midnight indexer's GraphQL API (midnight-js's `indexerPublicDataProvider`,
effectstream's batcher) that is pointed at UmbraDB gets one plain error naming what to use instead, over HTTP and over
WebSocket. UmbraDB serves no part of that API.

| Where | Answer |
|---|---|
| `POST` or `GET /api/<version>/graphql` (`mod-chain`'s, `/api/v4/graphql` and its alias `/api/v3/graphql` among them) | status 200, `Content-Type: application/json; charset=utf-8`, the body below, whatever the query, variables, operation name or headers; nothing is read |
| A WebSocket upgrade offering `graphql-transport-ws` or `graphql-ws`, at any path (the core's) | completed with the first of those offered, then closed at once with code 4400 and the same text; no subscription is made |

```jsonc
// POST /api/v4/graphql  {"query":"query { block { protocolVersion } }"}
{ "errors": [ {
    "message": "UmbraDB does not serve the Midnight indexer GraphQL API. Use the UmbraDB public data provider instead.",
    "extensions": { "code": "UMBRADB_GRAPHQL_NOT_IMPLEMENTED" } } ] }
```

- **Status 200, on purpose.** Apollo's `RetryLink`, which midnight-js uses, sends a request that got 300 or more four
  more times, up to 10 s apart, before the dApp sees an error. A 200 answer's errors reach it after one request:
  `queryLatestProtocolVersion` rejects with Apollo's `CombinedGraphQLErrors`, whose message is the text.
- **Code 4400.** `graphql-ws` does not reconnect after it, and keeps the reason, which is 102 bytes. midnight-js offers
  `graphql-transport-ws+deflate, graphql-transport-ws`; the answer is `graphql-transport-ws`. An upgrade with no
  GraphQL subprotocol is UmbraDB's own subscription protocol, as before.
- **The URLs a wallet reports** for an UmbraDB instance, in the official indexer's layout: `indexerUri`
  `<UmbraDB API base>/api/v4/graphql` and `indexerWsUri` `<UmbraDB API base, ws or wss>/api/v4/graphql/ws`.
- **An instance a wallet reports as its `indexerUri` runs `mod-chain`.** Without it the GraphQL path answers 404 and a
  dApp sees no explanation; the WebSocket close is the core's and needs no module.
- A body that is not JSON, or over the 1 MiB limit, gets the module API's own 400 or 413 before the handler runs, as on
  every path.

## Errors

Every error is `{ "error": { "code": <string>, "message": <string> } }`, the module API's envelope; a message never
echoes the input.

| Status | Code | When |
|---|---|---|
| 400 | `invalid-request` | a hash that is not `0x` and 64 lowercase hex digits, an identifier that is not `0x` and whole bytes of lowercase hex, a malformed height, `getTransaction` with neither or both of `hash` and `identifier`, `getBlock` with neither or both of `height` and `hash`, a parameter the route does not declare |
| 400 | `identifiers-unavailable` | `getTransaction` with an `identifier` on an instance that does not run `core-tx-identifiers` |
| 400 | `height-ahead` | `getBlock` with a height above the committed height; `getBlocks` with a `from` above it |
| 400 | `before-start` | `getBlocks` with a `from` below `mod-chain`'s own first height, where a block may not have been parsed |
| 400 | `not-recorded` | `getBlocks` with a `from` at which a requested part's core module was not active |
| 400 | `part-unavailable` | `getBlocks` with a part whose core module this instance does not run at the committed height, or which this build does not serve (`mints`) |
| 400 | `invalid-request` (`getBlocks`) | a `from` above `to`, an unknown or repeated part, a `contract` without `include=contracts`, more than 100 contracts, a malformed value |
| 404 | `no-block` | `getBlock` with a height below the first stored block, or a hash no stored block has |

The module API's own answers apply as for every route: 404 for a path the module has no route for, 405 for a method
other than `GET`, 503 `no-committed-height` before block S commits (the head included), 504 `query-timeout` for a
read past `apiReadTimeoutMs`, 500 `internal-error` for anything else.

## Not served

- Raw transaction bytes, fees and block authors.
- A topic of transactions by hash or of ranges, and the transactions of a contract. A client follows the head with
  `getHead`.
