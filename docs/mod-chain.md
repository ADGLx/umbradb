# `mod-chain`

The API of the `mod-chain` module over core tables: a transaction by its hash, a block by its height or its hash, and
the head. A page that submitted a transaction polls the transaction route until the transaction is stored, then reads
its block, outcome and segment results.

- **Routes:** `mod-chain.getTransaction`, `mod-chain.getBlock` and `mod-chain.getHead`, registered with the core
  (module guide §7), which serves them over HTTP on the module API (`listen.api`):

  | Route | HTTP |
  |---|---|
  | `getTransaction` | `GET /mod-chain/v1/transaction?hash=<0x…>` |
  | `getBlock` | `GET /mod-chain/v1/block?height=<digits>` or `GET /mod-chain/v1/block?hash=<0x…>` |
  | `getHead` | `GET /mod-chain/v1/head` |

  They are listed in `/openapi.json` (with `apiDocs` on). Implementation: `src/features/mod-chain/`.
- **A feature module:** it owns no table, has no setting and may start at any height. It reads the core's tables:

  | Item it requires | Core module | What each answer reads |
  |---|---|---|
  | `blocks` | `core-block-commit` (always on) | `core_block_commit.blocks` (hash, time) and `runtimes` (protocol version) |
  | `chain-identity` | `core-chain` (always on) | block S's parent hash |
  | `block-parsed` | `core-block-parsed` (off by default) | `core_block_parsed.transactions`: hash, kind, size, outcome |
  | `segment-results`, if a part provides it | `core-ledger-state` (off by default) | `core_ledger_state.segment_results` |

  Without `core-ledger-state`, every `segments` is `null`; the outcome is still given.
- **One index** on a core table, which the module declares and UmbraDB builds at startup under the table's owner
  (module guide §7, `tableIndexes`): `core_block_parsed.transactions (tx_hash)`. It is not unique: one transaction
  can be stored at two heights.
- **Start it with `core-block-parsed`.** A configuration enables the module with the core modules it needs, from the
  same height:

  ```ts
  export const modules = [MOD_CHAIN];
  // in `entries`, each from the same start (S, or any height):
  CORE_CHAIN_EVENTS.entry({ start, config: {} }),
  CORE_BLOCK_PARSED.entry({ start, config: {} }),
  CORE_LEDGER_STATE.entry({ start, config: {} }), // for segment results; from S only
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
- **One read per answer.** Each answer is read at the latest committed height and states it with its block hash
  (`height`, `hash`); nothing above that height is shown.

## `getTransaction`

Every stored transaction with a hash, by height, then index. A hash with no stored transaction gives an empty list,
status 200, so a client that polls after a submission gets the height read either way.

```jsonc
// GET /mod-chain/v1/transaction?hash=0x5b1e…09c4, before the block that holds it commits
{ "height": "3672992", "hash": "0x8d0f…a1", "transactions": [] }

// The same request one block later
{
  "height": "3672993",
  "hash": "0x2c4b…7e",
  "transactions": [
    { "height": "3672993", "txIndex": 0, "blockHash": "0x2c4b…7e", "blockTime": "2026-12-02T14:03:12Z",
      "protocolVersion": 2001100, "kind": "regular", "size": 2201, "outcome": "success",
      "segments": [{ "segment": 0, "success": true }, { "segment": 1, "success": true }] }
  ]
}
```

| Field | Meaning |
|---|---|
| `height`, `txIndex` | the block that holds it and its index there |
| `blockHash`, `blockTime` | that block's hash and time |
| `protocolVersion` | the spec version in force at that height |
| `kind` | `regular` or `system` |
| `size` | its size in bytes |
| `outcome` | `success` (every segment applied), `partial` (segment 0 and some fallible segments) or `failure`; a failed transaction was included in its block and is answered like any other |
| `segments` | each segment's result, segment 0 (the guaranteed one) first; `[]` for a system transaction; `null` on an instance without `core-ledger-state` |

- **A hash can name two transactions.** Preprod holds one 86-byte transaction at heights 232,486 and 232,495: its hash
  gives two rows, lower height first. A client that submitted takes the first row above the height it read before
  submitting.
- **An empty list proves nothing below `mod-chain`'s first height**, where a block may not have been parsed.

## `getBlock`

A block by exactly one of `height` and `hash`: its header and its transactions by index, each as in `getTransaction`
without the block's own fields. By height and by its hash, the answer is the same.

```jsonc
// GET /mod-chain/v1/block?height=3672993  (or ?hash=0x2c4b…7e)
{
  "height": "3705915",
  "hash": "0x91aa…03",
  "block": {
    "height": "3672993", "hash": "0x2c4b…7e", "parentHash": "0x8d0f…a1", "blockTime": "2026-12-02T14:03:12Z",
    "protocolVersion": 2001100,
    "transactions": [
      { "hash": "0x5b1e…09c4", "txIndex": 0, "kind": "regular", "size": 2201, "outcome": "success",
        "segments": [{ "segment": 0, "success": true }, { "segment": 1, "success": true }] }
    ]
  }
}
```

- `parentHash`: the hash stored at the height below; for block S, the parent hash stored with it
  (`core_chain.identity.start_parent_hash`).
- `transactions`: a list, empty for a block without a transaction, or `null` for a block below `mod-chain`'s own first
  height with no transaction row: not parsed, or empty.

## `getHead`

The committed height a read sees, its block hash, time and protocol version.

```jsonc
// GET /mod-chain/v1/head
{ "height": "3705915", "hash": "0x91aa…03", "blockTime": "2026-12-08T10:41:30Z", "protocolVersion": 2001100 }
```

## Errors

Every error is `{ "error": { "code": <string>, "message": <string> } }`, the module API's envelope; a message never
echoes the input.

| Status | Code | When |
|---|---|---|
| 400 | `invalid-request` | a hash that is not `0x` and 64 lowercase hex digits, a malformed height, `getBlock` with neither or both of `height` and `hash`, a parameter the route does not declare |
| 400 | `height-ahead` | `getBlock` with a height above the committed height |
| 404 | `no-block` | `getBlock` with a height below the first stored block, or a hash no stored block has |

The module API's own answers apply as for every route: 404 for a path the module has no route for, 405 for a method
other than `GET`, 503 `no-committed-height` before block S commits (the head included), 504 `query-timeout` for a
read past `apiReadTimeoutMs`, 500 `internal-error` for anything else.

## Not served

- Per-intent transaction identifiers, raw transaction bytes, fees, block authors and unshielded outputs.
- A range of blocks, a topic of transactions by hash, and the transactions of a contract.
