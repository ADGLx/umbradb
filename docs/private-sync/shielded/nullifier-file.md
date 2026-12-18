# The nullifier file: `file/nullifiers`

`mod-shielded`'s public file `nullifiers` tells a wallet which of its coins were spent, with no request that names a
coin. It is written by the submodule `mod-shielded-nullifiers`. Its table, which says where a coin was spent, is
[nullifier-record.md](nullifier-record.md).

## The entries

- **7 bytes a nullifier**: bytes 0 to 6 of each shielded nullifier the chain spent, one entry per nullifier, in chain
  order: blocks by height, and in a block its transactions and their inputs in the order the ledger applied them.
  Inputs a contract owns are among them; a Dust spend is not.
- **Entry i** is bytes [7i, 7i + 7). The manifest's `nullifiers.entries` is the file's size over 7, and its `etag` the
  file's at that height: the SHA-256 of its bytes hashed with the chain's genesis, the module and the name
  ([../common/public-files.md](../common/public-files.md#the-etag)).
- The file only grows: a height that spent no shielded nullifier adds nothing.

## Reading it

- **From the count it holds**: a wallet keeps its copy and asks `GET /shielded/<T>/file/nullifiers`, as of its
  height T ([../common/public-files.md](../common/public-files.md#every-file-at-one-height)), with
  `Range: bytes=<7 × its count>-` and no `If-Match`. The answer runs to the file's end, at most 8 MiB an answer (the
  route's largest): a longer tail comes in parts, and the wallet asks again from the byte after the last it got. A
  `416` whose size is 7 × its count means nothing new
  ([../common/public-files.md](../common/public-files.md#reading-a-files-tail)).
- **From a date**: a wallet with no copy starts at its date's pointer in the date map, whose second position is this
  file's entries before that day ([../common/date-map.md](../common/date-map.md)), with the step back the date map's
  document gives. It never reads single entries.
- **Connected**: each generation's message on `shielded.generations` carries under `entries.nullifiers` the bytes
  the height added, whole entries as lower-case hex ([generations-topic.md](generations-topic.md)); the wallet appends
  them to its copy.

## Telling a spend

- A wallet derives each of its coins' nullifiers itself, from the coin and its secret key, and compares their first 7
  bytes with every entry it reads.
- **It collects every entry that matches, never only the first** ([../common/manifest.md](../common/manifest.md#every-match-is-a-candidate)).
  Two nullifiers can share their first 7 bytes, so a coin's 7 bytes can be in the file more than once, or be another
  nullifier's alone. The table layer gives every
  matching position of a range: `nullifierMatches(range, nullifier, first)`, `first` being the range's first entry.
- **A match is taken as a spend**, with no request to the server. A match by chance is about once in 2^56 an entry and
  coin: for a wallet of 100 coins against 10 million entries, about once in 70 million syncs. The nullifier table
  settles it, for a wallet that wants certainty.
- **To be certain, or to show where the coin was spent**, the wallet reads the records at all its matching positions
  and keeps the one whose 25 bytes complete its nullifier (`settleNullifier`,
  [nullifier-record.md](nullifier-record.md)). A read in which none does and no position was given back (cells that
  are no record) is clean; the coin is shown unspent only after two clean reads at different heights, since one wrong
  answer can pass for other nullifiers' records. Until then, and when a position was given back, the coin stays as the
  file shows it, spent, until the wallet's next read of the table, made when it reads anyway: it sends no call because
  a read failed.
- **When it reads the table** is the wallet's choice; the server requires no read. Recommended: on demand, after its
  sync completes. A call to the table shows the server that the wallet holds a coin the file shows spent
  ([nullifier-record.md](nullifier-record.md#reading-the-records-of-a-coin)).

For example (`test/private-sync/vectors/nullifier-file/entries.json`): a file of 8 entries in which a spent coin's
nullifier matches entries 1 and 3, entry 1 being another nullifier with the same first 7 bytes: the coin is taken as
spent, and the record at 3 completes its nullifier; an unspent coin's 7 bytes are entries 5 and 6, both other
nullifiers': taken as spent until two reads of the records at 5 and 6, at different heights, complete nothing; a
third coin matches no entry.

## What a wallet can rely on

- Nothing in the file proves an entry is the chain's. The `etag` ties the bytes read to one state of the file of one
  chain, and two servers serve the same bytes at one height, so a wallet can compare `etag`s between servers.
- A wallet cannot detect an entry left out: it then holds a spent coin as unspent, and the ledger refuses a spend of
  it.
- An entry that is not the chain's makes a coin look spent; reading its record, or the file of another server, settles
  it.

## Vectors

| File | What it holds |
|---|---|
| `test/private-sync/vectors/nullifier-file/entries.json` | Nullifiers in chain order with their entry and their 33-byte record; the file of their entries; a wallet's three coins (spent with another entry sharing its 7 bytes, unspent with two entries of other nullifiers, unspent with none), the positions each matches and where the records settle it |
