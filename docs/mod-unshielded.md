# `mod-unshielded`

The API of the `mod-unshielded` module over `core-unshielded`'s table: an address's unshielded outputs, for a wallet
that syncs by address. Two routes and one topic.

- **Routes:** `mod-unshielded.getOutputs` and `mod-unshielded.getChanges`, registered with the core (module guide §7),
  which serves them over HTTP at `GET /mod-unshielded/v1/outputs` and `GET /mod-unshielded/v1/changes` on the module
  API (`listen.api`). Implementation: `src/features/mod-unshielded/`.
- **Topic:** `mod-unshielded.changes`, on the module API's WebSocket: each block's changes of the addresses a
  subscription names (module guide §7, topic filters).
- **A feature module:** it owns no table. It needs the core module `core-unshielded`, which stores the
  outputs (module guide §9); a configuration enables both, with `core-ledger-state` and what it needs:

  ```ts
  CORE_UNSHIELDED.entry({ start: 0, config: {} }),
  MOD_UNSHIELDED.entry({ start: 0, config: {} }),
  ```

- **Schemas:** inputs, outputs and the topic's message are zod schemas (`schemas.ts`), which the core keeps as JSON
  Schema. Every input is checked before the handler runs, and every output and message is written with its schema.
- **An address** is the unshielded address as Midnight wallets, the DApp connector and the official indexer write
  it: Bech32m text over the owner's 32 bytes, `mn_addr1…` on Mainnet and `mn_addr_<network>1…` on any other network
  (`mn_addr_preprod1…`, `mn_addr_preview1…`, `mn_addr_undeployed1…`), in lowercase. A request's `address`, a
  subscription's filter and a message's `address` all take and give this text, and no other form: hex, an address
  of another network, another kind of address (`mn_shield-addr…`, `mn_dust…`) and an uppercase form are refused.
- **The network** is the core's `network` setting. On a `custom` network the module's one setting, `networkId`,
  names it (`MOD_UNSHIELDED.entry({ start: 0, config: { networkId: "dev" } })` gives `mn_addr_dev1…`); it is
  required there and refused on a known network.
- **Other bytes and integers:** an intent hash, a token type and a block hash are `0x` and lowercase hex. A height and a value are
  digits in a string, which no JSON reader rounds; an output number and a transaction's index are JSON numbers.
- **Public data:** an address and its outputs are public on chain. The server sees which address a request names.

## A wallet's sync

1. **All of it, once.** Read `getOutputs` for the address, following `nextCursor` to the last page. Every page states
   the same `height`: keep it as the synced height.
2. **Then only what changed.** Read `getChanges` with `since` set to the synced height, again to the last page, and
   replace the copy of each returned row, by `intentHash` and `outputNo`. A row may be returned twice (see
   `getChanges`): replacing by that key drops the repeat. The answer's `height` is the new synced height.
3. **Live.** Subscribe to `mod-unshielded.changes` with the address. The acknowledgement gives a committed height H:
   read `getChanges` once more, up to H, then apply each frame from H + 1 on. A frame's height is then the synced
   height.

The balance of a token is the sum of the unspent rows (`spentHeight` null) of its `tokenType`.

## `getOutputs`

Every output of an address, spent or not, in creation order.

```
GET /mod-unshielded/v1/outputs?address=mn_addr_preprod1q…7k
GET /mod-unshielded/v1/outputs?address=mn_addr_preprod1q…7k&limit=500&cursor=<nextCursor>
```

| Parameter | Value |
|---|---|
| `address` | the owner's unshielded address of this network, as Bech32m text (`mn_addr_preprod1…` on Preprod); required |
| `limit` | rows a page, 1 to 1,000; 100 without it |
| `cursor` | the `nextCursor` of an earlier answer of this route for the same address |

## `getChanges`

The outputs of an address created above `since` or spent above it. An output created and spent at or below `since` is
not returned: the wallet already holds it as spent.

```
GET /mod-unshielded/v1/changes?address=mn_addr_preprod1q…7k&since=3672000
```

| Parameter | Value |
|---|---|
| `address` | as for `getOutputs`; required |
| `since` | the height the wallet is synced to: an integer from 0, as digits; required. Above the committed height it is refused `since-above-height` |
| `limit` | as for `getOutputs` |
| `cursor` | the `nextCursor` of an earlier answer of this route for the same address and `since` |

Rows come in two parts: first the outputs created above `since`, in creation order (each with its spend, if it has
one); then the outputs spent above `since`, by where they were spent.

**A row may be returned twice. This is by design, and a client drops the repeats.** An output created above `since`
and spent above it is in both parts, on the same page or on two pages of the pass, with the same values both times.
Each part then reads exactly the rows of its page from its own index, with no row to skip, so a page costs the same
for every address. A client that keeps one row per `intentHash` and `outputNo` and replaces it with each returned
row needs nothing more; a client that counts or lists an answer's rows drops the repeats by that key first.
`getOutputs` returns every row once.

## Answer

Both routes answer the same shape.

```json
{
  "height": "3705915",
  "hash": "0x…",
  "outputs": [
    { "intentHash": "0x…", "outputNo": 0, "tokenType": "0x00…00", "value": "1000000",
      "height": "3650112", "txIndex": 1, "blockTime": "2026-11-28T09:12:36Z",
      "spentHeight": "3672993", "spentTxIndex": 0, "registeredForDustGeneration": true },
    { "intentHash": "0x…", "outputNo": 1, "tokenType": "0x00…00", "value": "400000",
      "height": "3672993", "txIndex": 0, "blockTime": "2026-12-02T14:03:12Z",
      "spentHeight": null, "spentTxIndex": null, "registeredForDustGeneration": false }
  ],
  "nextCursor": null
}
```

- `height`, `hash`: the committed block the rows were read at.
- `intentHash`, `outputNo`: the output's identity, as the ledger names it and as a spend names it. A wallet keeps one
  row for each pair.
- `tokenType`: 32 bytes; NIGHT is 32 zero bytes. `value`: in the token's smallest unit, up to 2^128 − 1.
- `height`, `txIndex`: the block that created the output and the transaction's index in it. `blockTime`: that block's
  time, RFC 3339 in UTC, with milliseconds when it has any.
- `spentHeight`, `spentTxIndex`: the block and the transaction that spent it; both `null` while it is unspent at the
  answer's `height`.
- `registeredForDustGeneration`: whether the output generates Dust: `true` when the ledger 9 Dust state holds a
  generation record for it (`core-dust-generations` stored a first coin whose initial nonce is the output's,
  `dustInitialNonce(outputNo, intentHash)`). Only a NIGHT output can be `true`, and an output created under ledger 8 is
  `false`, as on midnight-indexer. A fork that wipes the Dust state stops every earlier record generating: after it,
  an output created before it is `false`, as it is on midnight-indexer. It is `null` on a server that does not run `core-dust-generations`. With that
  module, `mod-unshielded` adds an index on `core_dust_generations.first_coins (initial_nonce)`.
- `nextCursor`: opaque text to send as `cursor` for the next page; `null` on the last page. An address with no row
  answers an empty `outputs`.

## Rules

| Rule | Meaning |
|---|---|
| One height for a pass | The first page is read at the latest committed height. Its cursor carries that height, and every later page is read at it and states it, with that block's hash: a pass shows no output created and no spend made above it, however many blocks commit while the wallet pages. What changed meanwhile comes with the next `getChanges` since that height. |
| What counts | An output exists when the part of the transaction that creates it applied: a guaranteed offer's when the transaction did not fail, a fallible offer's when its own segment succeeded, a claim's when the claim succeeded. A spend counts by the same rule. A failed transaction changes nothing. |
| Claims | A claim of block rewards or of bridged NIGHT gives one NIGHT output with output number 0. |
| Rows are replaced, never removed | A row a wallet holds is returned again to say it is now spent. No row a wallet holds ever becomes invalid: the database holds finalized blocks only. |
| Repeats in `getChanges` | A pass of `getChanges` returns an output created and spent above `since` twice, the same row both times. A client drops repeats by `intentHash` and `outputNo`. |
| Bounded cost | Each page reads its rows from one index of the table in its order (a `getChanges` page that crosses from the first part to the second, from each of the two), `limit` rows and one or two more; no request reads all the rows of an address and none skips rows. |

## The topic `mod-unshielded.changes`

For each block, one message per address the block touched. The topic declares a filter on the message's `address`:
a subscription names 1 to 256 addresses and receives only their messages. `address` is required, so the list form of
`subscribe`, which gives no filter, is refused for this topic. A filter's value is compared with the message's
`address` as text, so give each address exactly as the wallet writes it for this network, in lowercase: a value in
another form is accepted and matches no message.

```jsonc
→ { "type": "subscribe", "topics": { "mod-unshielded.changes": { "address": ["mn_addr_preprod1q…7k"] } } }
← { "type": "subscribed", "topics": ["mod-unshielded.changes"], "height": "3672992" }
← { "type": "height", "height": "3672993", "hash": "0x…", "messages": [
    { "topic": "mod-unshielded.changes", "value": {
        "address": "mn_addr_preprod1q…7k",
        "spent":   [{ "intentHash": "0x…", "outputNo": 0, "tokenType": "0x00…00", "value": "1000000", "txIndex": 0,
                     "registeredForDustGeneration": true }],
        "created": [{ "intentHash": "0x…", "outputNo": 1, "tokenType": "0x00…00", "value": "400000", "txIndex": 0,
                     "registeredForDustGeneration": false }] } } ] }
```

- `spent`: the address's outputs the block spent; `created`: those it created. Each list is in the block's order:
  by transaction, and within one as the ledger applied it. An output created and spent in one block is in both.
  `txIndex` is the transaction that created the row (in `created`) or spent it (in `spent`); the frame's `height` is
  the block. `registeredForDustGeneration` is as in the routes' answer.
- A block with no change of a subscription's addresses gives it a frame with no message.
- `incompleteResponse`: a message carries at most 256 changes. For an address with more in one block, the message
  has `"incompleteResponse": true` and both lists are empty: read `getChanges` with `since` set to the height before
  the frame's. The field is in no other message: it is never `false`.

  ```json
  { "address": "mn_addr_preprod1q…7k", "incompleteResponse": true, "spent": [], "created": [] }
  ```
- Nothing is kept for a subscriber that was not connected: after a reconnection, read `getChanges` since the synced
  height, up to the new acknowledgement's height.

## Errors

Every error is `{ "error": { "code": <string>, "message": <string> } }`, the module API's envelope; a message never
echoes the input.

| Kind | Code | When |
|---|---|---|
| `invalid-argument` (400) | `invalid-request` | a missing `address` or one that is not an unshielded address of this network, a malformed `since`, `limit` or `cursor`, a parameter the route does not declare, or a cursor this route did not give for that address (and, for `getChanges`, that `since`) |
| `out-of-range` | `since-above-height` | `getChanges` with a `since` above the committed height |
| `out-of-range` | `height-not-committed` | a cursor whose pass read at a height this database has not committed (a cursor of another server) |

The module API's own answers apply as for every route: 404 for a path the module has no route for, 405 for a method
other than `GET`, 503 `no-committed-height` before the first block commits, 504 `query-timeout` for a read past
`apiReadTimeoutMs`, 500 `internal-error` for anything else.

## Not served

- Balances by token: a wallet sums its unspent rows.
- Transaction identifiers, paid fees and a transaction's outcome.
- Private reads by address.
