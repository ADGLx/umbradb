# First coins

A Dust wallet's chains start from its first coins: each Night output registered for Dust gives one first coin (its
first Dust coin) and one generation record (its Night record), both at index i, the i-th first coin of the ledger era
([era.md](era.md)). `mod-dust` serves them without learning which are a wallet's, under two names of its manifest
([../common/manifest.md](../common/manifest.md)), published together or not at all:

- **`first-coins`**: the map, `GET /dust/<height>/file/first-coins` (as of a height) or
  `GET /dust/file/first-coins`, 4 bytes a first coin, which every wallet downloads and scans; and the table of
  first-coin records, 64 bytes each, which a wallet reads by PIR for its matches.
- **`first-coins-changes`**: the change log, `GET /dust/<height>/file/first-coins-changes` or
  `GET /dust/file/first-coins-changes`, 8 bytes each time a record's Night is spent.

Both are written by the submodule `mod-dust-first-coins` (`src/features/mod-dust-first-coins/`) from the stored rows
of `core-dust-generations` ([events.md](events.md)); the formats are `src/private-sync/tables/dust-first-coins.ts`,
which imports no other file, no package and nothing of Node.js, so a Web wallet copies that one file as it is.
Without the submodule, both names are absent,
with `generation-paths` ([generation-path.md](generation-path.md): its tree's size is `first-coins.entries`) and
`date-map` (its second column counts first coins), and their routes answer `404`.

## The map

| Bytes | Hold |
|---|---|
| 0 to 3 of entry i | Bytes 0 to 3 of the owner's Dust public key, the field element as 32 bytes little-endian (its low bytes) |

- **Entry i is bytes [4 i, 4 i + 4)**, for index i: the record's key in the table, the generation index, and the
  generation tree's leaf position. The file holds every index of the era from 0, so its size is 4 × `first-coins.entries`.
  It is append-only ([../common/public-files.md](../common/public-files.md)): an earlier state is a prefix of a later one.
- **The scan**: a wallet compares each entry with the low 4 bytes of each of its keys, on the CPU (41.6 KB on Mainnet
  at 10,410 first coins; 40 MB at 10 million). It collects **every** entry that matches, never only the first: a match
  is a candidate, its own first coin or another owner's whose key shares the 4 bytes (about n / 2^32 for n entries and
  a key: 0.002 at 10 million). The record settles it (below), as every match of the four files that carry part of a
  value is settled ([../common/manifest.md](../common/manifest.md#every-match-is-a-candidate)).
  `firstCoinMatches(range, keys, first)` gives every match of a range with the key it matched.
- **Reading it**: from the start; from what it holds (n entries: from byte 4 n); or from a date: the date map's
  second counter of the day's pointer is the index of the day's first first coin ([../common/date-map.md](../common/date-map.md)).
  From what it holds, its tail: `Range: bytes=<4 n>-`, with no `If-Match`, to the file's end, in answers of at most
  8 MiB; a `416` whose size is 4 n means nothing new. The map is append-only, so bytes already read stay valid when a
  block lands between two answers ([../common/public-files.md](../common/public-files.md#reading-a-files-tail)).
- **Kept current**: a connected wallet appends `entries["first-coins"]` of each message of `dust.generations`
  ([generations-topic.md](generations-topic.md)): the height's new entries, in index order, as hex.

## The record

| Bytes | Field |
|---|---|
| 0 to 31 | The Night output's initial nonce (the coin's `backing_night`, the generation record's nonce) |
| 32 to 43 | The coin's initial value, u96 specks |
| 44 to 47 | The coin's creation time, u32 seconds since 2000-01-01 |
| 48 to 51 | The coin's position in the Dust commitment tree, u32 |
| 52 to 59 | The Night's value, u64 stars |
| 60 to 63 | The time the Night was spent, u32 seconds since 2000-01-01; `ff ff ff ff` while unspent |

- Integers little-endian. Times count from 2000-01-01T00:00:00Z, 946,684,800 seconds after 1970-01-01 (the ledger's
  and the stored rows' epoch): `dustTime` and `unixTime` convert. A value past its field is never written: the server
  stops serving both names instead ([what a server refuses](#what-a-server-refuses)).
- The coin's nonce, owner and commitment are not in it: the wallet computes them with its own key.
- `firstCoinRecordParts(record)` reads the fields back (times in seconds since 1970, null while unspent);
  `firstCoinRecord(values)` writes one.

### Where record i lies

Record i is the record of key i in `first-coins`' tables ([../common/table-layout.md](../common/table-layout.md),
`placeKey(manifest, "first-coins", i)`): 32 cells, 64 records a row of a column block, P = 131,072 records a block at
2,048 rows. The manifest's example 4 ([../common/manifest.md](../common/manifest.md)): Mainnet, map index 9,876, one
table of 2,048 rows: block 0, row 154 (⌊9,876 / 64⌋), slot 20 (9,876 mod 64), columns 640 to 671 (32 × 20 to
32 × 20 + 31). The request selects row 154; the wallet decodes the row with the masks of every block the table serves
and cuts columns 640 to 671 (`recordOfRow`).

### The masks to hold, and `changed`

- A wallet downloads the masks of **every block the route serves** of `first-coins` at the height it reads, blocks 0
  to `cols` / `ring` − 1 of every table (`masksToDownload(manifest, ["first-coins"])`), whichever records it reads: the
  list names no key, so it is the same for every wallet ([../common/masks.md](../common/masks.md)). The client's masks file for the IPIR+SP client is the
  profile's header, then every block's first mask in block order, then every block's second mask
  ([../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md)).
- `first-coins.changed` gives, per table and served block, the last height any record of the block changed: an
  appended record, or a spent time rewritten in place. A returning wallet downloads again the masks of the blocks
  whose `changed` is above its copy's height, and every block of a unit new to it (`changesSince`). `changed` says
  which blocks changed, not which records: a block holds 131,072 records. Which of the wallet's own records changed is
  the change log's.

### Reading records

- **A call** to `POST /dust/<height>/query/first-coins` carries ⌈32 / N⌉ requests to each of the N tables
  ([../common/calls.md](../common/calls.md)): a full call holds the wallet's rows padded with dummies to that count, a
  short call its rows alone (`counts` names how many a table). A full call is the same size for every wallet at a
  height; a short call shows how many records the wallet reads. Recommended: a full call at a sync, a short call when
  the wallet needs one record.
- **More first coins than a call carries**: a wallet with more than R candidates in one table sends several calls
  (`planCalls` plans them), each the full size; a second call shows the server that it reads more than R records of
  one table.
- **What a read shows the server**: the height, that a wallet read `first-coins` then, and, for a short call, how many
  rows of each table; never which index. A route takes no key, owner, nonce or index.

## Settling a candidate: the coin's commitment

With the record of a candidate i and the key it matched, the wallet computes, with the ledger's functions:

1. the coin's nonce: `dust_first_nonce(initial nonce, key)` (the package's `dustFirstNonce(backingNight, dustAddress)`);
2. the coin's commitment: the ledger's `dustCommitment` of the coin (initial value, owner = its key, the nonce,
   sequence 0, creation time, `backing_night` = the initial nonce, position);
3. it checks that commitment at the record's position in `paths` (its group read by PIR in the sync's one padded call
   to `paths`, with the coins its chains reach, given by the submodule `mod-dust-paths`,
   [commitment-path.md](commitment-path.md#the-check-of-a-chains-last-coin)), on a path that leads to the manifest's
   root of `paths`.

A candidate whose commitment is not the tree's at that position is another owner's first coin (a false match) or a
record decoded wrong: it is dropped from the wallet's first coins, and no read is made for it (below). One that passes
is the wallet's: the first coin of a chain, which the wallet walks through the spend file `spends` (given by
`mod-dust-spends`, [spend-file.md](spend-file.md), "Following a chain through the file").

## The Night record and its leaf

With the record the wallet holds the whole generation record of index i: its value (bytes 52 to 59), its owner (the
wallet's key), its nonce (bytes 0 to 31) and its `dtime` (bytes 60 to 63; unspent is the ledger's `Timestamp::MAX`).
Its leaf in the generation tree is the ledger's hash of that record (`merkle_hash`, `transient_hash` over the value,
the owner, the nonce's byte 31 then its bytes 0 to 30, and `dtime`, byte 31 cleared). A Dust spend needs the record as
it is now: after the Night is spent its Dust stops growing and decays, and the leaf changes. The wallet checks the leaf
at index i in `generation-paths` (given by `mod-dust-generation-paths`, [generation-path.md](generation-path.md)), on a
path that leads to that name's root.

## The change log

| Bytes | Hold |
|---|---|
| 0 to 3 of entry j | The index of the record changed in place, u32 |
| 4 to 7 of entry j | Its new spent time, u32 seconds since 2000-01-01 |

- One entry each time a record's Night is spent, in chain order; entry j is bytes [8 j, 8 j + 8). The file's size is
  8 × `first-coins-changes.entries`.
- **A returning wallet** reads only the range since the count it held (the manifest's `first-coins-changes.entries`
  when it last read its records, plus the entries the topic gave it since), takes the entries of its own indexes
  (`firstCoinChangesOf(range, indexes)`), in order, and writes each one's time into bytes 60 to 63 of that record
  (`withSpentTime`): no PIR call. The last entry of an index is its current time.
- **A wallet with no count** (a first sync, or a wallet that dropped its records) needs none of it: its records, read
  by PIR at the height of its manifest, are current. It holds that manifest's `entries` from then on.
- **Kept current**: a connected wallet takes `entries["first-coins-changes"]` of each message: the height's entries,
  in chain order, as hex.
- A spent time in the log is never the unspent mark.

## What authenticates each part

- **Nothing in the map proves an entry**: a match is a candidate, and a forged entry is a candidate that fails.
- **A decoded PIR answer is not authenticated**: a forged or stale answer, or masks of another height, decode to wrong
  bytes with no error. Every call names its height, and the masks are read at that height.
- **Bytes 0 to 51** (the nonce, the initial value, the creation time, the position) are authenticated by the commitment
  check: the commitment the wallet computes from them and its own key must be in `paths` at the position, on a path to
  the manifest's root. A false match of the map, or a wrong record, fails there.
- **Bytes 52 to 63** (the Night value, the spent time) are not in the commitment: they are authenticated by the
  generation leaf the wallet hashes from them, checked in `generation-paths` at index i on a path to that name's root.
  A stale or changed spent time fails there; so does a change-log entry that is not the chain's.
- **After a failed check** the candidate is dropped at this sync, and no read is made for it: a wallet sends the same
  calls whatever it found, and a call made after a failure would show the server that a check failed. A wallet that
  wants to tell wrong cells (a forged or stale answer, masks of another height) from another owner's coin reads the
  candidate again only inside the next sync's own calls: its record among the rows of that sync's call to
  `first-coins`, its commitment's group among those of that sync's call to `paths`. A server that always answers wrong
  still hides the coin.
- **What a wallet cannot detect**: a map entry left out (it misses a first coin), and a change-log entry left out
  before it reads its generation group again. Two servers serve the same bytes at one height (each writes the files
  from the chain alone), so a wallet can compare the `etag`s of two servers at one height.

## What a server refuses

The submodule stops serving `first-coins` and `first-coins-changes` (and `generation-paths` and `date-map` with them)
rather than write a wrong record: a stored value past its field (an initial value of 2^96 specks or more, a Night value
of 2^64 stars or more, a position of 2^32 or more, a time before 2000-01-01 or past 2^32 − 2 seconds after it), a first
coin whose index is not the map's next, an update of an index the era does not have, or a count that is not the
generation tree's. A wallet then reads the manifest without them: their routes answer `404`.

## Test vectors

[`test/private-sync/vectors/first-coins/`](../../../test/private-sync/vectors/first-coins/):

| File | Holds |
|---|---|
| `records.json` | The real first coins and generation updates of the Dust events vector: each first coin's key, map entry and record, and the nonce, commitment and leaf a wallet computes from the record and the key (equal to the chain's); each update's change entry and leaf; one record before and after its Night is spent |
| `fixture-world.json` | A test era of two wallets' first coins among others', with a coin whose key shares a wallet's 4 bytes, and the chain's genesis: the map and the change log at each height, their `entries` and `etag`s, the date map's counter, and for a wallet its matches (the false one among them), its records and what the change log's range since its last sync gives it |
| `rows.json` | A manifest's `first-coins` entry, an index, its table, row, block and columns, the row's cells as decoded, the record, and the same row one height before its record was rewritten |
| `map-range.txt`, `changes-range.txt` | HTTP/1.1 exchanges with UmbraDB's listener: a range of each file with `If-Match` its `etag`, `206` |
| `map-moved-on.txt` | The map read with an earlier height's `etag`: `412`, none of its bytes, the current `etag` |
| `absent.txt` | Without the submodule: `GET /dust/file/first-coins` answers `404` |

`test/private-sync/tables/dust-first-coins.test.ts` and `test/features/mod-dust-first-coins/*vector*.test.ts` check
them.
