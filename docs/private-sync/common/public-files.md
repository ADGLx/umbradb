# Public files

How a wallet reads the public files of the private sync modules: every file as of one height, by byte range from the
bytes it holds to the file's end, and how it checks its copy against the file's `ETag`. The server's side is
`src/private-sync/tables/files/`.

A public file is served at `GET …/<height>/file/<name>` of its module (`mod-shielded`, `mod-dust`), as it was
published at that height of the window, and at `GET …/file/<name>` as it is at the latest height. Every file is a
binary route of UmbraDB's module API: it answers `Range` and `If-Match`, and gives its `ETag`. The manifest of each
height names, for each file, its `etag` and what its size follows from (`entries`, `fileBytes`).

## The files

| Module | Name | Entries | Written |
|---|---|---|---|
| `mod-shielded` | `commitments` | 36 bytes per shielded output, in tree order | Append-only |
| `mod-shielded` | `nullifiers` | The first 7 bytes of each nullifier, in chain order | Append-only |
| `mod-shielded` | `paths` | 32-byte roots of the full groups of 256 commitments | Append-only |
| `mod-shielded` | `date-map` | The date map ([date-map.md](date-map.md)) | Append-only |
| `mod-dust` | `spends` | The Dust spends in compressed chunks of 4,096 entries | The last chunk rewritten |
| `mod-dust` | `spends-chunks` | 8 bytes (u64, little-endian) per chunk: where it starts in `spends` | Append-only |
| `mod-dust` | `paths` | 32-byte roots of the full groups of the Dust commitment tree | Append-only |
| `mod-dust` | `generation-paths` | 32-byte roots of the groups of the generation tree | Changed in place |
| `mod-dust` | `first-coins` | The 4-byte first-coins map | Append-only |
| `mod-dust` | `first-coins-changes` | 8-byte records of the change log | Append-only |
| `mod-dust` | `date-map` | The date map | Append-only |

- **Append-only**: bytes are added at the end at a block; a range already written never changes. A cache in front
  of the server may keep any range of it.
- **The last chunk rewritten** (`spends`): full chunks never change; the last chunk, still filling, is written again
  as entries arrive, so the bytes from its start to the end change at a block. Where it starts is in
  `spends-chunks`.
- **Changed in place** (`generation-paths`): a group's root changes when a leaf of the group changes (a Night output
  spent sets its generation record's `dtime`), so any range may change. The manifest's `changed` gives, per column
  block of the name's table, the last height it changed.

## Fixed-size entries and byte ranges

A file of fixed-size entries carries no index: entry i is bytes i × `fileBytes` to (i + 1) × `fileBytes` − 1, and the
file holds `entries` × `fileBytes` bytes. A wallet holding the first N bytes of an append-only file asks for the bytes
after them as of its target height T (below), with no manifest and no `If-Match`:

```http
GET /shielded/3605000/file/commitments
Range: bytes=1080000-
```

and gets `206 Partial Content` with those bytes, `Content-Range: bytes 1080000-1369907/1369908` and the file's `ETag`
of that height.

## Every file at one height

A wallet keeps all its files at one height, so that what it scans, the manifest it reads and the calls it makes are
of one state of the chain:

1. **A target height T.** The height of the topic's message while the wallet is in step with it (one message brings
   every file's bytes of that height), and otherwise the `X-Umbra-Height` of a first answer of the server: the height
   of the database the server answered from, its committed height, which can be above the height the module has
   published (the module works behind the commits).
2. **Every file as of T**: `GET …/<T>/file/<name>`, by tail as below. The answer's size and `ETag` are T's: the
   `etag` T's manifest names (for `spends-chunks`, which no manifest names, the `etag` of its bytes at T). An
   append-only file is served at every height of the window, T's bytes being a prefix of the file; `spends` and
   `generation-paths` only while their bytes are still T's.
3. **The manifest of T** (`GET …/<T>/manifest`), when the wallet needs one, and **the calls at T**
   (`POST …/<T>/query/<name>`) with the masks of T: never the latest manifest.

The height is refused as the height manifest's route refuses it, the first that holds:

- **`503 not-ready`**: nothing published yet: wait `Retry-After` seconds.
- **`410 chain-changed`** (with the optional `genesis` parameter, sent once the wallet holds files), **`410
  era-changed`** (`mod-dust`, a height before the era served): another chain or a new ledger era: the wallet starts
  those files again.
- **`410 height-gone`**: T has left the window: take the body's `latest` as T and read every file as of it.
- **`409 height-ahead`** (with `Retry-After`): T is not published yet, an `X-Umbra-Height` above the module's height:
  ask again after that many seconds. The height after the latest is waited for first: such a request may take up to the
  server's limit, 10 seconds by default, to answer ([refusals.md](refusals.md#the-next-height)).

Then `404` for a name T's manifest does not hold, and **`410 file-changed`**: `spends` or `generation-paths` was
rewritten since T and its bytes of T are not kept. The body is the refusals' (`{ "code", "message", "latest",
"manifest" }`, [refusals.md](refusals.md)): the wallet takes `latest` as its new T and reads every file as of it,
those it read as of the old T included, so none is left at another height.

`GET …/file/<name>` answers the latest height's state. An answer of it does not say which height its bytes are of,
and two files read from it can be of two heights; a wallet that keeps its files at one height reads by height.

## Reading a file's tail

A tail read is one or more range answers that end at the file's last byte: of T's file on `GET …/<T>/file/<name>`,
whose size is T's whatever is published meanwhile.

- **Read `Content-Range` on every `206`.** `bytes <first>-<last>/<size>` gives what the answer holds and the file's
  size. The answer reaches the file's end when `<last>` is `<size>` − 1.
- **A long range is answered in parts.** One answer carries at most the route's limit, 8 MiB on the sync modules' file
  routes (`FILE_READ_BYTES`). A range past it is answered `206` with its first 8 MiB and the `Content-Range` of what
  is sent: the wallet asks again from the byte after the last it received, `Range: bytes=<last + 1>-`, until an answer
  ends at the file's last byte. A request with no `Range` over the limit is refused with `429`: a wallet reads in
  ranges.
- **A block between two answers** changes nothing of T's file: its answers keep T's size. On `GET …/file/<name>` it
  changes nothing already read of an append-only file (the file only grows), and the next answer's `Content-Range`
  gives the new size.
- **`200`** to a range (a server or a cache that ignored it): the whole file; the wallet takes the bytes from N on.
- **`416 Range Not Satisfiable`** with `Content-Range: bytes */<size>`: no byte from N exists. A size equal to N means
  nothing new. A size below N means the file is not the one the wallet holds (another chain, a new ledger era, a
  server behind another): the wallet appends nothing and reads the manifest.
- **Whole entries.** For a file of fixed-size entries, the bytes a tail read brings, all its answers together, are a
  whole number of entries; a wallet appends nothing otherwise.

`spends` has entries of different sizes, and its last chunk is rewritten as entries arrive. A wallet holding e entries
finds chunk ⌊e / 4,096⌋'s start s in entry ⌊e / 4,096⌋ of `spends-chunks` and asks `Range: bytes=s-`, skipping the
entries of that chunk it holds. As of T, a block that rewrites the chunk still filling
makes the next answer `410 file-changed`: the wallet takes a newer T. On `GET …/file/<name>`, each range after the
first names the first answer's `ETag` in `If-Match`, and a `412` means a block landed: the wallet reads again from the
first chunk it does not hold whole ([../dust/spend-file.md](../dust/spend-file.md)). `generation-paths`, changed in
place, is read as of T, or on the latest route with the manifest's `etag` in `If-Match`
([../dust/generation-path.md](../dust/generation-path.md)).

## The `etag`

A file's `etag` hashes its bytes with the file's identity: the chain, the ledger era, the module and the file's name.
In lower-case hex:

```
etag = SHA-256( "umbradb-file-etag-1"          19 ASCII bytes
              ‖ 0x00
              ‖ genesis                        32 bytes
              ‖ era                            8 bytes, unsigned, little-endian
              ‖ length(module) ‖ module        unsigned LEB128, then ASCII ("mod-shielded", "mod-dust")
              ‖ length(name)   ‖ name          unsigned LEB128, then ASCII ("commitments", "spends-chunks", …)
              ‖ SHA-256(file bytes) )          32 bytes
```

- `genesis` is the manifest's `genesis`, its 32 bytes.
- `era` is the manifest's `eraFirstHeight` (the first block of the ledger era a `mod-dust` file begins at), and 0 for
  `mod-shielded`, whose manifest has none: its files never start again at a ledger era.
- `name` is the name the route serves the file at, `spends-chunks` included.
- A length is an unsigned LEB128 integer, as the date map's counters ([date-map.md](date-map.md#format)), so the
  format bounds no name. A name is at most 64 characters (lower-case letters, digits and dashes), and a length under
  128 is one byte holding it, so each length is one byte; from 128 on a length takes more (128 is `80 01`).
- The manifest names each file's `etag`; the file route sends it quoted as the answer's `ETag`, `spends-chunks`'s
  included, which no manifest names. Two servers at one height give the same `etag` for a file: they write the same
  bytes from the chain alone.
- Only the SHA-256 of the file's bytes depends on the file's size: the server keeps it as a running hash, so a block
  costs a hash of its new bytes, and a wallet hashes its copy once, then about a hundred bytes around that hash.

The vectors give the `etag` of every file name of both modules, with its inputs and the bytes hashed.

## Checking a copy against the `ETag`

A wallet holding a file from its first byte computes the `etag` again over its own copy, with the genesis and era of
the first manifest it read (and keeps), after the answer that reaches the file's end, or after a `416` whose size is
the bytes it holds:

- **Equal**: its copy is the server's file, of that chain and that era.
- **Different**: the wallet appends nothing of that read and keeps what it held. It reads the manifest: another
  `genesis` or `eraFirstHeight` means a new chain or a new ledger era, which starts its files again; otherwise it reads
  the file whole again.

The check is recommended to wallets, not required: a wallet may leave it out. `spends` is checked the same way when the
wallet keeps the file's bytes as it read them from the first entry. A file held from a start date's pointer, not from
its first byte, cannot be checked. The check shows the copy equals the server's file; it does not show the server
honest: integrity comes from the roots a Merkle path is checked against, and from TLS.

## `If-Match`, `412` and `416`

- `GET …/file/<name>` serves the newest state of each file, `GET …/<T>/file/<name>` T's. `If-Match: "<etag>"` asks
  for that state only: the server answers the range while the file is in it.
- **`412 Precondition Failed`**: the file has moved on (a block was published); the answer carries the current `ETag`
  and none of the file's bytes. On the latest route a wallet sends `If-Match` where bytes may change between two reads:
  the further ranges of a `spends` tail, and `generation-paths` with the manifest's `etag`. An append-only file read by
  tail needs none, and neither does a file read as of T: its bytes of T are fixed, or the answer is `410
  file-changed`.
- **`416 Range Not Satisfiable`**: no byte of the range is in the file; `Content-Range: bytes */<size>` gives the
  file's size and the answer carries its `ETag`.

## What a returning wallet downloads

| File | What it asks for |
|---|---|
| Append-only files of fixed-size entries | Its tail as of T, `GET …/<T>/file/<name>` with `Range: bytes=<bytes it holds>-` |
| `spends` | As of T, from the start of the chunk holding its next entry (entry e is in chunk ⌊e / 4,096⌋), read in `spends-chunks`, to the end |
| `spends-chunks` | As of T, from the count of chunks c it holds, `Range: bytes=<8 c>-`, decoded with `spendIndexStarts(bytes, c)`: a chunk's start is fixed once the chunk before it is full |
| `generation-paths` | As of T, the roots of the groups whose column blocks `changed` after the height of its copy, and the new ones at the end |
| `date-map` | Not needed again: it is read whole at a first sync only |

A wallet that kept up through the WebSocket messages has each block's new entries already and reads the files only at
a first sync or after a gap.

## On the server

- Each file keeps a record beside its data, its size and the SHA-256 of its bytes, written at each block that changed
  the file. A block that adds nothing to a file writes nothing to disk: its height still has a state, with the `etag`
  of the block before, which that height's manifest names.
- At a start, a module opens each file and reads its height: the last block that changed it, which can be below the
  module's own height. The module gives again every block after it; the blocks that added nothing add nothing again.
- At a new ledger era a module starts its files again from empty in a new directory, one per era: no file starts
  again from empty in place.

## Vectors

The `etag` of every file name of both modules is in
[`test/private-sync/vectors/file-etag/`](../../../test/private-sync/vectors/file-etag/). The date map's vectors are in
[`test/private-sync/vectors/date-map/`](../../../test/private-sync/vectors/date-map/); the server's tests of these
files check each `etag` against the whole file after every block.
