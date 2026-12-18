# The Dust spend file

`GET /dust/<height>/file/spends` (as of a height of the window) and `GET /dust/file/spends` (the latest) serve
the public file a wallet walks to follow its Dust coins without telling the server which they are: every Dust spend of
the ledger era ([era.md](era.md)) as an entry of about 9 bytes, in chain order, in compressed chunks of 4,096 entries.
`GET /dust/<height>/file/spends-chunks` and `GET /dust/file/spends-chunks` serve its index: where each chunk
starts. Both are written by the submodule `mod-dust-spends` (`src/features/mod-dust-spends/`) from the stored spends
([events.md](events.md), "A spend") and published under the name `spends` of `mod-dust`'s manifest
([../common/manifest.md](../common/manifest.md)); the index has no manifest entry of its own.

The code that reads and writes a chunk is `src/private-sync/tables/dust-spends.ts` (`encodeSpendChunk`,
`decodeSpendChunk`, `decodeSpendChunks`, `findSpendPrefix`, `spendIndexStarts`, …). It imports `derive.ts` and
`manifest.ts` of its folder, and through them `capacity.ts`, `placement.ts`, `shape.ts` and `profile.ts`, and the
package `zod` (from `manifest.ts`); none of the seven imports anything of Node.js. A Web wallet copies the seven files
and depends on `zod`. The format is the proof of concept's (`PSSDUST1`), byte for byte.

## An entry

One Dust spend: a Dust coin spent to pay a fee, and the coin it became.

| Value | Holds |
|---|---|
| Prefix | The first 4 bytes of the spent coin's nullifier, its 32-byte little-endian encoding |
| Declared time | The time the spend declared, whole seconds since 1970-01-01T00:00:00Z |
| Fee | The fee it paid, in specks (below 2^128) |
| Position | The new coin's position in the Dust commitment tree |

The prefix finds a wallet's spends; the other three values are what the wallet derives the next coin from. Entry e is
the era's e-th spend, counted from 0 at the era's first block; positions rise from entry to entry.

## A chunk

Chunk k holds entries 4,096 k to 4,096 (k + 1) − 1 (`chunkEntries` of the manifest). Integers are unsigned LEB128 in
their shortest form, unless said otherwise:

| Part | Holds |
|---|---|
| Magic | `PSSDUST1`, 8 bytes |
| Header | the chunk's first entry's number in the file, the entry count, the prefix width (one byte, always 4), the first entry's block height, declared time and position |
| Prefixes | count × 4 bytes, the entries' prefixes one after another, so a wallet searches them without decoding the rest |
| Fee list | its length, then the fees that occur more than once in the chunk, most frequent first, ties by the smaller fee |
| Times | its byte length, then per entry its declared time less the entry before's, zigzag (0, −1, 1, −2 written 0, 1, 2, 3); 0 for the first |
| Fees | its byte length, then per entry its fee's place in the fee list plus one, or 0 followed by the fee in full |
| Positions | its byte length, then per entry its position less the entry before's, less one; 0 for the first |

- A chunk depends on its entries, its first entry's number and its first height alone: a full chunk never changes.
- A decoder refuses bytes that are not exactly one chunk: another magic, a prefix width other than 4, a count of 0 or
  above 4,096, a fee list longer than half the count, an integer with a padding byte or wider than 128 bits, a first
  entry with a difference, a fee place beyond the list, bytes left in a column or after the last one.
- In a full chunk of real spends an entry takes about 9 bytes: its 4 bytes of prefix, and about 5 for the three
  values, whose differences are small and whose fees repeat.

### A chunk worked byte by byte

Three entries, the first entry of the file, at block 103: prefix `01020304`, time 1,794,000,000, fee 5,000, position 7;
prefix `a0b0c0d0`, time 1,793,999,990, fee 5,000, position 8; prefix `ffeeddcc`, time 1,794,000,100, fee 2^64 + 1,
position 20. Its 56 bytes (`worked` of [`chunks.json`](../../../test/private-sync/vectors/dust-spends/chunks.json)):

| Bytes | Hex | Reads |
|---|---|---|
| 0–7 | `5053534455535431` | `PSSDUST1` |
| 8 | `00` | first entry 0 |
| 9 | `03` | 3 entries |
| 10 | `04` | prefixes of 4 bytes |
| 11 | `67` | first height 103 |
| 12–16 | `8089b9d706` | first declared time 1,794,000,000 |
| 17 | `07` | first position 7 |
| 18–29 | `01020304 a0b0c0d0 ffeeddcc` | the three prefixes |
| 30 | `01` | one fee in the list |
| 31–32 | `8827` | 5,000 |
| 33 | `04` | the times take 4 bytes |
| 34–37 | `00 13 dc01` | 0; −10 (zigzag 19); +110 (zigzag 220) |
| 38 | `0d` | the fees take 13 bytes |
| 39–51 | `01 01 00 81808080808080808002` | the list's first, twice; then in full: 2^64 + 1 |
| 52 | `03` | the positions take 3 bytes |
| 53–55 | `00 00 0b` | 7; 8 (8 − 7 − 1 = 0); 20 (20 − 8 − 1 = 11) |

## The file and its index

- **`file/spends`** is the chunks one after another: the full chunks, which never change, then the chunk still
  filling, if any. A block that adds spends rewrites the file from the start of the chunk still filling to the end; a
  block that fills it adds bytes after it. The manifest's `spends.entries` is the file's entry count and
  `spends.etag` its `etag` ([../common/public-files.md](../common/public-files.md#the-etag)).
- **`file/spends-chunks`** is 8 bytes a chunk (u64, little-endian): the byte where chunk k starts in `file/spends`.
  It holds ⌈`entries` / 4,096⌉ entries, from 0, and only grows: an entry is written when its chunk opens (its first
  spend arrives) and never changes. No manifest field holds its tag: the route sends its own `etag` (of the name
  `spends-chunks`) as `ETag`, which no manifest names, and a wallet reads its tail with no `If-Match` (`spends.etag` is
  the other file's, and with it the read is `412`). In a sync, a wallet checks it holds at least ⌈`entries` / 4,096⌉
  entries and takes the first ⌈`entries` / 4,096⌉ for the manifest it holds (a later height can have added one).
- **Both files belong to one height**: the server takes the index's state with the spend file's at each publication.
- On Mainnet's era of 923,157 spends: 226 chunks (225 full, 1,557 entries in the one still filling), an index of
  1,808 bytes and a file of about 8.4 MB.

## Reading it

**From entry e** (`spendEntry` of `src/private-sync/tables/derive.ts`): chunk k = ⌊e / 4,096⌋; bytes [8 k, 8 k + 8) of
`file/spends-chunks` give its start s (`spendIndexStarts(bytes)` decodes the whole index, `spendIndexStarts(bytes, k)`
the index's bytes read from entry k); the wallet asks `GET /dust/file/spends` with `Range: bytes=s-` and no
`If-Match`, reads to the file's end as below, decodes the bytes, in order, as
chunks one after another (each gives its own length) with `decodeSpendChunks(bytes, k)`, and skips the first
e − 4,096 k entries. Each chunk's first entry continues the one before, and every chunk but the last holds 4,096
entries; a first chunk whose first entry is not 4,096 k, a chunk of fewer than 4,096 entries followed by another, or
bytes that do not begin with `PSSDUST1`, are not the file the index was read for, and `decodeSpendChunks(bytes, k)`
refuses them.

- **At a first sync** e is 0, or, for a wallet that knows its date, the first counter of its day's pointer in the date
  map, after the step back a wallet draws at each first sync ([../common/date-map.md](../common/date-map.md); the
  pointer is the count of the era's spends before the day's first block). The era's start applies too: e is never
  below 0, the era's first spend.
- **Returning**, holding n entries: it reads from entry n's chunk, so from 4,096 ⌊n / 4,096⌋: the chunk it held still
  filling may have grown, and is read again whole. Nothing when n is `entries`. Holding the starts of chunks 0 to
  c − 1, it reads the index from entry c, `Range: bytes=<8 c>-` of `file/spends-chunks`, and decodes those bytes with
  `spendIndexStarts(bytes, c)`: an entry never changes once written.
- **`416`** with `Content-Range: bytes */<size>`: no byte from s. Holding a multiple of 4,096 entries with no spend
  since, s is the file's size: nothing new.
- **`412`**, on a range after the first of one read: the file moved on between two answers (a block added spends, which
  rewrites the last chunk's bytes). The full chunks it read stay valid: they never change. It reads the index's entries
  it lacks and reads again from the start of the first chunk it does not hold in full, as below.
- **Kept current**: a connected wallet gets each block's spends in the `spends` entry of its `dust.generations`
  message ([generations-topic.md](generations-topic.md)): one chunk in this format holding the block's entries alone,
  its first entry's number the first spend's place in the file and its first height the block's (several chunks one
  after another for a block of more than 4,096 spends, each but the last of 4,096), empty for a block without a spend.
  `decodeSpendChunks(bytes)`, with no k, decodes it. It is not the file's bytes (the file's chunks are cut at
  multiples of 4,096): the wallet keeps the entries in its own form, and follows its chains with them as it does with
  the file. A wallet that missed a message reads the file from what it holds.
- **Absent**: when `mod-dust` does not publish `spends` (`mod-dust-spends` not configured, or dropped after a failure),
  the manifest has no `spends` and no `date-map`, and `GET /dust/file/spends` and `GET /dust/file/spends-chunks`
  answer `404`.

### In answers of at most 8 MiB

The file route answers at most 8,388,608 bytes at once (`FILE_READ_BYTES`), and no manifest gives the file's length in
bytes. A range past the limit is answered `206` with its first 8,388,608 bytes and the `Content-Range` of what is
sent ([../common/public-files.md](../common/public-files.md#reading-a-files-tail)). From s the wallet asks:

1. `Range: bytes=s-`, with no `If-Match`. The `206` answer's `Content-Range: bytes s-<last>/<size>` gives the file's
   length in bytes, size, and its `ETag` the file's state.
2. While the bytes it holds end before byte size − 1: the next range, `Range: bytes=<last + 1>-`, with `If-Match` the
   first answer's `ETag`.

The first answer's `ETag` on every later range keeps every byte of one state of the file: a file that moved on between
two answers is `412`, as above. From entry 0 on Mainnet that is two answers at the count above, and more as the era
grows. The last answer's `ETag` is the file's: a wallet holding the file from entry 0 computes the `etag` again over
the bytes it keeps, as read, and compares them.

## Following a chain through the file

A wallet's Dust coins form chains: each starts at a first coin (found in the first-coins map and read by PIR), and
each spend of a coin makes the next one. To find where its chains are now:

1. **Its coin's prefix.** For the coin a chain is at, the wallet computes its nullifier with its Dust secret key (the
   ledger's `dustNullifier`) and takes the first 4 bytes of its 32-byte little-endian encoding.
2. **Where the search starts**: at the first entry whose position is above the coin's own (a spend's new coin is
   appended to the tree after the coin it spends; positions rise, so a binary search over them finds it), or at the
   entry after the one the coin came from.
3. **Every match is a candidate** ([../common/manifest.md](../common/manifest.md#every-match-is-a-candidate)). Every
   entry from there whose 4 bytes equal the prefix is collected, never only the first: another owner's spend shares 4 bytes with the coin about once in 2^32 entries. From each candidate the
   wallet derives the next coin with the ledger's `successorDustUtxo`, from the entry's declared time, fee and position
   and the chain's generation record (its `dtime` from the first-coins change log), and goes on from the entry after it
   with the new coin's prefix. Each candidate is a branch.
4. **Every coin reached is checked, in the sync's one call.** The walk needs no call: it keeps every coin it reaches on
   every branch, the coin it started from with them. The groups of all those coins, of every chain, are read by PIR in
   the sync's one padded call to `paths` (given by `mod-dust-paths`), and a coin passes when its commitment (the
   ledger's `dustCommitment`) is the one at its position in the Dust commitment tree. A chain ends at the coin reached
   from its start through coins that passed, from which no further coin passed; that coin's group, read in the same
   call, gives the path the wallet needs to spend it. A coin that fails came from another owner's spend, or from wrong
   cells: it is dropped, nothing derived from it is followed, and it is never read in a call of its own (the next
   sync's walk derives it again and checks it in that sync's call). The detail, with the coins that do not fit a call
   and how a false branch is told from the true one, is in
   [commitment-path.md](commitment-path.md#the-check-of-a-chains-last-coin).
5. **One pass for every chain.** The prefixes come first in each chunk at a fixed width, so a wallet scans them once,
   with every chain's current prefix in a map: a match moves that chain (or forks it, for a candidate), and the next
   spend of a chain is always later in the file, so one pass finds every spend of every chain.

[`walk.json`](../../../test/private-sync/vectors/dust-spends/walk.json) follows three chains through a test world: one
whose first coin's 4 bytes also match another owner's earlier spend, which is dropped; one with two spends; one whose
4 bytes match another owner's spend and that has no spend of its own; and a match after a chain's last spend.

## What authenticates it

- **Nothing in the file proves an entry.** An entry whose 4 bytes equal a coin's prefix is a candidate: the wallet
  derives the next coin from it, and every coin the walk reaches is checked in `paths`, all of them in the sync's one
  padded call, whose paths lead to the manifest's root. A false match, or an entry a server changed, gives a coin whose
  commitment is not at its position: that coin is dropped and nothing derived from it is followed, so a chain goes on
  only through coins that passed ([commitment-path.md](commitment-path.md#the-check-of-a-chains-last-coin)). A decoded
  PIR answer is not authenticated either; the path to the manifest's root is what is.
- **The `etag` ties the bytes read to one state of the file of one chain and era**: a wallet holding the file from its
  first entry computes it again over the bytes it keeps and compares it with the answer's `ETag`
  ([../common/public-files.md](../common/public-files.md#checking-a-copy-against-the-etag)). It does not show that the
  entries are the chain's.
- **A wallet cannot detect an entry left out**: it then takes a spent coin for its chain's end. The check passes (the
  coin exists), and the ledger refuses its spend. Two servers serve the same bytes at one height (every server writes
  the file from the chain alone), so a wallet can compare the `etag`s two servers give for one height.
- **No manifest names the tag of `spends-chunks`**: its `ETag` is its own `etag`, and it is read with no `If-Match`. A
  wrong start gives bytes that do not begin with the magic, or whose first entry is not 4,096 k, which
  `decodeSpendChunks(bytes, k)` refuses.

## Test vectors

[`test/private-sync/vectors/dust-spends/`](../../../test/private-sync/vectors/dust-spends/):

| File | Holds |
|---|---|
| `chunks.json` | Chunks with their entries and bytes, from the proof of concept's own encoder: one entry (Mainnet's first spend of its era), the worked chunk above, 200 spends with repeated fees, Preprod's first 144 spends of its era, a block's 5 spends alone as the topic carries them, a full chunk by its generator's stream with its SHA-256, and bytes a decoder refuses |
| `file.json` | The file and its index at each height of a test chain, to two full chunks and one still filling, with the chain's genesis and era: its entries, size, content hash, `etag`, where its full chunks end, the index's bytes, each chunk's byte range, and the date map's first counter before each block |
| `walk.json` | A test wallet's walk through a test world's file: each search's prefix and first entry, the entries kept and the coins they gave, the false matches dropped |
| `ranges.json` | Bytes of the file read from chunk k's start, with k: the chunks a decoder gives, or why it refuses them (a first entry other than 4,096 k, a chunk of fewer than 4,096 entries followed by another) |

`test/private-sync/tables/dust-spends.test.ts` and `test/features/mod-dust-spends/vectors.test.ts` check them.
