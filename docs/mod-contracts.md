# `mod-contracts`

The API of the `mod-contracts` module over the contract core tables: a contract's state, the ledger parameters and the
block they are read at, in one request; and where a contract was deployed.

- **Routes:** `mod-contracts.getState` and `mod-contracts.getDeploy`, registered with the core (module guide §7), which
  serves them over HTTP at `GET /mod-contracts/v1/state` and `GET /mod-contracts/v1/deploy` on the module API
  (`listen.api`). Implementation: `src/features/mod-contracts/`.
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
  index, a segment and a protocol version are JSON integers.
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

## Errors

Every error is `{ "error": { "code": <string>, "message": <string> } }`, the module API's envelope; a message never
echoes the input.

| Kind | Code | When |
|---|---|---|
| `invalid-argument` (400) | `invalid-request` | a missing `address`, one that is not 32 bytes of `0x` and lowercase hex, a malformed `height`, a parameter the route does not declare |
| `out-of-range` (400) | `height-ahead` | `getState` with a `height` above the committed height |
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
