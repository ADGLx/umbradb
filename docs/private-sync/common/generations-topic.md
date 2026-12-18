# The `generations` topic

How a connected wallet hears of each generation a sync module publishes ([generations.md](generations.md)), through
the module API's topics. The server's side is `src/private-sync/tables/module/topic.ts`.

## Subscribing

Each sync module declares one topic, `generations`, served as `shielded.generations` and `dust.generations`.
A wallet opens one WebSocket to the module API, at the server's base URL with `wss://` in place of `https://`
(UmbraDB's listener takes the upgrade at any path), and subscribes to both:

```json
{ "type": "subscribe", "topics": ["shielded.generations", "dust.generations"] }
```

It is answered `{ "type": "subscribed", "topics": [...], "height": "<c>" }`, c the last height the indexer committed
as a decimal string (`"3605000"`; null before its first commit), and then gets one frame per height the indexer
commits after c, empty ones too, in order:

```json
{ "type": "height", "height": "3605001", "hash": "0x…", "messages": [
  { "topic": "shielded.generations", "value": { "height": 3605000, "entries": { "commitments": "…", "nullifiers": "" } } }
] }
```

## The message

One message per generation published: `{ height, entries }`.

| Field | Holds |
|---|---|
| `height` | The height whose generation was published |
| `entries` | Per name of a file a wallet keeps current, the bytes that height added to it, as lower-case hex in the form the file's document gives; empty when the height added none |

- **Which names** `entries` holds is each module's, written in its own documents (`mod-shielded`'s in
  [../shielded/generations-topic.md](../shielded/generations-topic.md)). A name absent from the manifest of that height
  is not in its message.
- **Every height published has its message**, one that added nothing with every name's bytes empty.
- **The frame it arrives in**: a generation is published after its block is stored, and a module emits only while
  the indexer writes a later block, so a generation's message arrives in a later frame than its block's: the next
  one, when the module keeps up, about one block later. Several generations published between two frames arrive
  together, in order. The height a module starts at has no message: a wallet reads its files then.
- **A message is sent once a frame carries it and commits**: when the indexer's write of a block fails and is made
  again, the messages it would have carried come in the frame that commits.
- **Every subscriber gets the same bytes** for the same topics: a message names no wallet, and depends on the chain
  alone.

## What a wallet does

- **Connected**: it appends each message's bytes to the files it holds, and checks them against the next manifest's
  `etag` when it reads one. When it then reads by PIR is the wallet's choice; the server requires no call at any time.
  - **Recommended: a schedule fixed in advance.** The wallet reads by PIR in its syncs, on a schedule that does not
    depend on what the messages brought: every height while connected, or every N heights. A match a message brings
    waits for the next sync of that schedule.
  - **A read when a match arrives.** A wallet may read a match at once, when its message arrives: a call made right
    after the message of a height that added few entries ties the call to those entries, and so shows the server that
    one of them is the wallet's coin.
- **Which messages it applies.** Its files hold the height of the last manifest it read through the routes or of the
  last message it applied, the later of the two. A message at or below that height is dropped: its bytes are in the
  files already (applied again, they would be appended twice, and the next `etag` check would fail). The message of
  the next height is applied. Messages that arrive while the wallet reads through the routes wait for the read's end,
  and are then taken by the same rule.
- **After a gap** (a frame whose `height` is not the one after the last, a message more than one height after the
  height its files hold, or a reconnect): nothing is replayed. It reads the latest manifest and catches up through the
  routes ([generations.md](generations.md), "What a wallet reads").
- A subscriber that falls more than 1 MiB behind is disconnected by the server; it catches up the same way.
