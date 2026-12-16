# A Night's generation path: `generation-paths`

A Dust spend proves two things about the coin it spends: that the coin's commitment is a leaf of the Dust commitment
tree (`paths`, [commitment-path.md](commitment-path.md)), and that the generation record of the Night output backing
it is a leaf of the Dust generation tree. `mod-dust` serves the second under the name `generation-paths`, given by its
submodule `mod-dust-generation-paths`, without learning which Night the wallet's coin is backed by: the group of 256
leaves that holds it, read by PIR, gives the lower siblings, and the group roots in `file/generation-paths` with the
manifest's `openRoot` give the upper ones. How a tree is cut into groups and how a path is assembled is common to the
three ledger trees and is in [../common/merkle-path.md](../common/merkle-path.md); this page uses its terms. The
generation tree differs from the two commitment trees in one way: **its leaves are rewritten in place**. A Night's
leaf changes when the Night is spent, so any full group's root, and any upper sibling, can change.

## The Night record and its leaf

Leaf i of the generation tree is the hash of generation record i, the record of first coin i (its generation index):
`transient_hash` over five field elements, its byte 31 set to 0 ([events.md](events.md), "The generation leaf"):

1. the Night's value in stars: bytes 52 to 59 of the first-coin record ([first-coins.md](first-coins.md));
2. the owner's Dust public key: the wallet's own key;
3. byte 31 of the Night output's initial nonce (byte 31 of the first-coin record);
4. its bytes 0 to 30 (bytes 0 to 30 of the first-coin record);
5. the time the Night was spent, in seconds since 1970: bytes 60 to 63 of the first-coin record, a time since
   2000-01-01, converted; 2^64 − 1 while the Night is unspent (all ones in the record).

A wallet computes it from its own first-coin record and key (the ledger package's `transientHash`, as
`generationValue` of `src/ledger/merkle-hash.ts` does). The leaf is the stored value: the tree hashes it as it is
(its byte 31 is already 0). When the Night is spent, the record's spent time is set (a `first-coins-changes` entry)
and its leaf is rewritten at the same index, in the same block.

The tree starts empty at the ledger era's first block (`eraFirstHeight`, [era.md](era.md)). Its size at a height is
`first-coins.entries`: one leaf a first coin.

## The manifest

```jsonc
"generation-paths": { "fileBytes": 32, "tableBytes": 8192, "tables": 1, "rows": 2048, "cols": 4096,
                      "changed": [[812345, 812001]], "root": "…", "openRoot": "…", "etag": "…" }
```

- **No size of its own**: the tree's size is `first-coins.entries`. `generation-paths` is published only with
  `first-coins` (and so with `first-coins-changes`); a manifest that has it without `first-coins` is refused by a
  wallet's parser, and a server leaves it out.
- `root`: the tree's root after the height's block, 64 lower-case hex digits of its 32 little-endian bytes: the root
  `core-ledger-state` stored for that height (`core_ledger_state.dust_generation_tree`, its last row at or below the
  height). The server refuses to publish a tree that does not reach it.
- `openRoot`: the root of group ⌊`first-coins.entries` / 256⌋, the one still filling; 64 zero digits when the size is a
  multiple of 256.
- `changed`: per table and column block, the last height any cell of the block changed (a leaf appended or rewritten).
  A group's slots 0 to 127 are in its record's first block, 128 to 255 in its second, so a Night spent changes one
  block.
- `tables`, `rows`, `cols`: the group table's shape ([../common/table-layout.md](../common/table-layout.md)); a group
  table is two column blocks wide or more, at most 8. On Mainnet today (10,410 records, 41 groups) it is
  2,048 × 4,096: one unit of two column blocks.
- `etag`: the `etag` of `file/generation-paths` at the height ([../common/public-files.md](../common/public-files.md#the-etag)).

## `file/generation-paths`: the full groups' roots, changed in place

Entry g (bytes 32·g to 32·g + 31) is the root of full group g. The file holds ⌊`first-coins.entries` / 256⌋ entries.
It grows by an entry when a group fills, and **any entry may change** at a block that spends a Night of that group. Its
`etag` hashes the whole file at the height with the chain's genesis, the era, the module and the name.

- **At a first sync** in an era, the whole file as of the wallet's height T, `GET /mod-dust/<T>/file/generation-paths`,
  or the latest with `If-Match` the manifest's `etag`: about 1.3 KB on Mainnet today.
- **As of a height**, the file is served while its bytes are still that height's: once a block changed a root since,
  `410 file-changed`, whose body names the latest height, and the wallet reads every file as of a newer height
  ([../common/public-files.md](../common/public-files.md#every-file-at-one-height)). On the latest route **a `412`**
  means the file changed since the manifest the wallet read: read the newest manifest and ask again.
- The roots are not in the `generations` topic's message ([generations-topic.md](generations-topic.md)).

## What a returning wallet downloads again

A wallet that holds the file and masks of height h1 and reads the manifest of h2 downloads (`changesSince` of
`src/private-sync/tables/changes.ts`, [../common/manifest.md](../common/manifest.md)):

- **the new entries** of `file/generation-paths`, from the full groups it holds to the new count;
- **the roots of every changed unit**: for each column block whose `changed` is above h1, the entries of its unit
  across all tables (entries u × P × N to (u + 1) × P × N − 1, cut at the full groups), since a rewrite in any group of
  the unit may have changed its root;
- **the masks** of every block whose `changed` is above h1, and every block of a unit new to it.

It never keeps an upper node between reads: with exactly these, every index's path leads to the root of h2.

## Reading a group and checking the wallet's slot

Recommended: a wallet reads `generation-paths` at every sync, in the same step as the check of its chains in `paths`
([commitment-path.md](commitment-path.md), "The check of a chain's last coin") and at the same height: the groups of
the generation leaves of the Dust it may spend (the first coins backing its chains), in one padded call, whether or not
it will pay a fee. The server requires no read at any time; what a read made only to pay a fee shows is in "What a
read shows the server", below.

1. **Where the group lies**: `pathOf(manifest, "generation-paths", i)` gives group ⌊i / 256⌋, its table, row and two
   column blocks, and the slot i mod 256 ([../common/table-layout.md](../common/table-layout.md)).
2. **The masks**: those of every block of `generation-paths` the route serves, blocks 0 to `cols` / `ring` − 1 of
   every table. A client's masks file for a table two blocks wide or more is the header, then every block's first
   mask, then every block's second mask ([../common/masks.md](../common/masks.md)).
3. **The call**: the groups' rows in the sync's one padded call to `POST /mod-dust/<height>/query/generation-paths`
   ([../common/calls.md](../common/calls.md)), a full call; a wallet with no group to read sends a call of the same
   size. A short call shows how many groups the wallet reads, and a second call that it reads more groups in one table
   than a call holds ([../common/calls.md](../common/calls.md#full-or-short-what-the-server-learns)).
4. **The record**: cut from the decoded row (`recordOfRow`): slot s is the leaf at index 256·g + s, zeros past the
   size.
5. **The check**: slot i mod 256 must hold the leaf the wallet hashes from its own first-coin record of that height and
   its own key.

## Assembling the path

With the record, the file's roots held, `openRoot` and `first-coins.entries`:
`merklePath(hash, { size, closedRoots, openRoot }, i, record, { expectedRoot: root, tree: { name, inPlace: true } })`
(`src/private-sync/merkle/path.ts`, the steps of [../common/merkle-path.md](../common/merkle-path.md)). The record must
hash to its group's entry (or to `openRoot`), and the 32 siblings must lead to the manifest's `root`.

**No memo of upper nodes.** Every upper sibling, left or right, can change, so the tree is named `inPlace`: the
library cannot make a memo for it and refuses a call given one. A wallet assembles every path from the roots of that
height ([../common/merkle-path.md](../common/merkle-path.md), "Refreshing a path").

**One height for both Dust paths.** A spend takes its commitment path and its generation path from one height of
`mod-dust`, the two groups read by one sync, and declares a time at which that height's roots are in force; the ledger checks each tree's root at the
declared time, which may be up to `dustGracePeriodSeconds` old ([commitment-path.md](commitment-path.md), "Paying a fee
with the path"). A wallet whose Night was spent after that height uses that height's record (its leaf then).

## What authenticates a generation path

- **The decoded group is not authenticated by its decoding.** The wallet hashes its own Night record (the Night value
  and spent time of its first-coin record, its own key, the initial nonce) and requires slot i mod 256 to be that leaf;
  it then hashes the lower 8 siblings from the record and the upper 24 from the group roots and `openRoot`, and requires
  the result to be the manifest's `root`.
- **That one check also authenticates bytes 52 to 63 of its first-coin record** and its change-log entries: a wrong or
  stale spent time, or a wrong Night value, gives another leaf.
- **A failed check** means a stale record of the wallet's, group roots from before a change, or wrong cells. At its
  next sync the wallet reads the change log and the changed roots, as every sync does, and checks its group again in
  that sync's call; it sends no request of its own for the failure.
- **The manifest's `root` is the server's word.** The ledger accepts a Dust spend only against its own generation root
  at the declared time, so a wrong root makes the spend fail and spends nothing.

## What a read shows the server

A read shows its height and that a wallet read `generation-paths` then, never which group: the call's size is the same
for any groups and for none, and the masks downloaded are every block's (or every changed block's), never only its own.

**When a wallet reads it: recommended, at every sync.** Every Dust spend needs a generation path; when to read it is
the wallet's choice. A `generation-paths` call made only to pay a fee shows the server, by its time, that a Dust spend
follows: a call from one connection at height h, then a transaction whose Dust spend declares a time matching h, links
the two, and the `paths` read at every sync does not hide it. A wallet that reads `generation-paths` at every sync, in
the same step as `paths`, in a padded call, whether it then pays a fee or not, takes the fee's generation path from
the last sync's read: its read then says nothing of a fee, at the cost of one more padded call per sync for every Dust
wallet.

## On the server

`mod-dust-generation-paths` (`src/features/mod-dust-generation-paths/`) reads the generation leaves the core stored:
each first coin's `generation_leaf` (`core_dust_generations.first_coins`, appended at its `generation_index`) and each
update's (`core_dust_generations.updates`, rewritten there), and the tree's size and root after each block
(`core_ledger_state.dust_generation_tree`, a row where they change). It keeps no table in the database. The rest is the module library's in-place path builder
(`InPlacePathsBuilder`, `src/private-sync/tables/module/paths/in-place.ts`), with the ledger's hash.

- **A block**: its first coins' leaves are appended (each at its generation index), then its updates' leaves are set in
  chain order; the tree's size and root must equal those stored; `file/generation-paths` is edited for each group the
  block closed and each full group whose root changed, and written whole (a block that changes no entry writes
  nothing); the table gets the appended leaves and the rewrites. A full group's leaves are read from the stored rows the
  first time one of them is rewritten, and must hash to its root. A difference drops the submodule: `generation-paths`
  leaves the manifest and its routes answer 404; `first-coins` stays.
- **A start** restores the tree from the file's roots and the open group's leaves at the file's height (the last block
  that changed it), checks the root there, and gives it every block after it from the stored rows in ranges of 10,000
  heights, one write of the file a range. A first start in an era gives every block of the era.
- **Memory**: the full groups' roots, the open group, and each group a Night of which was spent since the start, or
  that filled since it (its leaves and inner nodes, 24 KB): under 1 MB on Mainnet today.
- **Its share of a block's budget** (measured by the Merkle library and the table layer, not by this submodule yet): a
  rewritten leaf costs 32 node hashes (about 1.4 ms), and 255 more (about 11 ms) the first time its group's leaves are
  loaded; Nights spent in 100 different groups in one block, about 1.2 s of hashing. Each half holding a rewritten leaf
  is one column block compiled: Mainnet today serves 2, so at most 2 compiles a block; at the 10-million shape, Nights
  spent in all 8 halves of a block cost 8 compiles, part of the 1.7 s the table layer measured with the first coins'.
  The height is published when its work ends, and nothing is skipped.

## Vectors

[`test/private-sync/vectors/dust-generation-path/`](../../../test/private-sync/vectors/dust-generation-path/), from a
chain of 600 first coins whose leaves and roots are the ledger's, read by
[`vectors.test.ts`](../../../test/features/mod-dust-generation-paths/vectors.test.ts):

- `groups.json`: at height 4 (two full groups and an open one), 5 (the Night of first coin 10, in full group 0, spent)
  and 6 (that of 550, in the open group): the manifest, `file/generation-paths` and its `etag`, `changed`, and for first
  coins 10, 300 and 550 their place, the first-coin record and owner key the leaf is hashed from, the group's record,
  the 32 siblings with their directions and the root.
- `refresh.json`: what a wallet holding height 4 reads at height 6: the file's byte ranges with `If-Match`, and the
  masks of the changed blocks.
