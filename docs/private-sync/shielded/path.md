# A shielded coin's Merkle path: `paths`

To spend a shielded coin, a wallet proves that the coin's commitment is a leaf of the ledger's Zswap commitment tree,
under a root the ledger still accepts. `mod-shielded` serves what that proof needs under the name `paths`, given by its
submodule `mod-shielded-paths`, without learning which coin the wallet spends. This page says what the wallet reads,
when, in which order, and what it checks. How the tree is built, how a group's levels are hashed and how the 32 siblings are
assembled is common to the three ledger trees and is in [../common/merkle-path.md](../common/merkle-path.md); this page
uses its terms (group, closed root, open root, lower and upper siblings).

## What a wallet needs, and where each part comes from

| Part of the spend | From |
|---|---|
| The coin's position in the tree | The wallet: it found the coin in `file/commitments` and read its output ([generations-topic.md](generations-topic.md)) |
| The leaf | The wallet: bytes 0 to 30 of the coin's commitment, which it computes itself |
| The lower 8 siblings | The coin's group of 256 commitments, one record of the `paths` table, read by one PIR request; a group full when read never changes, so the wallet keeps its record |
| The upper 24 siblings | The roots of the full groups (`file/paths`) and the root of the group still filling (the manifest's `paths.openRoot`) |
| The root, and the tree's size | A manifest the wallet holds whose root the ledger still accepts (recommended: its most recent sync's): `paths.root`, and `commitments.entries` |

The tree is cut at 256 positions: group g holds positions 256·g to 256·g + 255, and the coin at position p is in group
⌊p / 256⌋, slot p mod 256.

Only the coin's group is read by PIR. The upper siblings, the root and the size are public, the same for every wallet,
so a path is assembled against a root of any height the wallet holds a manifest of, with no call, once the wallet holds
its coin's group as it was when full ([The root a spend states](#the-root-a-spend-states)).

## The manifest

`paths` is in a `mod-shielded` manifest only while `commitments` is: the tree's size is `commitments.entries`, the
first free position after that height's block, and `paths` has no `entries` of its own. A manifest with `paths` and no
`commitments` is refused by the parser.

```jsonc
"commitments": { "fileBytes": 36, "tableBytes": 98, "entries": 38053, "tables": 1, "rows": 2048, "cols": 2048, "etag": "…" },
"paths":       { "fileBytes": 32, "tableBytes": 8192, "tables": 1, "rows": 2048, "cols": 4096,
                 "root": "…", "openRoot": "…", "etag": "…" }
```

- `root`: the tree's root after the height's block, 64 lower-case hex digits of its 32 little-endian bytes. It is the
  root `core-ledger-state` stored for that height (`core_ledger_state.zswap_tree`, its last row at or below the
  height): the server refuses to publish a `paths` whose tree does not reach it.
- `openRoot`: the root of the group still filling, group ⌊`commitments.entries` / 256⌋; 64 zero digits when the size
  is a multiple of 256.
- `tables`, `rows`, `cols`: the group table's shape at the height ([../common/table-layout.md](../common/table-layout.md)).
  A group record is 8,192 bytes, 4,096 cells: two column blocks of `ipir-sp-1`, stored side by side in one row, slots 0
  to 127 in the record's first block and 128 to 255 in its second. A group table is at most 8 column blocks wide.
- `etag`: the `etag` of `file/paths` at the height ([../common/public-files.md](../common/public-files.md#the-etag)).

## `file/paths`: the closed roots

Entry g of `file/paths` (bytes 32·g to 32·g + 31) is the root of full group g. The file holds ⌊`commitments.entries` /
256⌋ entries at a height, and only grows: a full group's root never changes, so a wallet downloads each entry once.

- **At a first sync**, the whole file: about 1.25 MB at 10 million outputs (148 entries, 4.7 KB, on Mainnet at 38,053).
- **After that**, from the count it holds: `Range: bytes=<32 × held>-<32 × full − 1>`, where `full` comes from the
  newer manifest, as of that manifest's height (`GET /mod-shielded/<height>/file/paths`, that height's size and
  `ETag`); on the latest route a range below a height's size is that height's bytes too.
- The new entries are not in the `generations` topic's message: a wallet reads them by range when it reads a newer
  manifest, as it does every public file (`changesSince` lists them), whether or not it reads the table then.

## When a wallet reads its group

The path is needed only to spend. The server requires no read of `paths`, at a sync or at any other time, and the
ledger requires only that a spend's root is one it still accepts ([below](#the-root-a-spend-states)). A wallet reads
its coins' groups at a time of its own (the library's `readAt` of the name is `spend`, and `syncNames` does not list
it). It keeps the masks of every block of `paths` current at each sync, as for the names it reads then
([../common/masks.md](../common/masks.md)), so a read needs no masks of its own.

The coin's group is the only part of a path read by PIR, and a group that was full when read never changes: **after
one read of a full group, every later spend of that coin needs no call.** The wallet keeps the group's record and, at
each spend, assembles the path from it and public data against a root it holds ([below](#the-root-a-spend-states)).
Only a coin whose group was still filling at its last read needs a newer record of its group.

- **Recommended: each coin's group read once it is full, at a time of the wallet's own choosing; until then, on a
  schedule shorter than the root's lifetime (`shieldedRootTtl`).** A coin whose group is full is read once, at a time
  that does not depend on its spends or on when its group filled. A coin in the group still filling is read on the
  schedule, so the wallet always holds a path that spends, until a read finds its group full; or the wallet waits
  until the group has filled, then reads it once. A spend of a coin read in a full group states the root of the
  wallet's most recent sync, and no read is made for it. **At every scheduled time the wallet sends one full call to
  `paths`**: the requests of the groups that need a read, then dummies, and dummies alone when no coin needs a read
  (as at a sync, [../common/calls.md](../common/calls.md)). So a scheduled call says nothing of the coins the wallet
  holds.
  Sending no call when nothing needs a read is the wallet's option too: the server then sees which scheduled times
  found a coin to read, that is, that the wallet received a coin since its previous read (below).
- **A read for a spend.** A wallet may read the group when it is about to spend: when it holds no record of the coin's
  group, or holds the record of a group still filling, read at a height whose root the ledger no longer accepts. A
  read made right before a spend shows the server a `paths` call at height h from one connection and, a block or two
  later, a shielded transaction, so the server can tie that connection to that transaction.
- **Every coin's group at each scheduled read**, full or not, as a wallet that keeps no record does: the requests are
  the same whatever the groups were, and the server sees one call a scheduled read, made also for groups that need
  none.

## Reading the coin's group

At the height h of a manifest the wallet holds, when it reads (above):

1. **Its place.** `pathOf(manifest, "paths", position)` (`src/private-sync/tables/derive.ts`) gives the group, its table
   k = group mod N, its row, its two column blocks and its first column. On Mainnet's figures, position 30,000 is group
   117, row 117 of table 0, blocks 0 and 1.
2. **The masks.** The masks of every block of `paths` the route serves, blocks 0 to `cols` / `ring` − 1 of every
   table, at height h (`masksToDownload(manifest, ["paths"])`, `GET /mod-shielded/<h>/masks/paths/<k>/<b>`): never
   only the two blocks of its group, which would tell the server where its coin is. A wallet keeps them current at
   each sync, downloading only the blocks that changed and those served since
   ([../common/masks.md](../common/masks.md)), so at a read it holds them already. The client's masks
   file of a table is put together from its blocks' masks as
   [../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md) gives it: the header, every block's first mask
   in block order, then every block's second mask. A group table is two blocks wide at least, so the blocks' masks
   laid one after another do not decode.
3. **The call.** One request for its group's row, in a call to `POST /mod-shielded/<h>/query/paths`
   ([../common/calls.md](../common/calls.md)): a full call of 32 requests (⌈32 / N⌉ to each table), the wallet's
   groups padded with dummies, or a short call of its groups alone. Recommended: a full call when the wallet reads the
   groups of many coins (a scheduled read), a short call when it needs one group (a coin received since). A short
   call shows the server how many groups the wallet reads in each table; a second call to `paths` at one height shows
   that it reads more groups in one table than a call holds, ⌈32 / N⌉
   ([../common/calls.md](../common/calls.md#full-or-short-what-the-server-learns)).
4. **The record.** The decoded row's cells, from the record's first column, 4,096 cells, give its 8,192 bytes
   (`recordOfRow`): slot s is bytes 32·s to 32·s + 31, the commitment stored at position 256·g + s, and zeros past the
   tree's size.
5. **The path.** Check that slot p mod 256 holds the coin's own commitment, all 32 bytes; then assemble the path with
   the closed roots held, the manifest's `openRoot` and the tree's size, requiring it to lead to the manifest's `root`
   (`merklePath(hash, { size, closedRoots, openRoot }, position, record, { expectedRoot: root })`,
   `src/private-sync/merkle/path.ts`, the steps of [../common/merkle-path.md](../common/merkle-path.md)).

A coin received in the last block of h is in the group still filling: its record holds the commitments up to the
tree's size and zeros after them, its group's root is `openRoot`, and its path is accepted by a spend that reaches the
chain after h, from the next block on.

## What authenticates a path

- **The decoded record is not authenticated by its decoding.** A forged or stale answer, or masks of another height,
  decode with no error to other cells. What authenticates it is the path: the slot must hold the wallet's own
  commitment, the record must hash to its group's closed root (or to `openRoot`), and the 32 siblings must lead to the
  manifest's `root`. A wrong record, wrong closed roots, masks of another height or a stale answer fail one of these.
- **The manifest's `root` is the server's word.** The ledger takes a spend only against a root among its own past
  roots, so a wrong root cannot spend anything: it makes the spend fail. A wallet with another view of the chain (a
  node, a second server) can compare the root before it proves.
- **A memo of upper nodes** (`UpperMemo`, made for this tree of this chain) keeps only nodes from a path that led to the
  expected root.
- **A wallet cannot make a server give it a right path.** A server that answers wrong denies the spend: the wallet's
  check fails and it holds no path for the coin. It sends no call because the check failed (a call made after a
  failure would show the server that it failed): its next read of `paths`, made when it reads anyway, reads the
  coin's group again.

## The root a spend states

A shielded input states the root its path leads to (the ledger's `merkle_tree_root`), and the ledger accepts it while
that root is among the roots of the last `shieldedRootTtl` seconds: 3,600 under ledger 8, `global_ttl` from ledger 9
on (1,209,600 s, 14 days, on Mainnet, Preprod and Preview). The manifest gives `globalTtl` at its height; the core's
parameters route gives `shieldedRootTtl` ([../common/parameters.md](../common/parameters.md)). That is what the ledger
requires: a root still in that window, which need not be the newest, nor the root of the height at which the wallet
read its coin's group.

A path is assembled against such a root, of a height h whose manifest the wallet holds from one of its syncs, from:

1. That manifest: `paths.root`, `paths.openRoot`, and the tree's size, `commitments.entries`.
2. The closed roots up to h's full groups: the entries of `file/paths` the wallet downloads from the count held each
   time it reads a newer manifest, so it holds them already.
3. The coin's group record. When the group was full at the wallet's read, the record held: a full group's record never
   changes, so no call is made. When the group was still filling at its last read and has taken positions since, the
   record held no longer hashes to its group's root at h, and the wallet needs a newer record of the group, read at a
   time of its own ([above](#when-a-wallet-reads-its-group)); until then it spends with the path of its last read,
   while that read's root is accepted.
4. The path, assembled against h's `root` as step 5 of [Reading the coin's group](#reading-the-coins-group) does. The
   siblings to the left of the path are full groups' roots and never change (a memo keeps them); those to the right
   change only in the subtree holding the open group, whose root is h's `openRoot`.

**Recommended: the root of the wallet's most recent sync.** Every wallet that synced at that height holds it too, and
it stays accepted longest. A wallet whose last sync is older than `shieldedRootTtl` holds no root that spends: it syncs
first, as it does when it opens, and its sync reads the public files and makes the calls of every sync.

## What a read shows the server

A group read shows its height and that a wallet read `paths` then; never which group: the call's size is the same for
any group, and the masks are every block's, kept current at each sync. A read sends the same requests whatever group it
is for: the manifest, the file's new entries, and one padded call. What a read's time shows is in
[When a wallet reads its group](#when-a-wallet-reads-its-group).

- **A call sent only when a coin needs a read shows the server that the wallet holds a coin it has not read in a full
  group**, since a coin read in a full group needs no call again: one received since its previous read of `paths`, or
  one in the group still filling at that read (about the last 256 outputs before it). At a time of the wallet's own it
  shows no more than that; made when a group has just filled, it points the server at that group's 256 positions;
  right before a spend, it shows the spend that follows. A wallet that sends one full call at every scheduled time,
  dummies when nothing needs a read (the recommended way), shows none of it by its scheduled calls: at each scheduled
  time every such wallet sends one full call of one size.
- **A spend shows a height**: the root it states. Stated against the root of the wallet's most recent sync, it names
  a height at which every wallet that synced then holds that root, not the height of a `paths` read. A path from a read
  of a group still filling leads to that read's root until the group is read full: a spend with it names the height of
  the read, and a server that kept which connections read `paths` at that height can tie the spend to them.

## On the server

`mod-shielded-paths` (`src/features/mod-shielded-paths/`) holds the tree in memory with the ledger's own hash (the
vendored `v9` package, loaded once on the main thread) and reads the shielded outputs `core-ledger-state` stored. It
keeps no table in the database. What follows is the module library's path builder
(`src/private-sync/tables/module/paths/`), given the Zswap tree's rows.

- **A block**: its outputs are appended at the tree's next positions, the tree's size and root must equal those stored
  for the height, the roots of the groups it closed are appended to `file/paths`, and its commitments go to the group
  table. A root that differs drops the submodule: `paths` leaves the manifest and its routes answer 404, and a wrong
  path is never published. A block of 3 outputs costs about 33 node hashes, one of 1,200 about 1,230 (some 46 µs a
  hash on an Apple M4 Max).
- **A start** opens `file/paths` and checks it against the chain. A restart restores the tree from the file's roots and
  the open group's commitments (one hash a full group, under 2 s at 10 million outputs). A first start, or a file
  behind, hashes each missing full group once from the stored commitments, about 12 ms a group, and writes their roots
  in pieces that end at a block's end, so a stop continues from the file: about 2 s on Mainnet today, about 8 minutes
  at 10 million outputs, during which the module answers `503 not-ready`. The tree's root must then be the stored
  root, or the start fails and `paths` is absent.

## Vectors

[`test/private-sync/vectors/shielded-path/groups.json`](../../../test/private-sync/vectors/shielded-path/groups.json):
from a ledger chain with two full groups and an open one, at two heights, the manifest, `file/paths`, and for a
position in a full group and one in the open group its place, the record cut from the decoded row, the 32 siblings
with their directions and the root; both positions again at the later height: the full group's record unchanged, so a
wallet that holds it assembles the later path with no call, and the open one's group closed since. Read by
[`vectors.test.ts`](../../../test/features/mod-shielded-paths/vectors.test.ts). The Mainnet cases of the tree itself
are [`test/private-sync/vectors/merkle-path/`](../../../test/private-sync/vectors/merkle-path/).
