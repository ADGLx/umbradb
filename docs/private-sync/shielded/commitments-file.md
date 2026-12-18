# The commitments file

`GET /shielded/<height>/file/commitments` (as of a height of the window) and `GET /shielded/file/commitments`
(the latest) serve the public file a wallet scans to find its shielded outputs without telling the server which they
are: one 36-byte entry per shielded output, in tree order. It is an append-only public file
([../common/public-files.md](../common/public-files.md)), written by the submodule `mod-shielded-commitments`
(`src/features/mod-shielded-commitments/`), and published under the name `commitments` of `mod-shielded`'s manifest
([../common/manifest.md](../common/manifest.md)) once the name's table (the output's record, read by PIR,
[read-record.md](read-record.md)) is served too. How a wallet tests an entry is [scan.md](scan.md).

## An entry

| Bytes | Hold |
|---|---|
| 0 to 31 | The output's ciphertext's point: the sender's one-time point on Jubjub, its 32-byte compressed encoding (`v` little-endian, the sign of `u` in the top bit of the last byte) |
| 32 to 35 | The first 4 bytes of the ciphertext's element 0, little-endian as the element is |

- These are the first 36 bytes of the output's 224-byte ciphertext ([output-ciphertext.md](output-ciphertext.md)).
  Element 0 encrypts zero, so it equals the output's first pad `Poseidon(k, 0)`: its 4 bytes are what a wallet
  compares with the pad it computes from the point.
- **An entry of 36 zero bytes** is an output with no ciphertext: one a contract owns, or one whose sender left the
  ciphertext out (evidence `none`; `public` evidence, which no stored output has today, gives zeros too). No key matches
  it: a scan skips it. The output still takes its tree position.
- **Entry i is bytes [36 i, 36 i + 36)**, and i is the output's position in the Zswap commitment tree: the key of its
  record in the name's table and its leaf in `paths`. The file holds every position from 0, so its size is 36 times
  the tree's size, `commitments.entries` of the manifest, and its `etag` is `commitments.etag`.
- The code that writes and splits an entry is `commitmentEntry` and `commitmentEntryParts` in
  `src/private-sync/tables/shielded.ts`, which imports no other file and no package: a Web wallet copies that one
  file as it is.

## Reading it

- **From the start**, or **from a date**: a wallet that knows its date reads the date map
  ([../common/date-map.md](../common/date-map.md)), takes the first counter of its day's pointer (with the step back a
  wallet draws at each first sync), and reads from entry p, byte 36 p, to the end. The first counter is the tree
  position of the first output of the day's first block.
- **From what it holds**: a wallet that holds n entries asks `Range: bytes=<36 n>-`, with no `If-Match` and no
  manifest. The answer is `206` with the bytes to the file's end, at most 8 MiB (233,016 entries) an answer: a longer
  tail comes in parts, each `Content-Range` giving what was sent, and the wallet asks again from the byte after the last
  it got. A `416` whose size is 36 n means nothing new. The file is append-only, so the bytes read stay valid when a
  block lands between two answers ([../common/public-files.md](../common/public-files.md#reading-a-files-tail)).
- **Kept current**: a connected wallet appends the bytes of `entries.commitments` of each message of
  `shielded.generations` ([generations-topic.md](generations-topic.md)): the entries the height added, whole, as
  hex, empty for a height with no output. A wallet that missed a message reads the file from what it holds.
- **Absent**: when `mod-shielded` does not publish `commitments` (a submodule of the name not configured, or dropped),
  the manifest has no `commitments`, `paths` or `date-map`, and `GET /shielded/file/commitments` answers `404`.

## What authenticates it

- **Nothing in the file proves an entry.** A match is a candidate: the wallet's own output, or another's whose 4 bytes
  happen to equal its pad (about once in 2^32 entries), or an entry a server forged. Every matching entry is kept,
  never only the first ([../common/manifest.md](../common/manifest.md#every-match-is-a-candidate)). A candidate becomes the wallet's coin once the wallet has read the output's record from the
  name's table, decrypted the coin, and found that the commitment it recomputes from the coin starts with the record's
  16 bytes; a decoded PIR answer is not authenticated either, so this check is the one that counts. It shows the
  coin was made for the wallet's key, not that it is on chain: the coin can be spent only with a Merkle path, which a
  wallet checks against the manifest's root of `paths`, the server's word.
- **The `etag` ties the bytes read to one chain and one state of the file**: it hashes the whole file with the
  genesis, the module and the name ([../common/public-files.md](../common/public-files.md#the-etag)), so a wallet
  holding the file from entry 0 computes it again over its copy and compares it with the answer's `ETag`; a range
  alone cannot be checked against it. It does not show that the entries are the chain's.
- **A wallet cannot detect an entry left out or replaced**: it then misses a coin. Two servers serve the same bytes at
  one height (every server writes the file from the chain alone), so a wallet can compare the `etag`s two servers give
  for one height.
- **Nor an entry and a record a server forged for a public key it knows**: a server that knows the wallet's public key
  can make a coin for it and write that coin's entry and record, which pass the check above, and serve a path to a
  root of its own. The wallet then holds a coin that is not on chain, until the ledger refuses its spend.

## Test vectors

[`test/private-sync/vectors/commitments-file/`](../../../test/private-sync/vectors/commitments-file/):

| File | Holds |
|---|---|
| `entries.json` | Real Preprod outputs with their ciphertexts and entries, the one a contract owns among them with an entry of zeros |
| `preprod-0-10000.json` | The file of the recorded tape `preprod-0-10000` at height 10,000: 34 outputs, 1,224 bytes, with its SHA-256 |
| `fixture-chain.json` | The genesis of a test chain of two wallets, and its file after each block with its `entries`, `etag` and the date map's first counter before the block |
| `scan.json` | The scan of that file with each wallet's key ([scan.md](scan.md)) |

`test/private-sync/tables/shielded.test.ts` and `test/features/mod-shielded-commitments/vectors.test.ts` check them.
