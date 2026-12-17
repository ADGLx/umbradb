# `mod-contracts`

The API of the `mod-contracts` module over the contract core tables: a contract's state, the ledger parameters and the
block they are read at, in one request; where a contract was deployed; and a contract's MIP-0002 events with their
fields decoded.

- **Routes:** `mod-contracts.getState`, `mod-contracts.getDeploy` and `mod-contracts.getEvents`, registered with the
  core (module guide §7), which serves them over HTTP at `GET /mod-contracts/v1/state`, `GET /mod-contracts/v1/deploy`
  and `GET /mod-contracts/v1/events` on the module API (`listen.api`). Implementation: `src/features/mod-contracts/`.
- **One index** on a core table, `contract_logs.logs (contract_address, height, tx_index, log_index)`, which UmbraDB
  builds at startup (module guide, table indexes).
- **A feature module:** it owns no table, has no migration, and may be added at any height. It needs the core modules
  that store contracts, each from genesis: `core-ledger-state` (the stored nodes, the deploys), `core-ledger-parameters`,
  `core-contract-states` and `core-contract-logs-full`, with what they need. A configuration enables them together:

  ```ts
  CORE_LEDGER_STATE.entry({ start: 0, config: {} }),
  CORE_LEDGER_PARAMETERS.entry({ start: 0, config: {} }),
  CORE_CONTRACT_STATES.entry({ start: 0, config: {} }),
  CORE_CONTRACT_LOGS_FULL.entry({ start: 0, config: {} }),
  MOD_CONTRACTS.entry({ start: 0, config: {} }),
  ```

  Those core modules are off by default and cannot start mid-chain: an instance serves contracts only if it synced
  with them from genesis, or was restored from a backup that did. Without one of them, startup refuses the module and
  names the item it misses (`item-no-provider`).
- **One setting**, `maxStateBytes` (operational): the most bytes of stored nodes one state read may take; 16,777,216
  (16 MiB) by default, at least 1. A larger state is refused `state-too-large`.
- **Bytes and integers:** a contract address, a block hash and a transaction hash are 32 bytes, `0x` and 64 lowercase
  hex digits, in a request and in an answer; a state and the parameters are `0x` hex of any length. Midnight writes
  these values as hex, never Bech32m. A height is digits in a string, which no JSON reader rounds; a transaction's
  index, a log's index, a segment, a log version and a protocol version are JSON integers; an amount in an event's
  fields is digits in a string.
- **One state per answer:** each answer is one read at the latest committed height, given as `height` and `hash`.

## `getState`

A contract's state at a height, with what a page needs to build a call on it.

```
GET /mod-contracts/v1/state?address=0x5c1f…e2a0
GET /mod-contracts/v1/state?address=0x5c1f…e2a0&height=3650112
```

| Parameter | Value |
|---|---|
| `address` | the contract's address, 32 bytes as `0x` and lowercase hex; required |
| `height` | the height to read at, as digits; the committed height without it. Above it, refused `height-ahead` |

```jsonc
{
  "height": "3705915",                          // the committed height the request was read at, and its hash
  "hash": "0x9a…41",
  "block": { "height": "3705915", "hash": "0x9a…41", "protocolVersion": 2001100 },   // the asked block
  "state": { "height": "3705012", "hash": "0x51…c8", "protocolVersion": 2001100, "bytes": "0x6d69646e696768743a…" },
  "parameters": "0x6d69646e696768743a…"
}
```

- `block`: the asked height, its hash, and its protocol version: the runtime's spec version in force there. A page
  builds its call on `block.hash`.
- `state.height`: the last block at or below the asked one that touched the contract (called it, deployed it, or
  maintained it); `state.hash` and `state.protocolVersion` are that block's. `state.bytes`: the contract's state after that block, as
  `ContractState.serialize` gives it, for `ContractState.deserialize`. Two transactions of one block that touch a
  contract give one state, the one after both.
- `parameters`: the ledger parameters in force after the asked block, in the ledger's tagged serialization, for
  `LedgerParameters.deserialize`.

Read two contracts at one `height` to have both at the same block. The state at a deploy's height is the state after
the deploy's block: if another transaction of that block touched the contract, it is the state after that one.

## `getDeploy`

Where a contract was deployed, for a page that has only its address.

```
GET /mod-contracts/v1/deploy?address=0x5c1f…e2a0
```

```json
{
  "height": "3705915", "hash": "0x9a…41",
  "deploy": { "height": "3650112", "blockHash": "0x3e…07", "blockTime": "2026-11-28T09:12:36Z",
              "txIndex": 1, "txHash": "0x7d…c3", "outcome": "success", "segment": 0 }
}
```

- `height`, `blockHash`, `blockTime`: the deploy's block; its time is RFC 3339 in UTC, with milliseconds when it has
  any.
- `txIndex`, `txHash`: the deploying transaction. A transaction is named by its block and index: one hash can be at
  two heights.
- `outcome`: the transaction's outcome, `success` or `partial` (a deploy in a transaction one of whose other segments
  failed). `segment`: the deploy's logical segment.
- No state: read `getState` with `height` set to the deploy's height.

Only an applied deploy is recorded: an address whose deploy failed answers `contract-not-found`.

## `getEvents`

A contract's MIP-0002 events, optionally of some types and within heights, in `(height, txIndex, logIndex)` order, a
page at a time, each with its fields decoded.

```
GET /mod-contracts/v1/events?address=0x5c1f…e2a0
GET /mod-contracts/v1/events?address=0x5c1f…e2a0&types=Misc,UnshieldedReceive&fromHeight=3650000&limit=2
GET /mod-contracts/v1/events?address=0x5c1f…e2a0&cursor=<nextCursor>&limit=2
```

| Parameter | Value |
|---|---|
| `address` | the contract's address; required, on every page |
| `types` | event types separated by commas, each at most once: `ShieldedSpend`, `ShieldedReceive`, `ShieldedMint`, `ShieldedBurn`, `UnshieldedSpend`, `UnshieldedReceive`, `UnshieldedMint`, `UnshieldedBurn`, `Paused`, `Unpaused`, `Misc`; every type without it |
| `fromHeight` | the lowest height, inclusive; 0 without it. Above the committed height, the page is empty |
| `toHeight` | the highest height, inclusive; the committed height without it, and taken as the committed height when above it |
| `limit` | events a page, 1 to 1,000; 100 without it |
| `cursor` | the `nextCursor` of an earlier page of the pass, with the same `address` and without `types`, `fromHeight` or `toHeight`, which travel in it |

```jsonc
{
  "height": "3705915", "hash": "0x9a…41",
  "events": [
    { "height": "3650140", "txIndex": 0, "logIndex": 0, "txHash": "0x41…9e", "blockHash": "0x0b…d2",
      "protocolVersion": 2001100,
      "entryPoint": { "hex": "0x7075626c6973684d65746164617461", "utf8": "publishMetadata" },
      "segment": 0, "version": 1, "eventType": "Misc",
      "fields": { "name": "0x6d69702d30303138000000…00", "payload": "0x01…00" },
      "data": "0x6d69646e696768743a…" },
    { "height": "3650201", "txIndex": 2, "logIndex": 3, "txHash": "0x88…10", "blockHash": "0x6f…3a",
      "protocolVersion": 2001100,
      "entryPoint": { "hex": "0x7472616e73666572", "utf8": "transfer" },
      "segment": 0, "version": 1, "eventType": "UnshieldedReceive",
      "fields": { "recipient": { "kind": "user", "value": "0x1f…a2" }, "domainSep": "0x00…00",
                  "tokenType": "0x2b…e4", "amount": "400000" },
      "data": "0x6d69646e696768743a…" }
  ],
  "nextCursor": "eyJhIjoiMHg1YzFm…",
  "unresolvedSites": 0
}
```

- `height`, `txIndex`, `logIndex`: the event's place. `logIndex` numbers a block's log sites from 0 in emission order,
  so `(height, logIndex)` alone orders a contract's events, and `height × 2^21 + logIndex` is one number that orders
  them (exact below height 2^32, with fewer than 2^21 log sites in a block): the `id` a midnight-js provider gives.
- `txHash`, `blockHash`: the event's transaction and block; `protocolVersion`: the spec version at its height.
- `entryPoint`: the entry point of the call that logged it, as hex, and as text when the bytes are UTF-8 (else
  `null`). `segment`: the logical segment. `version`: the MIP-0002 log version.
- `fields`: the event's fields by name, as the table below gives them; `null` when the data does not decode, with
  `fieldsError` the reason. `data`: the logged value as stored, the ledger's tagged serialization.
- `nextCursor`: send it as `cursor` for the next page; `null` on the last page.
- `unresolvedSites`: under the development-only `core-contract-logs-fast`, the number of the contract's log sites it
  could not read, in the positions this page covers (after the previous page's last event, through this page's last
  event, or through the highest height on the last page), whatever `types` holds: a pass counts each site once. Such a
  site is no event. 0 under `core-contract-logs-full`.

**A pass is one height.** A cursor carries the committed height of the pass's first page: no later page gives an
event above it, however many blocks commit meanwhile, while each answer's `height` and `hash` are its own read. Start
the next pass with `fromHeight` above that height.

**A `types` filter** reads the contract's events in order until the page is full: the index holds no type, so a
filter that matches few of a contract's many events reads more rows for a page, and one past `apiReadTimeoutMs` ends
`query-timeout`.

### Fields

Each event type is a struct that Compact logs as one cell holding one atom of the type's size, its trailing zero
bytes dropped by the ledger. The atom is padded with zero bytes to the size and sliced into the fields, in order.

| Event type | Size | Fields |
|---|---|---|
| `ShieldedSpend` | 32 | `nullifier` |
| `ShieldedReceive` | 578 | `commitment`, `ciphertext` (512 bytes or `null`), `contractAddress` (or `null`) |
| `ShieldedMint` | 81 | `commitment`, `domainSep`, `amount` (or `null`) |
| `ShieldedBurn` | 49 | `nullifier`, `amount` (or `null`) |
| `UnshieldedSpend` | 145 | `sender`, `domainSep`, `tokenType`, `amount` |
| `UnshieldedReceive` | 145 | `recipient`, `domainSep`, `tokenType`, `amount` |
| `UnshieldedMint` | 80 | `domainSep`, `tokenType`, `amount` |
| `UnshieldedBurn` | 113 | `sender`, `tokenType`, `amount` |
| `Paused`, `Unpaused` | 0 | none: `{}`, whatever the data holds |
| `Misc` | 288 | `name` (32 bytes), `payload` (256 bytes) |

- Bytes are `0x` hex of all their bytes: 32 for a hash, a key or an address.
- `amount` is a `Uint<128>` (little-endian in the atom), as digits in a string.
- A field that may be absent (a `Maybe`) is `null` when its tag byte is 0.
- `sender` and `recipient` are `{ "kind": "user", "value": <coin public key> }` or
  `{ "kind": "contract", "value": <contract address> }`.

`fieldsError` gives why `fields` is `null`; the event keeps its place and its `data`:

| `fieldsError` | When |
|---|---|
| `unknown-version` | a log version other than 1, for every type |
| `unknown-serialization` | data that is not the ledger's tagged serialization under a tag this build knows |
| `not-a-cell` | a value that is not a cell of one atom |
| `too-long` | an atom longer than the type's size |
| `too-short` | an `UnshieldedSpend` or `UnshieldedReceive` atom shorter than 129 bytes, or an `UnshieldedBurn` one shorter than 97 (the layouts from before `domainSep`) |

## Errors

Every error is `{ "error": { "code": <string>, "message": <string> } }`, the module API's envelope; a message never
echoes the input.

| Kind | Code | When |
|---|---|---|
| `invalid-argument` (400) | `invalid-request` | the core's input check: a missing `address`, one that is not 32 bytes of `0x` and lowercase hex, a malformed `height`, `fromHeight`, `toHeight` or `cursor`, `types` empty, repeated or naming no event type, a `limit` outside 1 to 1,000, a parameter the route does not declare |
| `invalid-argument` (400) | `empty-range` | `getEvents` with `fromHeight` above `toHeight` |
| `invalid-argument` (400) | `cursor-mismatch` | `getEvents` with a cursor of another address, or with `types`, `fromHeight` or `toHeight` beside a cursor |
| `invalid-argument` (400) | `invalid-cursor` | `getEvents` with text that is not a cursor this route gave |
| `out-of-range` (400) | `height-ahead` | `getState` with a `height` above the committed height; `getEvents` with a cursor whose pass started above this server's committed height (another server's) |
| `not-found` (404) | `contract-not-found` | `getState`: no block at or below the height touched the contract. `getDeploy`: no applied deploy at or below the committed height created it |
| `not-found` (404) | `height-not-stored` | `getState` at a height whose block or ledger parameters this database does not hold |
| `unimplemented` (501) | `ledger-8-state` | `getState` of a state recorded under ledger 8 (below the ledger 9 conversion block, where every contract got a state) |
| `resource-exhausted` (429) | `state-too-large` | `getState` of a state whose stored nodes pass `maxStateBytes` |

The module API's own answers apply as for every route: 404 for a path the module has no route for, 405 for a method
other than `GET`, 503 `no-committed-height` before the first block commits, 504 `query-timeout` for a read past
`apiReadTimeoutMs`, 500 `internal-error` for anything else (a stored state missing a node is one).

## Not served

- A state after one transaction of a block: the route serves the state at the end of a block.
- A contract's zswap state, its initial state at deploy, transaction bytes, fees and block authors.
- Looking a state up by block hash: read the block's height first.
- Unshielded balances held in the state.
- Events by transaction hash, by a field's prefix, or across contracts.
