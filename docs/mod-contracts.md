# `mod-contracts`

The API of the `mod-contracts` module over the contract core tables: a contract's state at any height, as its bytes or
as JSON; single fields of that state; where a contract was deployed; the heights at which a contract's state was
recorded; a contract's MIP-0002 events with their fields decoded; and two topics that push each recorded state and
each event to the subscribers of its contract.

- **Routes:** `contracts.getState`, `contracts.getStateFields`, `contracts.getDeploy`, `contracts.getStates` and
  `contracts.getEvents`, registered with the core (module guide §7), which serves them over HTTP at
  `GET /contracts/state`, `POST /contracts/state`, `GET /contracts/deploy`, `GET /contracts/states` and
  `GET /contracts/events` on the module API (`listen.api`).
- **Topics:** `contracts.states` and `contracts.events`, filtered by contract address (and the events by type),
  on the module API's subscriptions (module guide §7, topic filters); described in `/asyncapi.json` and at
  `/docs/events`.
- **A feature module:** it owns no table, has no migration, and may be added at any height. It needs the core modules
  that store contracts, each from genesis: `core-ledger-state` (the stored nodes, the deploys), `core-ledger-parameters`,
  `core-contract-states` and `core-contract-logs`, with what they need. A configuration enables them together:

  ```ts
  CORE_LEDGER_STATE.entry({ start: 0, config: {} }),
  CORE_LEDGER_PARAMETERS.entry({ start: 0, config: {} }),
  CORE_CONTRACT_STATES.entry({ start: 0, config: {} }),
  CORE_CONTRACT_LOGS.entry({ start: 0, config: {} }),
  MOD_CONTRACTS.entry({ start: 0, config: {} }),
  ```

  Those core modules are off by default, and all but `core-contract-logs` cannot start mid-chain: an instance serves
  contracts only if it synced with them from genesis, or was restored from a backup that did. Without one of them,
  startup refuses the module and names the item it misses (`item-no-provider`).
- **Two settings** (operational):
  - `maxStateBytes`: the most bytes of stored nodes one state read may take; 16,777,216 (16 MiB) by default, at least 1.
    A larger state is refused `state-too-large`, and so are the paths of a `getStateFields` request that read, or give,
    more bytes than that.
  - `stateCacheBytes`: the most bytes of contract states kept in memory, those used last, compressed or not;
    67,108,864 (64 MiB) by default, 0 for none.
- **Shared rules:** the error envelope, the module API's own status codes, value formats and the `X-Umbra-…`
  headers are the same for every route (module guide §7 and Appendix A.5).
- **Contract addresses are hex**, `0x` and 64 lowercase hex digits, never Bech32m. `getStates` and `getEvents` give the
  committed height they read at in the body too, as `height` and `hash`, because a client continues from them.

## `getState`

A contract's state at a height, as the bytes `ContractState.serialize` gives, ready for `ContractState.deserialize`.

```
GET /contracts/state?address=0x5c1f…e2a0
GET /contracts/state?address=0x5c1f…e2a0&height=3650112
GET /contracts/state?address=0x5c1f…e2a0&format=json
```

| Parameter | Value |
|---|---|
| `address` | the contract's address, 32 bytes as `0x` and lowercase hex; required |
| `height` | the height to read at, as digits; the committed height without it. Above it, refused `height-ahead` |
| `format` | `bytes`, the default, or `json` ([below](#as-json)) |

```
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Encoding: gzip
ETag: "0x8c…21-gzip"
Vary: Accept-Encoding, Origin
X-Umbra-Height: 3705915
X-Umbra-Hash: 0x9a…41
X-Umbra-Block-Height: 3705915
X-Umbra-Block-Hash: 0x9a…41
X-Umbra-Block-Version: 2001100
X-Umbra-State-Height: 3705012
X-Umbra-State-Hash: 0x51…c8
X-Umbra-State-Version: 2001100

<the state's bytes>
```

```ts
const answer = await fetch(`${server}/contracts/state?address=${address}`);
const state = ContractState.deserialize(new Uint8Array(await answer.arrayBuffer()));
const blockHash = answer.headers.get("X-Umbra-Block-Hash");
```

- **The body** is the contract's state after the last block at or below the asked one that touched the contract
  (called it, deployed it, or maintained it). Two transactions of one block that touch a contract give one state, the
  one after both.
- **`X-Umbra-Block-…`**: the asked block's height, its hash and its protocol version, the runtime's spec version in
  force there. Without `height` it is the committed block the answer was read at, the one `X-Umbra-Height` names. A
  page builds its call on this hash, and takes from the version the ledger version to build it under.
- **`X-Umbra-State-…`**: the height, hash and protocol version of the block the state was recorded at.
  - A client that polls compares the height with the last one it saw: equal is the same record, higher is a new one.
    `height` set to one below it reads the record before it.
  - The hash names the record's block without a request for it: a midnight-js provider gives it as the block hash of
    each state it streams.
  - The version differs from the asked block's when a runtime upgrade lies between the two blocks: it is the version
    the state was recorded under.
- **`ETag`**: the state's key, the `stateKey` of `getStates` and of the topic `contracts.states`, with `-gzip` after it
  on a compressed answer. Send it back as `If-None-Match`: while the contract has that state the answer is a 304 with
  the same headers and no body, and the server does not read the state.
- **Compression**: a client whose `Accept-Encoding` takes gzip gets a state of 2,048 bytes or more compressed. Browsers
  and most HTTP libraries ask for it and give the bytes decompressed. The server compresses a state once and keeps the
  result (`stateCacheBytes`).
- **A part** of the state, with `Range` or the `range` parameter, is of the uncompressed bytes (module guide §7).
- **The ledger parameters** are not here: `GET /chain/parameters?height=…` of [`mod-chain`](mod-chain.md) gives them.
  Ask with the height in `X-Umbra-Block-Height`.
- **An error** is JSON, as on every route: check the status before you read the body.

### As JSON

`format=json` gives the same state in one JSON answer, with the ledger parameters. The bytes are hex there, twice their
size, and it has no `ETag` and is not compressed.

```jsonc
{
  "block": { "height": "3705915", "hash": "0x9a…41", "protocolVersion": 2001100 },   // the asked block
  "state": { "height": "3705012", "hash": "0x51…c8", "protocolVersion": 2001100, "bytes": "0x6d69646e696768743a…" },
  "parameters": "0x6d69646e696768743a…"
}
```

- `block` and `state` hold what the headers of the bytes hold, and `state.bytes` is their body.
- `parameters`: the ledger parameters in force after the asked block, in the ledger's tagged serialization, for
  `LedgerParameters.deserialize`, under the ledger version of `block.protocolVersion`.

### The time it takes

The first read of a state rebuilds it from its stored nodes (36 ms on average for Preprod's states, 122 ms at most,
measured); later reads take it from memory. States are rebuilt one after the other, so when many different ones are
asked for at once a request waits its turn: past the core's `apiFinishTimeoutMs` (20 s by default) it is answered 504
`query-timeout`. Other routes are not held up meanwhile.

Read two contracts at one `height` to have both at the same block. The state at a deploy's height is the state after
the deploy's block: if another transaction of that block touched the contract, it is the state after that one.

## `getStateFields`

Single values of a contract's state, each by its path: a counter or one entry of a map, without the rest of the state.
To build a call, read the whole state with `getState`.

Send the paths as JSON; each is a list of keys from the contract's fields down to one value:

```
POST /contracts/state
Content-Type: application/json

{
  "address": "0x4323…07c7",
  "height": "3900000",
  "paths": [
    ["0x6d69…0401"],
    ["0x6d69…0501", "0x6d69…60014bda…3e332001"],
    ["0x6d69…416301"]
  ]
}
```

- `address`: the contract's address, as in `getState`.
- `height`: the height to read at; the committed height without it.
- `paths`: here, field 4; the entry of field 5, a map, under a key of 32 bytes; and field 99, which does not exist.

```jsonc
{
  "block": { "height": "3900000", "hash": "0x857b…86c3", "protocolVersion": 2001300 },   // the asked block
  "state": { "height": "3348434", "hash": "0x125e…8a93", "protocolVersion": 2001100 },   // where the state was recorded
  "results": [
    { "value": "0x6d69…422b2908" },              // 10,539 in 8 bytes
    { "value": "0x6d69…08080808" },
    { "error": "array index 99 out of bounds" }
  ]
}
```

`results` has one entry for each path, in the same order:

- `value`: the value, or `null` for a map key that is not there, a tree position without a leaf, or an empty value;
- `error`: why this path leads to no value. The other paths are answered all the same.

The paths and the results are those of the node's `midnight_queryContractState`. States of any ledger version are
answered, also those `getState` refuses with `ledger-8-state`.

### A key

A key, like a value, is the ledger's `AlignedValue`: a value with its type. On the wire it is the `0x` hex of its tagged
serialization, `midnight:fab-aligned-value[v1]:`, then the value, then its type. What a key means depends on what it is
applied to:

| Applied to | The key is | Example, after the tag |
|---|---|---|
| an array, such as the contract's fields | the index, from 0 | `0401`: 4, in 1 byte |
| a map | the entry's key, of the map's own key type: a key of another type finds nothing | `6001`, 32 bytes, `2001`: a `Bytes<32>` |
| a Merkle tree | the leaf's position, from 0; the value is the leaf's hash | `422b2908`: 10,539, in 8 bytes |

A path ends at a single value. One that ends at a whole array, map or tree is an error.

This writes a key and reads a value, with the types of `@midnight-ntwrk/compact-runtime`:

```ts
import { type AlignedValue, type CompactType, CompactTypeBytes, CompactTypeUnsignedInteger } from "@midnight-ntwrk/compact-runtime";

const TAG = Buffer.from("midnight:fab-aligned-value[v1]:");

/** An integer with two flags above it. */
const integer = (flags: number, n: number): number[] =>
  n < 32 ? [flags | n] : n < 4096 ? [flags | 32 | (n & 31), n >> 5] : [flags | 32 | (n & 31), 128 | ((n >> 5) & 127), n >> 12];
const list = (flags: number, items: number[][]) => (items.length === 1 ? items[0] : [...integer(flags, items.length), ...items.flat()]);
const part = (bytes: Uint8Array) => (bytes.length === 1 && bytes[0] > 0 && bytes[0] < 32 ? [bytes[0]] : [...integer(64, bytes.length), ...bytes]);
const typeOf = (alignment: AlignedValue["alignment"]): number[] =>
  list(192, alignment.map((segment) => {
    if (segment.tag === "option") return [...integer(128, segment.value.length), ...segment.value.flatMap(typeOf)];
    return segment.value.tag === "bytes" ? integer(0, segment.value.length) : [segment.value.tag === "field" ? 65 : 64];
  }));

/** `value`, of a Compact type, as a path's key. */
export function key<T>(type: CompactType<T>, value: T): string {
  return `0x${Buffer.concat([TAG, Buffer.from(list(128, type.toValue(value).map(part))), Buffer.from(typeOf(type.alignment()))]).toString("hex")}`;
}

/** A result's `value`, as the Compact type the contract gives it. */
export function read<T>(type: CompactType<T>, hex: string): T {
  const bytes = Buffer.from(hex.slice(2), "hex");
  let at = TAG.length;
  const next = () => {
    const first = bytes[at++];
    let n = first & 31;
    if (first & 32) {
      const second = bytes[at++];
      n |= (second & 127) << 5;
      if (second & 128) n |= bytes[at++] << 12;
    }
    return { flags: first & 192, n };
  };
  const partOf = ({ flags, n }: { flags: number; n: number }) => (flags === 0 ? Uint8Array.of(n) : new Uint8Array(bytes.subarray(at, (at += n))));
  const first = next();
  return type.fromValue(first.flags === 128 ? Array.from({ length: first.n }, () => partOf(next())) : [partOf(first)]);
}

const index = (n: number) => key(new CompactTypeUnsignedInteger(255n, 1), BigInt(n));

const answer = await fetch(`${server}/contracts/state`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ address, paths: [[index(4)], [index(5), key(new CompactTypeBytes(32), owner)]] }),
});
const { results } = await answer.json();
const counter = read(new CompactTypeUnsignedInteger(2n ** 64n - 1n, 8), results[0].value); // 10539n
```

### From a field's name to its path

The Compact compiler, from 0.31, lists a contract's fields in `compiler/contract-info.json`, under `ledger`, each with its
`name`, `index`, `storage` and `type`. The path starts with the `index`: one key of 1 byte, or one for each number when
`index` is a list, as in contracts of 16 fields or more. What follows depends on `storage`:

| `storage` | After the field's index |
|---|---|
| `Cell`, `Counter` | nothing: the field is the value. A `Counter` has 8 bytes |
| `Map` | the entry's key |
| `Set` | a set cannot be read by path: a member and any other value both give `null`. Read the whole state |
| `List` | `0` for the first item, `2` for the length |
| `MerkleTree`, `HistoricMerkleTree` | `0` and the leaf's position; `1` for the next free position |

A map in a map takes one key more for each level.

### Limits

- 100 paths a request, 1 to 16 keys a path, 512 bytes a key with its tag. Past any of them, or with a key that is not an
  `AlignedValue`, the whole request is refused `invalid-request`.
- A request body has at most 1 MiB, as on every JSON route.
- The nodes read, or the values given, are at most `maxStateBytes` (16 MiB by default); past it, `state-too-large`.

The server reads only the stored nodes on the paths, not the state, so a value takes about as long to read in the largest
state as in the smallest, the first time too.

## `getDeploy`

Where a contract was deployed, for a page that has only its address.

```
GET /contracts/deploy?address=0x5c1f…e2a0
```

```json
{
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

## `getStates`

The heights above `since` at which a contract's state was recorded, in height order, a page at a time: for a
subscriber of `contracts.states` that reconnects (see [Catching up](#catching-up)).

```
GET /contracts/states?address=0x5c1f…e2a0&since=3705917
GET /contracts/states?address=0x5c1f…e2a0&cursor=<nextCursor>
```

| Parameter | Value |
|---|---|
| `address` | the contract's address; required, on every page |
| `since` | the last height the client holds: the rows above it. Required on a first page, never beside a cursor. Above the committed height, refused `height-ahead`; at it, the page is empty |
| `limit` | rows a page, 1 to 1,000; 10 without it |
| `cursor` | the `nextCursor` of an earlier page of the pass, with the same `address` and without `since`, which travels in it |

```jsonc
{
  "height": "3706041", "hash": "0x5e…d8",
  "states": [
    { "height": "3705990", "blockHash": "0x13…6a", "stateKey": "0x8c…21" },
    { "height": "3706041", "blockHash": "0x5e…d8", "stateKey": "0x02…f9" }
  ],
  "nextCursor": null
}
```

- `states`: one row per block that recorded the contract's state (called it, deployed it, or maintained it), with the
  block's hash and the key of the state after the block. Equal keys are equal states: a call that left the state as it
  was gives the key of the row before. A row's key is the key of the `contracts.states` message of the same block.
  Read the state's bytes with `getState` at the row's `height`.
- `nextCursor`: send it as `cursor` for the next page; `null` on the last page.

**A pass is one height**, as for `getEvents`: a cursor carries the committed height of the pass's first page, and no
later page gives a row above it, while each answer's `height` and `hash` are its own read.

## The topic `contracts.states`

For each block, one message per contract whose state the block recorded, in the byte order of the addresses: the
contract's address and the key of its state after the block. The topic declares a filter on the message's `address`:
a subscription names 1 to 256 contracts and receives only their messages. `address` is required, so the list form of
`subscribe`, which gives no filter, is refused for this topic, as is an address that is not `0x` and 64 lowercase hex
digits.

```jsonc
→ { "type": "subscribe", "topics": { "contracts.states": { "address": ["0x5c1f…e2a0"] } } }
← { "type": "subscribed", "topics": ["contracts.states"], "height": "3705915" }

← { "type": "height", "height": "3705916", "hash": "0x77…0c", "messages": [] }
← { "type": "height", "height": "3705917", "hash": "0x2d…91", "messages": [
     { "topic": "contracts.states", "value": { "address": "0x5c1f…e2a0", "stateKey": "0xe4…07" } } ] }
```

- A message says the contract's state was recorded at the frame's height. Read its bytes with `getState` at that
  height: `GET /contracts/state?address=0x5c1f…e2a0&height=3705917`.
- **One message per contract per block:** several transactions of one block that touch the contract give one
  message, whose key is the key of the state after all of them. A deploy that did not apply gives none.
- `stateKey` tells a changed state from an unchanged one: a call that left the state as it was gives the key of the
  contract's previous message.
- A block that did not touch a subscription's contracts gives it a frame with no message. At the ledger 8 → 9
  conversion block every contract has a state recorded, so the frame carries one message per contract followed.
- Nothing is kept for a subscriber that was not connected, and a restart drops every subscription: catch up as below.

## The topic `contracts.events`

For each block, one message per MIP-0002 event the block's contracts logged, in emission order: the event exactly as
`getEvents` gives it at the same position, with `address`, the contract that logged it. The topic declares a filter on
`address`, required, 1 to 256 contracts, and on `eventType`, optional, 1 to 11 of the event types: a subscription
receives the events of its contracts, of its types when it names some.

```jsonc
→ { "type": "subscribe", "topics": { "contracts.events": {
     "address": ["0x5c1f…e2a0", "0x91d0…4b7e"], "eventType": ["Misc", "UnshieldedReceive"] } } }
← { "type": "subscribed", "topics": ["contracts.events"], "height": "3705915" }

← { "type": "height", "height": "3705918", "hash": "0x0a…5f", "messages": [
     { "topic": "contracts.events", "value": {
         "address": "0x5c1f…e2a0", "height": "3705918", "txIndex": 0, "logIndex": 2, "txHash": "0x41…9e",
         "blockHash": "0x0a…5f", "protocolVersion": 2001100,
         "entryPoint": { "hex": "0x7472616e73666572", "utf8": "transfer" },
         "logicalSegment": 0, "physicalSegment": 1, "version": 1, "eventType": "UnshieldedReceive",
         "fields": { "recipient": { "kind": "user", "value": "0x1f…a2" }, "domainSep": "0x00…00",
                     "tokenType": "0x2b…e4", "amount": "400000" },
         "data": "0x011f…a2…2b…e4801a06" } } ] }
```

- Each field is as in [`getEvents`](#getevents), [Fields](#fields) included: an event whose data does not decode has
  `"fields": null`, `fieldsError` and its `data` as `getEvents` gives it, and its block commits as any other.
- Only events of applied segments: a fallible segment that failed logged nothing. The module runs only where
  `core-ledger-state` does, so the core module `core-contract-logs` gives it the ledger's own logs there, and no log
  site is unresolved.
- An event type that is not one of the 11 names, and an address that is not `0x` and 64 lowercase hex digits, are
  refused, as are the list form of `subscribe` and a filter without `address`.
- A block with many events of a contract gives one message per event, each a few KiB at most. A subscriber that holds
  more than 1 MiB unsent is disconnected, as for every topic.

**Order in a frame:** a block's `contracts.states` messages, in address order, then its `contracts.events`
messages, in emission order.

### Catching up

S is the last height a client applied in full. Subscribe, and let H be the height of the `subscribed` answer:

1. Read `getStates` with `since=S` and `getEvents` with `fromHeight=S+1&toHeight=H`, both with `limit=1000`, following
   their cursors, and keep the state rows at or below H; hold the frames that arrive meanwhile.
2. Apply the frames from H + 1 on.

The routes cover (S, H] and the frames H + 1 onward, so no height comes from both. Each route request reads at its
own committed height, at or above H; the bound H keeps every contract the client follows at one end height. With
H ≤ S, read no route and apply only the frames above S. After any disconnect, catching up included, repeat from S.

## `getEvents`

A contract's MIP-0002 events, optionally of some types and within heights, in `(height, txIndex, logIndex)` order, a
page at a time, each with its fields decoded.

```
GET /contracts/events?address=0x5c1f…e2a0
GET /contracts/events?address=0x5c1f…e2a0&types=Misc,UnshieldedReceive&fromHeight=3650000&limit=2
GET /contracts/events?address=0x5c1f…e2a0&cursor=<nextCursor>&limit=2
```

| Parameter | Value |
|---|---|
| `address` | the contract's address; required, on every page |
| `types` | event types separated by commas, each at most once: `ShieldedSpend`, `ShieldedReceive`, `ShieldedMint`, `ShieldedBurn`, `UnshieldedSpend`, `UnshieldedReceive`, `UnshieldedMint`, `UnshieldedBurn`, `Paused`, `Unpaused`, `Misc`; every type without it |
| `fromHeight` | the lowest height, inclusive; 0 without it. Above the committed height, the page is empty |
| `toHeight` | the highest height, inclusive; the committed height without it, and taken as the committed height when above it |
| `limit` | events a page, 1 to 1,000; 10 without it |
| `cursor` | the `nextCursor` of an earlier page of the pass, with the same `address` and without `types`, `fromHeight` or `toHeight`, which travel in it |

```jsonc
{
  "height": "3705915", "hash": "0x9a…41",
  "events": [
    { "height": "3650140", "txIndex": 0, "logIndex": 0, "txHash": "0x41…9e", "blockHash": "0x0b…d2",
      "protocolVersion": 2001100,
      "entryPoint": { "hex": "0x7075626c6973684d65746164617461", "utf8": "publishMetadata" },
      "logicalSegment": 0, "physicalSegment": 1, "version": 1, "eventType": "Misc",
      "fields": { "name": "0x6d69702d30303138000000…00", "payload": "0x01…00" },
      "data": "0x6d69702d30303138…" },
    { "height": "3650201", "txIndex": 2, "logIndex": 3, "txHash": "0x88…10", "blockHash": "0x6f…3a",
      "protocolVersion": 2001100,
      "entryPoint": { "hex": "0x7472616e73666572", "utf8": "transfer" },
      "logicalSegment": 0, "physicalSegment": 2, "version": 1, "eventType": "UnshieldedReceive",
      "fields": { "recipient": { "kind": "user", "value": "0x1f…a2" }, "domainSep": "0x00…00",
                  "tokenType": "0x2b…e4", "amount": "400000" },
      "data": "0x011f…a2…2b…e4801a06" }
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
  `null`). `version`: the MIP-0002 log version.
- `logicalSegment`: the logical segment, 0 for every contract log. `physicalSegment`: the segment of the intent whose
  call logged it, in its guaranteed or its fallible part alike; `null` for an event stored before `contract_logs.logs`
  had the column, which a new sync fills.
- `fields`: the event's fields by name, as the table below gives them; `null` when the data does not decode, with
  `fieldsError` the reason.
- `data`: the logged value's bytes, the struct as Compact lays it out with its trailing zero bytes dropped (see
  [Fields](#fields)); pad them with zero bytes to the type's size to read them with the type's own reader. Given
  whether or not `fields` decodes; `null` when the logged value is not one cell of one atom. The ledger's
  serialization of the value, which only the ledger's own code reads, is not served.
- `nextCursor`: send it as `cursor` for the next page; `null` on the last page.
- `unresolvedSites`: the number of the contract's log sites that `core-contract-logs` could not read from the
  transcripts, in the positions this page covers (after the previous page's last event, through this page's last
  event, or through the highest height on the last page), whatever `types` holds: a pass counts each site once. Such a
  site is no event. `core-contract-logs` reads the transcripts only at a height where `core-ledger-state` does not
  run; where it runs, the logs are the ledger's and no site is unresolved, so the count is 0 over the heights
  `mod-contracts` runs at.

**A pass is one height.** A cursor carries the committed height of the pass's first page: no later page gives an
event above it, however many blocks commit meanwhile, while each answer's `height` and `hash` are its own read. Start
the next pass with `fromHeight` above that height.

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

`fieldsError` gives why `fields` is `null`; the event keeps its place, and its `data` unless the reason is
`unknown-serialization` or `not-a-cell`, where `data` is `null`:

| `fieldsError` | When |
|---|---|
| `unknown-version` | a log version other than 1, for every type |
| `unknown-serialization` | data that is not the ledger's tagged serialization under a tag this build knows |
| `not-a-cell` | a value that is not a cell of one atom |
| `too-long` | an atom longer than the type's size |
| `too-short` | an `UnshieldedSpend` or `UnshieldedReceive` atom shorter than 129 bytes, or an `UnshieldedBurn` one shorter than 97 (the layouts from before `domainSep`) |

## Errors

| Kind | Code | When |
|---|---|---|
| `invalid-argument` (400) | `invalid-request` | the core's input check: a missing `address`, one that is not 32 bytes of `0x` and lowercase hex, a malformed `height`, `since`, `fromHeight`, `toHeight` or `cursor`, `types` empty, repeated or naming no event type, a `limit` outside 1 to 1,000, a parameter the route does not declare; `getStates` with neither `since` nor `cursor`; `getStateFields` with paths past its [limits](#limits), or with a key that is not an `AlignedValue` |
| `invalid-argument` (400) | `empty-range` | `getEvents` with `fromHeight` above `toHeight` |
| `invalid-argument` (400) | `cursor-mismatch` | `getStates` or `getEvents` with a cursor of another address; `getStates` with `since`, or `getEvents` with `types`, `fromHeight` or `toHeight`, beside a cursor |
| `invalid-argument` (400) | `invalid-cursor` | `getStates` or `getEvents` with text that is not a cursor this route gave |
| `out-of-range` (400) | `height-ahead` | `getState` or `getStateFields` with a `height` above the committed height; `getStates` with a `since` above it; `getStates` or `getEvents` with a cursor whose pass started above this server's committed height (another server's) |
| `not-found` (404) | `contract-not-found` | `getState`, `getStateFields`: no block at or below the height touched the contract. `getDeploy`: no applied deploy at or below the committed height created it |
| `not-found` (404) | `height-not-stored` | `getState` or `getStateFields` at a height whose block, or `getState` with `format=json` whose ledger parameters, this database does not hold |
| `unimplemented` (501) | `ledger-8-state` | `getState` of a state recorded under ledger 8 (below the ledger 9 conversion block, where every contract got a state). `getStateFields` answers those |
| `resource-exhausted` (429) | `state-too-large` | `getState` of a state whose stored nodes pass `maxStateBytes`; `getStateFields` whose paths read, or give, more bytes than that |
