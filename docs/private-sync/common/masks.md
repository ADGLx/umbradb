# Masks

A table's masks are public: a wallet needs them to decode an answer, and downloads them once per state of each column block. This document is the masks route and which blocks a wallet downloads. It is written by `scripts/private-sync/calls-documents.ts` from the code and the vectors; a test fails when it differs.

## The route

- `GET /<area>/<height>/masks/<name>/<table>/<block>`: a height of the window, a name with a table at that height, a table k from 0 to `tables` − 1 and a column block from 0 to `cols` / `ring` − 1 (`maskRoute`). Any other name, table or block is `404` in UmbraDB's envelope, code `not-found`.
- The answer is one column block's masks: 14,848 bytes under `ipir-sp-1`, two masks of 29 bits for each of the block's 2,048 columns, with no header.
- **The client's masks file.** A client decodes with a table's masks as one file: a header (its magic and the table's setup identifier), then every block's first mask in block order, then every block's second mask; [../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md#the-masks) gives its bytes. A wallet puts it together from the blocks it downloaded: for a table two blocks wide or more, the blocks' masks laid one after another decode nothing. The route serves no header, so a wallet computes the setup identifier itself: the SHA-256 of 283 bytes in which only the table's rows vary (the name's `rows` in the manifest), as [../ipir-sp/setup-identifier.md](../ipir-sp/setup-identifier.md#the-setup-identifier) gives it. [identifiers.json](../../../test/private-sync/vectors/setup-identifier/identifiers.json) holds those bytes and the identifier for each of the 16 row counts, to check a wallet's code against.
- It is served as any file route of UmbraDB (see [binary-routes.md](binary-routes.md)): whole (`200`, sent chunked) or one byte range by `Range` (`206`).
- **No `ETag`.** The height in the path names one state of the block, so the bytes at a path never change. Send no `If-Match`: one naming a tag fails with `412`, since there is no tag to match; `If-Match: *` passes. (UmbraDB still sends `Cache-Control: no-store` on every answer of a route.)
- The `genesis` parameter, required, and the refusals are those of the query route (`…/masks/<name>/<table>/<block>?genesis=<64 hex digits>`): see [refusals.md](refusals.md).

## Which blocks a wallet downloads

- **At a sync**: every block the route serves, 0 to `cols` / `ring` − 1, in every table that holds records of every name whose masks it keeps at a sync: those it queries at a sync, and the shielded `paths`, needed only to spend and read at a time of the wallet's own (`masksToDownload`, `blocksToDownload`). Every table of a name serves the blocks of its fullest table, table 0, and every answer is `cols` wide, so a table whose records stop a block short of table 0's still needs that block's masks (it holds zeros): the client takes a table's masks file only whole. Never only the blocks its own records are in, which would tell the server where they are: the list depends on the manifest alone.
- **When it returns**: the blocks that changed since the manifest of its copy and every block served since, as [manifest.md](manifest.md#what-changed-since-the-wallets-copy) gives them (`changesSince`), so that it ends with the masks a fresh wallet downloads; after a rebuild or a split, every block of that name.
- **The nullifier table only to read where a coin was spent.** A wallet learns that a coin is spent from the nullifier file's 7 bytes, so a sync downloads none of the nullifier table's masks. A wallet that shows where a coin was spent reads the table when it chooses, recommended on demand after its sync completes; a call to it shows the server that the wallet holds a coin the file shows spent, and, made the moment a spend arrives, when (see [../shielded/nullifier-record.md](../shielded/nullifier-record.md#reading-the-records-of-a-coin)). It downloads then the masks of every block the route serves of the nullifier tables at the height it reads (`nullifierReadMasks`), never only the block of its record, and keeps none of them after the read: a block's masks change when a record is written to it, and a returning wallet's list (`changesSince`) has none of this table's, so each read downloads them again at its own height.
- **An empty table** lists no block: what a wallet sends it is in [calls.md](calls.md#a-call-is-built-for-the-height-its-route-names). The route still serves every block below `cols` / `ring`.

At the vector manifests ([masks.json](../../../test/private-sync/vectors/calls/masks.json) lists every route):

| Manifest | Blocks at a sync | Blocks to read where a coin was spent |
|---|---|---|
| Shielded, Mainnet | 3 (44,544 bytes) | 1 (14,848 bytes) |
| Dust, Mainnet | 5 (74,240 bytes) | none |
| Shielded, 50 million outputs | 76 (1,128,448 bytes) | 23 (341,504 bytes) |

For example, at Mainnet's height 3,605,000 a shielded wallet downloads `3605000/masks/commitments/0/0`, `3605000/masks/paths/0/0`, `3605000/masks/paths/0/1` after the area's prefix, each with its `genesis` parameter; at 50 million outputs a nullifier read downloads 23 blocks, every block of the one nullifier table. At 47,861,761 outputs (`shielded-table-0-ahead.json` in the manifest vectors) table 0 of `commitments` holds records in 20 blocks and tables 1 and 2 in 19; a wallet downloads 20 of each, 60 in all.

## Test vectors

In `test/private-sync/vectors/calls/`, served by the small test profile `tiny`, whose masks are 20 bytes a block:

| Exchange | Shows |
|---|---|
| [masks.txt](../../../test/private-sync/vectors/calls/masks.txt) | TEST PROFILE tiny: one column block's masks (20 bytes under tiny; 14,848 under ipir-sp-1), whole (200), with no ETag. |
| [masks-range.txt](../../../test/private-sync/vectors/calls/masks-range.txt) | TEST PROFILE tiny: bytes 4 to 11 of the same block's masks, by Range (206). |
