# IPIR+SP: an answer at an earlier height

A server answers a query at any height of its window (the last 20 heights it has published), not only at the latest.
It keeps only the current cells of a table in memory. This document says what a wallet may assume about an answer at
an earlier height, and which request it builds for one. The vectors in `test/private-sync/vectors/answer-at-a-height/`
let a client check it.

## What the wallet may assume

**An answer at height h is the answer the table at height h gives: the same bytes.** The wallet cannot tell whether
the server held the table as it was at h or made the answer from a later table, and it needs no setting for it.

- The answer's header is the same: `RNR2`, the table's setup identifier, the SHA-256 of the request.
- It has one part a column block of the table at h, 22 bits a column, in block order: as many blocks as `cols` at h,
  even when the table has gained blocks since.
- It decodes with the published masks of height h to the cells of the requested row at h.

Nothing else in the scheme changes: the request, the masks, the answer's format and its decoding are those of an
answer at the latest height (`setup-identifier.md`, `server-notes.md`).

## Which request to build

A request for height h is built from that height's manifest: the table's `rows` and `cols` at h, and the setup they give
(`setup-identifier.md`).

- The setup does not depend on the column count, so a request's bytes depend only on the rows. A request built for
  the width at h and one built for the width now are the same bytes, from the same randomness.
- The width matters when decoding. Upstream's client keeps the column count its request was built with and refuses an
  answer of another length, so a wallet builds its request with the setup at h's `cols` and decodes the answer at h
  with it and with the masks at h.
- The rows of a table change only when it is built again (a capacity step or a split, both at one height). A height
  with other rows has another setup identifier, and a request built for it is refused by a table of the other rows.

## How the server makes it

For the reader's understanding only; a wallet relies on none of it.

A table that did not change since h gives the answer it gives at the latest height, and a GPU that answers the table
makes it. Otherwise:

1. The server runs the first pass of the request over the table's current cells.
2. It takes back from it the cells written since h: for each, the request's query word of its row times the change.
   For records appended since h the value at h is zero (empty cells are zeros); for cells changed in place the server
   kept their earlier values.
3. It packs each column block that differs at h with its packing state of h, which it kept when that block was
   compiled again or makes again now, and the other blocks with their current states; it answers only the blocks the
   table had at h.

Those are the steps of the answer at the latest height with two changes, so the bytes are those of the table at h.
The server makes such an answer on its CPU, whatever answers the latest height (a GPU included): the
bytes are the same, and it may come later than an answer at the latest height. The
repository checks it at 2,048 and 8,192 rows: from a table followed block by block through three heights, the answers
at the two earlier heights equal, byte for byte, the answers of tables built whole at those heights
(`native/ipir-sp/checks/README.md`, the checks of 0005).

## The test vectors

`test/private-sync/vectors/answer-at-a-height/answers.json` holds, for a table of the profile `ipir-sp-1` with 2,048
rows followed from height A (one column block) to height B (cells changed in place and records appended in block 0,
and a second column block):

| Field | What it is |
|---|---|
| `rows`, `row` | The table's rows, and the row the request selects |
| `requestRandomness` | 32 bytes: `ChaCha20Rng::from_seed` of them gives `NativeRequest::generate_with_rng` its randomness. Public test data: a wallet draws fresh randomness for every request |
| `request` | The request's bytes, the same for A's width and B's |
| `requestSha256` | The request's SHA-256, in each answer's header |
| `atA`, `atB` | For each height: `cols` (what that height's manifest gives), `masks` (the published masks at that height), `answer` (what the server holding B answers for that height) and `cells` (the row's cells at that height, which the answer decodes to) |

All bytes are lowercase hexadecimal. The answer at A is the answer of the table built whole at A: the server made it
from the table at B, with the cells written since A taken back and block 0 packed with its packing state of A, written
to bytes and read back. The vectors are written by `native/ipir-sp/checks/examples/answer_at_a_height_vectors.rs` and
read back by `native/ipir-sp/checks/tests/answer_at_a_height_vectors.rs`, which decodes each answer from the file alone.
