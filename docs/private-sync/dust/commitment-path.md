# A Dust coin's check and its commitment path: `paths`

A wallet follows each of its Dust chains from the chain's first coin through the public spend file. The coin a chain
ends at must be confirmed: the spend file holds 4 bytes of each spent coin's nullifier, so an entry can be another
owner's that shares them. And to pay a fee, the wallet proves that its coin's commitment is a leaf of the ledger's Dust
commitment tree. `mod-dust` serves both under one name, `paths`, given by its submodule `mod-dust-paths`, without
learning which coin the wallet checks or spends: the group of 256 commitments that holds the coin, read by PIR, is the
check, and the same record gives the coin's lower siblings. How a tree is cut into groups, how a group's levels are
hashed and how the 32 siblings are assembled is common to the three ledger trees and is in
[../common/merkle-path.md](../common/merkle-path.md); this page uses its terms (group, closed root, open root, lower
and upper siblings).

## The Dust commitment and its leaf

A Dust coin's commitment is one field element, 32 bytes little-endian: the ledger's `dustCommitment` of the coin (its
initial value, owner, nonce and creation time). The wallet computes it from its coin and its own key.

- **The record keeps all 32 bytes.** Slot s of a group's record is the commitment stored at position 256·g + s, whole,
  so a check compares all 32 bytes.
- **The tree's leaf drops byte 31.** The ledger stores `upgrade_from_transient` of the commitment, its bytes 0 to 30, so
  the leaf a wallet hashes is the commitment with byte 31 set to 0. Byte 31 is usually not 0; the stored roots of
  Mainnet and Preprod match only that way.
- **The tree starts empty at the ledger era's first block** (`eraFirstHeight`, [era.md](era.md)): position 0 is the
  era's first commitment. Positions are filled in chain order by first coins and by spends' new coins.

## The manifest

`paths` stands alone in a `mod-dust` manifest: it carries the tree's size itself, `leaves`, since no Dust name has a
file or table of single commitments.

```jsonc
"paths": { "fileBytes": 32, "tableBytes": 8192, "leaves": 933567, "tables": 1, "rows": 12288, "cols": 4096,
           "root": "…", "openRoot": "…", "etag": "…" }
```

- `leaves`: the tree's size after the height's block, its first free position. A position at or past it is not in the
  tree at that height.
- `root`: the tree's root after the height's block, 64 lower-case hex digits of its 32 little-endian bytes. It is the
  root `core-ledger-state` stored for that height (`core_ledger_state.dust_commitment_tree`, its last row at or below
  the height): the server refuses to publish a `paths` whose tree does not reach it.
- `openRoot`: the root of the group still filling, group ⌊`leaves` / 256⌋; 64 zero digits when `leaves` is a multiple
  of 256.
- `tables`, `rows`, `cols`: the group table's shape at the height ([../common/table-layout.md](../common/table-layout.md)).
  A group record is 8,192 bytes, 4,096 cells: two column blocks of `ipir-sp-1`, stored side by side in one row, slots 0
  to 127 in the record's first block and 128 to 255 in its second. A group table is at most 8 column blocks wide. On
  Mainnet today it is 12,288 × 16,384 and serves 4,096 columns.
- `etag`: the `etag` of `file/paths` at the height ([../common/public-files.md](../common/public-files.md#the-etag)).

## `file/paths`: the closed roots

Entry g of `file/paths` (bytes 32·g to 32·g + 31) is the root of full group g. The file holds ⌊`leaves` / 256⌋ entries
at a height and only grows: a full group's root never changes in an era, so a wallet downloads each entry once.

- **At a first sync** in an era, the whole file: about 114 KB on Mainnet at 933,567 leaves (3,646 entries).
- **After that**, from the count it holds: `Range: bytes=<32 × held>-<32 × full − 1>`, where `full` comes from the
  newer manifest.
- **At a new era** the wallet drops the file with the rest of its Dust files ([era.md](era.md)).
- The new entries are not in the `generations` topic's message ([generations-topic.md](generations-topic.md)).

## Reading groups

At the height h of a manifest the wallet holds:

1. **Each place.** `pathOf(manifest, "paths", position)` (`src/private-sync/tables/derive.ts`) gives the group
   ⌊position / 256⌋, its table k = group mod N, its row, its two column blocks and its first column. On Mainnet's
   figures, position 700,123 is group 2,734, slot 219: row 2,734 of table 0, blocks 0 and 1, its commitment bytes 7,008
   to 7,039 of the record.
2. **The masks.** The masks of every block of `paths` the route serves, blocks 0 to `cols` / `ring` − 1 of every
   table, at height h (`masksToDownload(manifest, ["paths"])`, `GET /mod-dust/<h>/masks/paths/<k>/<b>`): never only the
   blocks of the groups it reads, which would tell the server where its coins are. A returning wallet downloads again
   only the blocks that changed and those served since ([../common/masks.md](../common/masks.md)). The client's masks
   file of a table is put together from its blocks' masks as
   [../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md) gives it: the header, every block's first mask
   in block order, then every block's second mask. A group table is two blocks wide at least, so the blocks' masks
   laid one after another do not decode.
3. **The call.** One request for each group's row, all the wallet's groups in one padded call to
   `POST /mod-dust/<h>/query/paths` ([../common/calls.md](../common/calls.md)): recommended, a full call of 32 requests
   (⌈32 / N⌉ to each table), sent at every sync whatever the wallet has to read, and with nothing to read a call of the
   same size. A short call, or a second call at the same sync, is the wallet's choice; what each shows is in "What a
   read shows the server", below.
4. **The records.** Each decoded row's cells, from the record's first column, 4,096 cells, give its 8,192 bytes
   (`recordOfRow`): slot s is bytes 32·s to 32·s + 31, the commitment stored at position 256·g + s, and zeros past
   `leaves`.

## The check of a chain's last coin

A wallet follows each of its chains from a coin it holds (the chain's first coin, or the coin its last sync ended the
chain at) through the spend file, and settles where every chain ends with the sync's one call. At every sync, whatever
its chains did:

1. **The walk needs no call.** In the spend file, every entry after a coin's position whose 4 bytes are the coin's
   nullifier's is a match, never only the first ([../common/manifest.md](../common/manifest.md)). Each match opens a
   branch: the wallet derives the coin that spend would have made (the ledger's `successorDustUtxo` with the entry's
   declared time, fee and position), computes its commitment and nullifier, and walks on from it the same way, to the
   end of the file it read. Every coin the walk reaches is kept, the coin it started from with them: each is the last
   coin of one branch, the one in which every match after it is another owner's.
2. **One call settles them.** The groups of every coin kept, of every chain, go in the sync's one padded call at the
   height h of the manifest whose spend file it walked (above). A coin passes when its slot, p mod 256, holds the
   commitment the wallet computed for it, all 32 bytes.
3. **Where each chain ends.** From the coin it started from, the chain goes on to the coin derived from it that passed,
   and from that one the same way; it ends at a coin from which no coin passed. That is the chain's last coin, and its
   group's record, read in the same call, gives its lower siblings to pay a fee.
4. **What does not fit waits for the next sync** (recommended). A coin at or past `leaves` is not in the tree at h,
   and is not read. The groups beyond the call's requests (⌈32 / N⌉ to each table) are left out, the chains that
   waited taken first at the next sync. A chain whose next coins were not read ends, for this sync, at the last coin
   that passed; the next sync walks on from there. A wallet may read them in a second call at the same sync instead;
   what that shows is below.
5. **A coin that fails is dropped.** It is another owner's coin, or the cells are wrong (a forged or stale answer,
   masks of another height). It is not read again at this sync: the next sync's walk, starting where its chain ended,
   derives it again and checks it in that sync's own call.

**How a false branch is told from the true one.** A coin derived from another owner's entry fails: the slot at that
entry's position holds the coin that owner's spend made, with another key, and its commitment is not the one the
wallet computed. Nothing derived from a failed coin is followed. A false coin is told at its own position, and every
coin the walk reached is read, so the false coin is read in the same call whether it ends its branch or not. It ends
its branch but for two cases, neither of which needs another call or changes where the chain ends:

- its own nullifier shares 4 bytes with a later entry (about once in 2^32 entries): the coins derived from it are
  false too, and fail;
- it was derived from another owner's spend with the same declared time and fee as the chain's own spend of that coin:
  it is then the chain's own next coin in every field but its position, its nullifier is the same, and the coins
  derived from it are the chain's own coins at their own positions, which pass. They are reached from the true coin
  too, so the chain ends at its true last coin.

A chain's true last coin can itself be matched by another owner's later entry, as A2 is in the vectors below: the coin
derived from that entry fails, and A2, read in the same call, passes. Each coin's commitment and position come from the
spend file and the wallet's key alone, so no check waits for another's outcome, and the call that checks the branches'
first coins checks their last ones too.

Two coins derived from one coin, at different positions, both passing would mean two spends of one coin, which the
ledger refuses: it does not happen on a served chain, and a wallet that sees it keeps the chain where it was and walks
it again at the next sync.

**What a sync costs.** One group a coin reached, shared by coins of one group: a chain that did not move since the
last sync reads one group, its last coin's; one that paid k fees since reads up to k + 1, and one more for each false
match. A call of 32 holds the chains of most wallets at once.

## Paying a fee with the path

A Dust spend needs the coin's path in the commitment tree and its Night's generation record's path in the generation
tree (`generation-paths`, [generation-path.md](generation-path.md)). Both come from one height of `mod-dust`, and the
spend declares a time at which that height's roots are in force:

1. **The lower siblings** are hashed from the coin's group, read as above: the sync's call read it, as it reads every
   chain's last coin, so no read is made for the fee.
2. **The path**: check that slot p mod 256 holds the coin's commitment, then assemble the path with the closed roots
   held, the manifest's `openRoot` and `leaves`, requiring it to lead to the manifest's `root`
   (`merklePath(hash, { size: leaves, closedRoots, openRoot }, position, record, { expectedRoot: root })`,
   `src/private-sync/merkle/path.ts`, the steps of [../common/merkle-path.md](../common/merkle-path.md)).
3. **The wallet's local state.** A one-use `DustLocalState` holding the coin is built from the path alone: one collapsed
   update over the positions left of the coin whose hashes are the path's left siblings, the coin inserted at its
   position, one single-hash update per non-empty right sibling. A wallet holds only its own Night's generation record,
   so the generation tree is built the same way from that record's path (`generation-paths`): one collapsed update over
   the indexes left of the record (`applyGenerationCollapsedUpdate`), the record inserted at its index with the Night's
   initial nonce (`insertGenerationInfo`), which lets the ledger find the coin's record, one single-hash update per
   non-empty right sibling. Its commitment root must then be the manifest's `root`, and its generation root the
   manifest's `generation-paths.root`.
4. **The declared time.** The ledger checks a Dust spend against each tree's root in force at the time the spend
   declares, which may be up to `dustGracePeriodSeconds` (the manifest's `parameters`) before the block that holds it.
   A spend built from height h declares a time at or after h's `blockTime` and before the next height that changed a
   root. Past the grace period the wallet needs the paths of a newer height: recommended, those its next sync reads,
   as every sync does; a sync made for the spend is allowed, and shows the server, by its time, that a Dust spend
   follows.

A coin made in the last block of h is in the group still filling: its record holds the commitments up to `leaves` and
zeros after them, its group's root is `openRoot`. A coin made in h's own block is worth nothing at h's block time: it
gains value as time passes.

## A memo of upper nodes

A wallet that reads paths often may keep the roots of subtrees of full groups between reads (`UpperMemo`): they never
change in an era. A memo is made for this tree of this chain and era (named, for example,
`mainnet/era-3346139/dust-commitments`), is refused by a call for any other tree, and keeps only nodes of a path that
led to the expected root. At a new era it is dropped with the Dust files: the tree starts again from empty.

## Refreshing

A path read at h1 no longer leads to the root of a later height h2 once leaves were added. The wallet reads the newest
manifest, the new entries of `file/paths` from the count held, and its coin's group again in the sync's call at h2,
whether the group was full or still filling at h1: every sync's call reads each chain's last coin's group, so no read is
made for a refresh alone, and none tells the server which group was open at h1. It assembles the path again against
the newer `root`. The siblings left of the path are full groups' roots and never change (a memo keeps them).

## What authenticates the check and the path

- **The decoded record is not authenticated by its decoding.** A forged or stale answer, or masks of another height,
  decode with no error to other cells. What authenticates a record is the wallet's own data: the slot must hold the
  commitment the wallet computed with its own key; and for a path, the record must hash to its group's closed root (or
  to `openRoot`) and the 32 siblings must lead to the manifest's `root`. A wrong record, wrong closed roots, masks of
  another height or a stale answer fail one of these.
- **A failed check** means a false match in the spend file or the first-coins map, or wrong cells. The wallet drops the
  coin at this sync; the next sync's walk derives it again and checks it in that sync's call.
- **A check that passes shows the coin is in the tree** of that height. It does not show the coin is unspent: a server
  that leaves a spend out of the spend file leaves the wallet at a spent coin, and the ledger refuses a spend of it.
- **The manifest's `root` is the server's word.** The ledger checks a Dust spend's roots while it verifies the spend's
  proof, against its own root history at the declared time; a wrong root makes the spend fail and spends nothing. A
  wallet with another view of the chain can compare the root before it proves. A wallet cannot make a server give it a
  right path: a server that answers wrong denies the spend, and the wallet sees its check fail.

## What a read shows the server

A group read shows its height and that a wallet read `paths` then; never which group: the call's size is the same for
any groups and for none, and the masks downloaded are every block's, never only its own groups'. The server requires
no call at any time; how a wallet reads is its choice.

- **Recommended: full calls, one a sync**, padded as [../common/calls.md](../common/calls.md) says, whatever the
  chains did: whether they moved, by one spend or by several, and whether a match was another owner's; what does not
  fit waits for the next sync. With full calls, one a sync, neither the number of calls nor their timing tells the
  server how many Dust spends a wallet made, or which entries of the spend file were false matches; and since every
  sync reads each chain's last coin, a read does not announce a fee.
- **A short call** shows the server how many groups the wallet reads in each table: about one for each chain that did
  not move, and one more for each fee paid since its last sync and for each false match.
- **A second call at the same sync** shows that the wallet reads more groups in one table than a call holds, so that
  its chains moved more since its last sync than one call carries.
- **A call made only to pay a fee**, outside the wallet's syncs, shows the server, by its time, that a Dust spend
  follows.

## On the server

`mod-dust-paths` (`src/features/mod-dust-paths/`) holds the tree in memory with the ledger's own hash (the vendored
`v9` package, loaded once on the main thread and shared with `mod-shielded-paths`) and reads the Dust commitments the
core stored: each first coin's (`core_dust_generations.first_coins`) and each spend's new coin's
(`core_dust_spends.spends`), merged in position order, and the tree's size and root after each block
(`core_ledger_state.dust_commitment_tree`, a row where they change). It keeps no table in the database. The rest is the module library's path builder
(`src/private-sync/tables/module/paths/`), started at the era's first block, which reads no row below it.

- **A block**: its commitments are appended at the tree's next positions, the tree's size and root must equal those
  stored for the height, the roots of the groups it closed are appended to `file/paths`, and its commitments go to the
  group table. A root that differs, or a position missing or held twice, drops the submodule: `paths` leaves the
  manifest and its routes answer 404; a wrong path is never published. At Mainnet's rate (about 4 commitments a block)
  a block costs some 40 node hashes, about 2 ms at 46 µs a hash on an Apple M4 Max; a block of 1,200 commitments about
  1,230 hashes, under 60 ms.
- **A start** opens `file/paths` in the era's folder and checks it against the chain. A restart restores the tree from
  the file's roots and the open group's commitments. A first start in an era, or a file behind, hashes each missing full
  group once from the stored commitments, about 12 ms a group, and writes their roots in pieces that end at a block's
  end, so a stop continues from the file: about 44 s on Mainnet's era today (3,646 groups), during which the module
  answers `503 not-ready`. The tree's root must then be the stored root, or the start fails and `paths` is absent.
- **Memory**: the full groups' roots (32 bytes a group) and the open group's 8 KB record; a group's record is dropped
  when the group fills, so the tree does not grow with the time the process runs.

## Vectors

[`test/private-sync/vectors/dust-commitment-path/`](../../../test/private-sync/vectors/dust-commitment-path/), from the
tests' Dust chain (first coins and spends made with the vendored ledger package, its roots the ledger's), read by
[`vectors.test.ts`](../../../test/features/mod-dust-paths/vectors.test.ts):

- `groups.json`: at two heights, the manifest's `paths` entry and `file/paths`; for a position in a full group and one
  in the open group, its place, the record cut from the row, the 32 siblings with their directions and the root; a
  commitment whose byte 31 is not 0.
- `check.json`: the one call of a sync at the head, reading every coin the walk reached; each chain's last coin, its
  commitment, group and slot, and the outcome; the coins derived from another owner's entries sharing a coin's 4 bytes,
  and what their slots hold; the coins past `leaves` at an earlier height, not read.
