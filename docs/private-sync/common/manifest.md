# The manifest

One JSON document per sync module per height, holding only what a wallet cannot compute. Everything else follows from it by the rules below, which the server and a wallet both run (`src/private-sync/tables/`). A wallet reads it at `GET …/manifest` (the latest height) or `GET …/<height>/manifest` (a height inside the window), and its vectors are in `test/private-sync/vectors/manifest/`.

This document is written by `scripts/private-sync/manifest-document.ts` from the code and the vectors; a test fails when it differs. To change it, change the script and run `node --import tsx scripts/private-sync/manifest-document.ts`. Sizes are in bytes; KB is 10^3 bytes. A range [a, b) holds a but not b.

## The two manifests on Mainnet

At height 3,605,000, about 18 days into the Dust era. Hashes are shortened here; the vector files hold them whole. No file lies behind these examples: the genesis, the block hash and the roots are SHA-256 of labels, and each `etag` is the etag of a file whose bytes are a label (`etags.json` gives each, [public-files.md](public-files.md#the-etag) the etag), so anyone computes it again. The date map's and the change log's counts are illustrative too. The Dust parameters are ledger 9's initial ones.

```jsonc
// GET manifest of mod-shielded
{
  "format": 1,
  "genesis": "99c8bab4…",
  "height": 3605000,
  "blockHash": "26c560cc…",
  "blockTime": "2026-11-24T12:00:00Z",
  "oldestHeight": 3604981,
  "globalTtl": 3600,
  "profile": { "name": "ipir-sp-1", "ring": 2048, "cellBytes": 2, "maxRows": 32768, "maxCells": 1073741824, "callRequests": 32 },
  "commitments": { "fileBytes": 36, "tableBytes": 98, "entries": 38053, "tables": 1, "rows": 2048, "cols": 2048, "etag": "10d999f8…" },
  "nullifiers": { "fileBytes": 7, "tableBytes": 33, "entries": 38053, "tables": 1, "rows": 2048, "cols": 2048, "etag": "84e7e6b4…" },
  "paths": { "fileBytes": 32, "tableBytes": 8192, "tables": 1, "rows": 2048, "cols": 4096, "root": "b0397771…", "openRoot": "2d574b78…", "etag": "383c4c7e…" },
  "date-map": { "entries": 250, "etag": "03194916…" }
}
```

```jsonc
// GET manifest of mod-dust
{
  "format": 1,
  "genesis": "99c8bab4…",
  "height": 3605000,
  "blockHash": "26c560cc…",
  "blockTime": "2026-11-24T12:00:00Z",
  "oldestHeight": 3604981,
  "globalTtl": 3600,
  "eraFirstHeight": 3346139,
  "parameters": { "nightDustRatio": "5000000000", "generationDecayRate": "8267", "dustGracePeriodSeconds": "10800" },
  "profile": { "name": "ipir-sp-1", "ring": 2048, "cellBytes": 2, "maxRows": 32768, "maxCells": 1073741824, "callRequests": 32 },
  "spends": { "chunkEntries": 4096, "entries": 923157, "etag": "335bbfe7…" },
  "paths": { "fileBytes": 32, "tableBytes": 8192, "leaves": 933567, "tables": 1, "rows": 10240, "cols": 4096, "root": "4257ee9c…", "openRoot": "3c36b85b…", "etag": "490e8aa8…" },
  "first-coins": { "fileBytes": 4, "tableBytes": 64, "entries": 10410, "tables": 1, "rows": 2048, "cols": 2048, "changed": [[3604998]], "etag": "25b2fd87…" },
  "first-coins-changes": { "fileBytes": 8, "entries": 1240, "etag": "ac7cf74a…" },
  "generation-paths": { "fileBytes": 32, "tableBytes": 8192, "tables": 1, "rows": 2048, "cols": 4096, "root": "38da37cf…", "openRoot": "a121d062…", "changed": [[3604998, 3604998]], "etag": "e0c873fe…" },
  "date-map": { "entries": 19, "etag": "be20e7de…" }
}
```

- `cols` is the columns served. The Dust `paths` table is allocated 10,240 × 16,384 (its 3,647 groups are below the first multiple of its chunk, 38,000; at most 8 column blocks wide), and 4,096 columns hold its groups: the server answers only those, and a wallet decodes an answer by `cols`, so the manifest gives 4,096. A reader accepts a `cols` larger than the records need, never a smaller one, nor a group table wider than 16,384 columns.
- On Mainnet a manifest is about 1.5 KB (these: 1,120 and 1,713 bytes); as the chain grows only `changed` grows, by one height a served block.

## Fields

| Field | Holds |
|---|---|
| `format` | The manifest format's version, 1. It also fixes groups of 256 leaves, the record layouts and the date map's format |
| `genesis` | The genesis hash. A wallet drops its files when it changes |
| `height`, `blockHash`, `blockTime` | The height served, its block's hash and time |
| `oldestHeight` | The oldest height a query may name; the window runs to `height` |
| `globalTtl` | `global_ttl` in force at the height, in seconds: how long the ledger keeps past roots. Under ledger 9 a shielded path of this height stays valid that long; a Dust path follows the roots in force at its spend's declared time, at most `dustGracePeriodSeconds` before the spend's block |
| `eraFirstHeight` (Dust) | The first height of the ledger era served; a new one drops the Dust files |
| `parameters` (Dust) | The Dust parameters in force at the height, as decimal strings |
| `profile` | The IPIR+SP profile: its `name`, and the values the name fixes that the rules use. A client built for another profile refuses it |
| `<name>.fileBytes` | The size of one entry of `file/<name>`; absent when its entries vary in size or it has no file |
| `<name>.chunkEntries` | Only for the Dust spend file: entries per chunk |
| `<name>.tableBytes` | The size of one record of `query/<name>`; absent when the name has no table, or its table is not served (with `tables`, `rows`, `cols` and `changed`) |
| `<name>.entries` | The entry count, which the file and the table share; absent for the group roots, which follow from their tree's size |
| `<name>.leaves` | Only for the Dust `paths`: the Dust commitment tree's size |
| `<name>.tables` | N: how many balanced tables the name is split into; at most `callRequests`, so that a call has a request for each |
| `<name>.rows`, `<name>.cols` | The shape every table of the name serves at the height: the rows of its allocation, and the columns of the blocks holding records in its fullest table, table 0, which every table serves (a block another table's records have not reached holds zeros). The same on every server with the same chunk for the name (`table-layout.md`, "Capacity, chunks and what changes at a rebuild"). A group table is at most 8 column blocks wide (16,384 columns, 4 groups a row) |
| `<name>.root`, `<name>.openRoot` | For a group table: the tree's root, and the root of the group still filling |
| `<name>.changed` | For a table whose records change in place: per table, per served column block, the last height at which any cell of the block changed, a record appended to it or one changed in place; a block no record has written yet carries the height its unit was first served |
| `<name>.etag` | The file's `etag` at the height, in hex: the SHA-256 of the chain's genesis, the ledger era (`eraFirstHeight`, 0 when absent), the module, the name and the SHA-256 of the file's bytes (`public-files.md`). The file route sends it as `ETag` |

The profile `ipir-sp-1` fixes `ring` 2,048, `cellBytes` 2, `maxRows` 32,768, `maxCells` 1,073,741,824 and `callRequests` 32 (`table-layout.md`).

## Names

Each name is a file and its table sharing one index: entry i of `file/<name>` and the record of key i in `query/<name>` belong together. The manifest's description, as the code holds it:

### `mod-shielded`

| Name | Fields | `file/<name>` holds | Entry bytes | Record bytes | Key | Queried | Count from |
|---|---|---|---|---|---|---|---|
| `commitments` | `fileBytes`, `tableBytes`, `entries`, `tables`, `rows`, `cols`, `etag` | One entry per shielded output, in tree order: the ciphertext's point and 4 bytes of element 0 | 36 | 98 (records) | The tree position | At a sync |  |
| `nullifiers` | `fileBytes`, `tableBytes`, `entries`, `tables`, `rows`, `cols`, `etag` | The first 7 bytes of each shielded nullifier, in chain order | 7 | 33 (records) | The entry's position in `file/nullifiers` | For a wallet's history |  |
| `paths` | `fileBytes`, `tableBytes`, `tables`, `rows`, `cols`, `root`, `openRoot`, `etag` | The root of each full group of 256 commitments of the shielded tree | 32 | 8,192 (groups) | The group, ⌊position / 256⌋ | To spend, at a time of the wallet's own; its masks kept at a sync | `commitments.entries` (tree size) |
| `date-map` | `entries`, `etag` | The date map: a start time and one pair of positions a day | varies | no table |  |  |  |

### `mod-dust`

| Name | Fields | `file/<name>` holds | Entry bytes | Record bytes | Key | Queried | Count from |
|---|---|---|---|---|---|---|---|
| `spends` | `chunkEntries`, `entries`, `etag` | The Dust spend file: compressed chunks of 4,096 entries (its index is `spends-chunks`) | chunks of 4,096 | no table |  |  |  |
| `paths` | `fileBytes`, `tableBytes`, `leaves`, `tables`, `rows`, `cols`, `root`, `openRoot`, `etag` | The root of each full group of 256 commitments of the Dust commitment tree | 32 | 8,192 (groups) | The group, ⌊position / 256⌋ | At a sync | `paths.leaves` (tree size) |
| `first-coins` | `fileBytes`, `tableBytes`, `entries`, `tables`, `rows`, `cols`, `changed`, `etag` | The first-coins map: 4 bytes per first coin (the start of its owner's Dust public key) | 4 | 64 (records) | The map index (the generation index) | At a sync |  |
| `first-coins-changes` | `fileBytes`, `entries`, `etag` | The first-coins change log: each first-coin record changed in place, its index and new spent time | 8 | no table |  |  |  |
| `generation-paths` | `fileBytes`, `tableBytes`, `tables`, `rows`, `cols`, `root`, `openRoot`, `changed`, `etag` | The root of each full group of 256 leaves of the generation tree (changed in place) | 32 | 8,192 (groups) | The group of the generation index | At a sync | `first-coins.entries` (tree size) |
| `date-map` | `entries`, `etag` | The date map: a start time and one pair of positions a day | varies | no table |  |  |  |

- Names carrying `changed`: `mod-dust` `first-coins` and `mod-dust` `generation-paths`, whose records change in place. Every other table only appends records. `changed` counts an appended record as a change of its block, so a block that only gained records has the height of the last one, and a wallet reads it again by `changed` alone.
- `nullifiers` holds each nullifier's first 7 bytes, one entry per nullifier in chain order. A wallet compares them with each of its coins' nullifiers and collects every entry that matches, never only the first (two nullifiers can share their first 7 bytes): a match is taken as a spend, with no PIR read (`nullifierMatches`). It reads the file from the count it holds (or its date's pointer) to the end, never single entries.
- The nullifier table says where a coin was spent (its height and transaction), for a wallet that shows its history or must be certain: record i belongs to entry i of the file, so it is a table of records by key, the key being the entry's position. It is not queried at a sync, and the server requires no read of it: recommended, a wallet completes its sync first and reads it on demand, after downloading the masks of every block the route serves of its tables at that height. A call to it shows the server that the wallet holds a coin the file shows spent. It reads the records at all the positions its coin's nullifier matched, cuts each from its row as its 17 cells, 34 bytes (not at `tableBytes`, 33), and keeps the one that completes the nullifier (`settleNullifier`). Cells that are no record (their byte 34 not zero, which only a wrong answer gives: a stale or mixed answer, or masks of another height) count as a record that does not complete the nullifier, and `settleNullifier` gives their position back (`unread`); the wallet sends no call because of it, and its next read of the table, made when it reads anyway, reads every matching position again. It shows the coin unspent only after two reads at different heights in which no record completes the nullifier and none is given back, since one wrong answer can pass for other nullifiers' records; until then the coin stays as the file shows it, spent.
- `spends-chunks` has no entry: its length is ⌈`spends.entries` / 4,096⌉ × 8 bytes at the manifest's height, and the bytes written to it never change, so no field holds its tag. The file route sends its `etag` as `ETag` all the same (`public-files.md`), which no manifest names: a wallet reads its tail with no `If-Match` and checks its length against `spends.entries`; after a new era its `etag` is another, as every file's is.
- A name whose submodule did not start is not in the manifest, and its routes answer 404. A group table needs the name that gives its tree's size: a manifest with `paths` and no `commitments`, or `generation-paths` and no `first-coins`, is refused.
- A name whose table the server stopped serving keeps its file: its entry holds its file's fields only, and `tableBytes`, `tables`, `rows`, `cols`, `changed` are absent together (a manifest with some of them and not the others is refused). Its file is served as before; its query and masks routes answer 404, and a wallet lists no mask of it. A server stops serving a table when no layout of the tables a call takes holds its records (`table-layout.md`); a wallet keeps reading the file, and reads the table again when a later manifest holds its fields, downloading its masks then as for a table it never had.

## Every match is a candidate

Four public files carry part of a value, which a wallet compares with values of its own. In each, a match is a candidate, never a proof: another value can share those bytes, and a server can write an entry that matches.

| File | An entry holds | Compared with | A match by chance | Settled by | Its page |
|---|---|---|---|---|---|
| `mod-shielded` `commitments` | 4 bytes of an output's element 0 | The wallet's first pad for the entry's point | About once in 2^32 an entry and value | The output's read record: the coin decrypted, its commitment recomputed | [scan.md](../shielded/scan.md) |
| `mod-shielded` `nullifiers` | A nullifier's first 7 bytes | Each of the wallet's coins' nullifiers | About once in 2^56 an entry and value | A match is taken as a spend; the nullifier record at each matching position settles it (`nullifierMatches`, `settleNullifier`) | [nullifier-file.md](../shielded/nullifier-file.md) |
| `mod-dust` `spends` | A spent coin's nullifier's first 4 bytes | The nullifier of the coin a chain is at | About once in 2^32 an entry and value | The check of every coin the walk reaches, in the sync's one call to `paths` (`findSpendPrefix`) | [spend-file.md](../dust/spend-file.md) |
| `mod-dust` `first-coins` | The owner's Dust public key's first 4 bytes | Each of the wallet's Dust keys | About once in 2^32 an entry and value | The first coin's record: its commitment computed and found in `paths` (`firstCoinMatches`) | [first-coins.md](../dust/first-coins.md) |

- A wallet collects **every** matching entry of the range it reads, never only the first, and settles each with the full data. A match that does not settle is another's entry and is dropped. For a nullifier, a position whose cells are no record is given back by `settleNullifier`, and the coin stays as the file shows it, spent, with no call of its own; it is shown unspent only after two reads at different heights in which no record settles and none is given back, the second a read the wallet makes anyway.
- Where a walk goes on from a match (a Dust chain through `spends`), each matching entry is a branch, and the branch the check confirms is kept.

## The canonical form

The writer is canonical for given values: one set of values has one writing, in whatever order they come. Two servers at one height with the same names and chunks serve the same files and the same shapes, whenever each was started (`table-layout.md`, "Capacity, chunks and what changes at a rebuild"), and their manifests differ in two fields at most: `oldestHeight`, since each window starts where its server did, and `changed`, where a server gives the height it started at for a block no chain block has changed since. A wallet may read the manifest of one and send its calls to the other. Servers with other chunks have other shapes: a wallet that changes between them keeps its files, reads the new server's manifest, and downloads that server's masks again for every name whose `rows` or `tables` differ from its copy's; a call built for the other server's shape is refused with `400`.

The writer:

- orders the keys: the top level as `format`, `genesis`, `height`, `blockHash`, `blockTime`, `oldestHeight`, `globalTtl`, `eraFirstHeight`, `parameters`, `profile`; then the names in the module's order (`commitments`, `nullifiers`, `paths`, `date-map`; `spends`, `paths`, `first-coins`, `first-coins-changes`, `generation-paths`, `date-map`); in each name `fileBytes`, `chunkEntries`, `tableBytes`, `entries`, `leaves`, `tables`, `rows`, `cols`, `root`, `openRoot`, `changed`, `etag`; in `profile` `name, ring, cellBytes, maxRows, maxCells, callRequests`; in `parameters` `nightDustRatio, generationDecayRate, dustGracePeriodSeconds`;
- writes compact JSON: no space or newline outside strings, and no final newline;
- writes counts as JSON integers (each below 2^53), hashes, roots and etags as 64 lower-case hex digits without `0x`, `blockTime` as `YYYY-MM-DDTHH:MM:SSZ` in whole seconds, and the Dust parameters as decimal strings (they are 64-bit);
- leaves out a field that does not apply to a name, and a name that is absent: never `null`.

A reader accepts any JSON whitespace and key order; only the values count. It refuses a text with a key written twice in one object: JSON parsers differ on which of the two values it holds (the first, the last, or neither), so such a text would mean different things to different clients. The vector manifests are written in the canonical form, so a server's writer can be checked byte for byte against them.

## What a client refuses

A client checks a manifest before it uses it, and refuses it whole. It refuses:

- an unknown format (`format`);
- another profile (`profile.name`);
- a profile value other than the name's (`profile.callRequests`);
- a field the name must not have (`paths`);
- a Dust field in a shielded manifest (`eraFirstHeight`);
- an unknown name (`nullifiers`);
- a missing field (`first-coins.changed`);
- a non-integer count (`commitments.entries`);
- a count written as a string (`height`);
- a file entry size other than the format's (`commitments.fileBytes`);
- a hash with upper-case digits (`blockHash`);
- a time with fractions of a second (`blockTime`);
- a Dust parameter past 64 bits (`parameters.nightDustRatio`);
- oldestHeight above height (`oldestHeight`);
- eraFirstHeight above height (`eraFirstHeight`);
- cols not a multiple of the ring (`commitments`);
- rows above maxRows (`commitments`);
- rows × cols above maxCells (`commitments`);
- columns too few for the records (`commitments.cols`);
- a group table's columns not whole units of two blocks (`paths.cols`);
- a group table wider than 8 column blocks (`paths.cols`);
- more nullifiers than the columns hold (`nullifiers.cols`);
- a nullifier file entry size other than the format's (`nullifiers.fileBytes`);
- a nullifier record size other than the format's (`nullifiers.tableBytes`);
- the second part of the nullifier file, a name the format no longer has (`nullifiers-next`);
- `changed` with a list per table missing (`first-coins.changed`);
- `changed` with a height per block missing (`generation-paths.changed`);
- `changed` above the height (`first-coins.changed`);
- a group table whose tree size is absent (`paths`);
- more tables than a call has requests (`commitments.tables`);
- a file longer than 2^53 − 1 bytes (`first-coins-changes`);
- a key written twice (`height`).

`test/private-sync/vectors/manifest/refusals.json` holds each as a manifest.

**A format or profile it does not know.** The client stops syncing that module and reports that it needs an update. It does not guess: another `format` may lay out files and records differently, and another profile builds requests the client cannot decode. It keeps the files it holds; the updated client reads the new manifest and works out what changed.

## Deriving the rest

`ring`, `cellBytes` and the other limits are the profile's; 256 is the group size `format` fixes. The table layout's own rules (the shape rule, balanced tables, capacity) are in `table-layout.md`; this table is what a wallet computes from a manifest. Each function is exported by `src/private-sync/tables/`; the last column is its value on the Mainnet manifests (the 50-million one where it says so).

| What | Rule | Function | On Mainnet |
|---|---|---|---|
| Cells per record, E | ⌈`tableBytes` / `cellBytes`⌉ | `tablesOf(…).geometry` | `commitments`: 49; `paths`: 4,096 |
| Blocks per record, S | ⌈E / `ring`⌉ | `tablesOf(…).geometry` | `commitments`: 1; `paths`: 2 |
| Records per row of a block | ⌊`ring` / E⌋ when S = 1; one per S blocks otherwise | `tablesOf(…).geometry` | `commitments`: 41 |
| Records per block, P | `rows` × records per row (per unit of S blocks) | `tablesOf(…).recordsPerBlock` | `commitments`: 83,968; `paths`: 2,048 |
| Tree size | Shielded: `commitments.entries`. Dust commitments: `paths.leaves`. Generations: `first-coins.entries` | `treeSize` | 38,053; 933,567; 10,410 |
| Records of a name | `entries`; for a group table ⌈tree size / 256⌉ groups | `tablesOf(…).records` | `commitments`: 38,053; `nullifiers`: 38,053; `paths`: 149 |
| Key of a record | `commitments`: the tree position. `paths`, `generation-paths`: the group, ⌊position / 256⌋. `first-coins`: the map index. `nullifiers`: the entry's position in `file/nullifiers` | `placeKey`, `pathOf` | Position 30,000: group 117 |
| Its table k, its index l | k = key mod N; l = ⌊key / N⌋ | `placeKey` | Position 30,000: k 0, l 30,000 |
| Its unit b, row and slot | b = ⌊l / P⌋; r = l mod P; row = ⌊r / records per row⌋; slot = r mod records per row | `placeKey` | Position 30,000: unit 0, row 731, slot 29 |
| Its columns and blocks | From b × S × `ring` + slot × E, E of them; blocks b × S to b × S + S − 1 | `placeKey` | Position 30,000: columns 1,421 to 1,469 |
| A nullifier's entry | Its first 7 bytes: entry i of `file/nullifiers` for the i-th nullifier in chain order. Two nullifiers can share them, so a wallet collects every entry its coin's nullifier matches, never only the first | `nullifierEntry`, `entryRange`, `nullifierMatches` | Entry 38,052: bytes [266,364, 266,371) |
| A nullifier's record | 33 bytes: bytes 7 to 31 of the nullifier, then the height it was spent at and the transaction's index in that block, each u32 little-endian. Record i is the record of key i. A wallet reads the records at every position its coin's nullifier matched, and takes as its own the one whose first 25 bytes are its nullifier's bytes 7 to 31: its height and transaction are where the coin was spent. A record whose bytes differ is another nullifier's with the same first 7 bytes, or cells of a wrong answer; the coin is shown unspent only after two reads at different heights complete nothing. Its cells hold 34 bytes, the last zero (the unused half of the last cell): `readNullifierRecord` takes the 33 bytes or the 34, and refuses a last byte that is not zero | `nullifierRecord`, `readNullifierRecord`, `settleNullifier`, `placeKey` | E = 17, 120 a row of a block; record 38,052: row 317, slot 12, columns 204 to 220 |
| Records in table k | ⌈(records − k) / N⌉ | `recordsIn` | 50 million, N = 3: 16,666,667, 16,666,667, 16,666,666 |
| Blocks holding records in table k | ⌈records in table k / P⌉ × S, at most `cols` / `ring`. Table 0's are the blocks every table serves | `blocksHolding` | `commitments` at 47,861,761 outputs: 20, 19, 19 |
| Masks a wallet downloads | Every block the route serves, 0 to `cols` / `ring` − 1, in every table of every name holding records whose masks it keeps at a sync (every name with a table but `nullifiers`: those it queries at a sync, and the shielded `paths`, read at a time of its own), by `GET …/<height>/masks/<name>/<k>/<b>`: the same blocks in every table, also where a table's records stop a block short of table 0's, since every answer is `cols` wide and a client decodes a table's answers only with the masks of all of them. Never only the blocks its records are in. `nullifiers` is not queried at a sync and none of its masks is kept; a name with no record lists none | `masksToDownload`, `blocksToDownload`, `syncNames` | Shielded: 3 blocks, 44,544 bytes; Dust: 5 blocks; `commitments` at 47,861,761 outputs: 60, 20 of each table |
| Masks of a nullifier read | Every block the route serves of every nullifier table at the height read, downloaded when the wallet reads where a coin was spent; never only the block of its record. None is kept after the read: the next read downloads them again at its own height | `nullifierReadMasks` | 1 block; at 50 million, 23 |
| Requests per table in a call | ⌈`callRequests` / N⌉ | `callOf` | N = 1: 32; N = 3: 11 |
| Setup of table k | The profile, `rows`, a seed and a snapshot of 32 zero bytes each (the setup without the column count); the identifier is the IPIR+SP library's | `setupInputs` | `commitments`: rows 2,048 |
| A leaf's block in its group's record | Leaves 0 to 127 of a group are in its record's first block, 128 to 255 in its second (`ring` × `cellBytes` / 32 = 128 leaves a block). A read takes both blocks' masks: the lower path needs every leaf | `pathOf`, `leavesPerBlock` | Position 30,000: offset 48, block 0; position 38,052: block 1 |
| Blocks that new leaves change | Leaves [a, b) of a group table's tree: per table, for each group holding some of them, only the half or halves they fall in | `blocksOfLeaves` | Leaves [38,020, 38,053): `paths` 0/1 |
| Groups, and the group-roots file | ⌈tree size / 256⌉ groups in the table; the file holds the full ones, ⌊tree size / 256⌋; the group still filling has its root in `openRoot` | `groupsOf` | Shielded: 149 groups, 148 in the file, group 148 open |
| Entry i of a file | Bytes [i × `fileBytes`, (i + 1) × `fileBytes`) | `entryRange`, `fileEntries`, `fileLength` | `commitments` 30,000: [1,080,000, 1,080,036); the file: 1,369,908 bytes |
| Entry e of the Dust spend file | Chunk k = ⌊e / `chunkEntries`⌋; its start is index entry k, bytes [8k, 8k + 8) of `spends-chunks`; skip e − k × `chunkEntries` entries of it | `spendEntry`, `spendChunks` | 923,157 spends: 226 chunks, 1,557 in the open one, an index of 1,808 bytes; the last entry is chunk 225, index bytes [1,800, 1,808) |
| Where a wallet starts | Download the whole date map; T0 is its first 8 bytes; its date's day d = ⌊(date − T0) / 86,400⌋ kept within 0 and `entries` − 1; j = d − s, at least 0, s being a step back in days the wallet draws (below); pointer j is the sum of the pairs 0 to j; a map with no pair gives positions 0 and 0 | `dateStart` | T0 + 259,207 s is day 3; 2 days back: day 1, positions 52,000 and 610 |
| What changed since the wallet's copy | Below | `changesSince` |  |

**The step back at a first sync.** The first byte a wallet asks of each file tells the server the day it starts from. Started at its date's exact pointer, a wallet would tell the server its date to within a day, and the same date at every first sync. So at every first sync a wallet draws a step back s from a cryptographic source, afresh, and starts s days before its date's day (never before day 0). It draws one s for that sync and uses it for every file of both modules: two independent draws would narrow the date to where both ranges meet. Suggested: a whole number of days from 0 to 30, uniformly; the server then learns the date only to within 31 days, for at most 30 days more of each file to download and scan. `dateStart` takes s and draws nothing itself.

## Worked examples

`test/private-sync/vectors/manifest/examples.json` holds each example's inputs and expected values.

1. **Mainnet, one table: a shielded output at position 30,000** (`shielded-mainnet.json`).
   - The match is `commitments` file bytes [1,080,000, 1,080,036).
   - Its record: E = 49, 41 per row, P = 83,968. Table 0, l = 30,000, block 0, row 731, slot 29: columns 1,421 to 1,469. The request selects row 731 of 2,048; the wallet decodes those 49 columns with block 0's masks.
   - Its path: group 117 (offset 48, so its leaf is in block 0), `paths` record 117: unit 0, row 117, blocks 0 and 1. The upper siblings come from `paths` file entries 0 to 147 and `openRoot` (group 148).
2. **50 million outputs, three tables: the output at position 49,999,999** (`shielded-50-million.json`). One table would need 2,450,000,000 cells; the manifest gives N = 3 at 20,480 × 40,960, 20 blocks each.
   - The match is `commitments` file bytes [1,799,999,964, 1,800,000,000).
   - Its record: k = 1, l = 16,666,666, P = 839,680: block 19, row 17,384, slot 2, columns 39,010 to 39,058 of table 1.
   - The call: 11 requests to each table, 33 in all. Masks: 60 blocks.
   - Its path: group 195,312 is still filling, so its root is `openRoot`, not a file entry. `paths` has 195,313 groups, more than one table of at most 8 blocks holds: N = 2 at 24,576 × 16,384. k = 0, l = 97,656: unit 3, row 23,928, blocks 6 and 7 of table 0.
3. **50 million outputs, one table: where the nullifier at entry 49,999,999 was spent** (`shielded-50-million.json`). Its 7 bytes are `nullifiers` file bytes [349,999,993, 350,000,000), the one entry of the file that matched a coin of the wallet (with more, each is read the same way). `nullifiers` has N = 1 at 18,432 × 47,104.
   - Its record: E = 17, 120 per row, P = 2,211,840. Table 0, l = 49,999,999, block 22, row 11,162, slot 79: columns 46,399 to 46,415; the wallet takes it as its own when its first 25 bytes are its nullifier's bytes 7 to 31.
   - The call: 32 requests to the one table, after the masks of every block of its tables (23). A wallet makes this read to show where its coin was spent, or to be certain of the spend; the file already took the match as a spend.
4. **Dust on Mainnet: a first coin at map index 9,876** (`dust-mainnet.json`).
   - Its `first-coins` record: E = 32, 64 per row, P = 131,072: block 0, row 154, slot 20, columns 640 to 671. It gives the coin's commitment position, say 700,123.
   - The check and its path in one read: commitment group 2,734, slot 219. Dust `paths` serves 10,240 × 4,096 (the rows of its allocation, the columns that hold its 3,647 groups): unit 0, row 2,734, blocks 0 and 1; the commitment is bytes [7,008, 7,040) of the 8 KB record, in its second half (block 1), and the other 255 give its lower siblings.
   - Its generation group 38 is `generation-paths` row 38, blocks 0 and 1, whose masks the wallet downloads again only when `changed` passes its copy.

## What changed since the wallet's copy

A returning wallet holds the manifest it last read. With the one it reads now it works out what to download, from the two manifests alone:

- **Files**: from the count it holds to `entries` (a group-roots file: to the full groups), with `If-Match` the new `etag`. The Dust spend file from the start of the chunk holding its next entry. The date map, whose entries vary in size, whole when its `etag` changed; a returning wallet needs it only to start again from a date.
- **Masks of a table whose records are appended** (`commitments`, both `paths`): per table, the blocks holding the records that changed. For `commitments` those are the new records. For a group table, the halves of the groups holding new leaves (`blocksOfLeaves`): a group's record is two blocks, leaves 0 to 127 in the first and 128 to 255 in the second, so a group already in the copy is read again only in the half or halves that gained leaves. A block that was full and stayed so is not read again.
- **Masks of a table carrying `changed`** (`first-coins`, `generation-paths`): the blocks whose `changed` is above the copy's height, appended records included. For `generation-paths` the group roots of each changed unit u are read again too: entries u × P × N to (u + 1) × P × N − 1, every table's records of that unit, cut at the full groups.
- **Every block new to the wallet**, in every table it keeps masks of: the blocks served now past those served in the copy, from the copy's `cols` / `ring` to `cols` / `ring` − 1 in every table (every block when the copy's name had no record). A record may have written none of them (a table behind table 0 serves its new blocks as zeros, and a new group unit's second half has no leaf until its group passes 128), but a fresh wallet downloads every block served, and so the returning wallet ends with the same masks. A block it held already, written since, is among the blocks above.
- **No masks of `nullifiers`**, whatever changed in it (new nullifiers, a rebuild, a split): the nullifier table is not read at a sync, and a wallet keeps none of its masks between reads. A wallet that shows where a coin was spent downloads them then, every block served at the height it reads (`nullifierReadMasks`), and drops them after the read. A block's masks change when a record is written to it, so masks kept from an earlier read would decode a record of that block wrongly.
- **Every mask of a name** when its `rows`, `tables` or the profile changed: a rebuild or a split moves every record. A new block within the same rows changes nothing else. The same when the copy served more blocks than the manifest: a server never narrows a layout it serves, so the copy is of another layout.
- **Everything** when `genesis` changed (a new chain; its heights start again) or, for Dust, `eraFirstHeight` (a new ledger era): the wallet drops its files and reads every name from the start. A name the copy did not have is read whole; a name gone from the manifest is dropped.

The cases of `test/private-sync/vectors/manifest/changes.json`, each a copy and a new manifest (masks as table/block, at the new height):

| Case | Restart or drop | Files to read | Masks to download |
|---|---|---|---|
| Nothing grew |  | none | none |
| Entries appended within a block; the open group gained leaves |  | `commitments` entries [38,053, 38,060); `nullifiers` entries [38,053, 38,060) | `commitments` 0/0; `paths` 0/1 |
| Entries across a block boundary; a group became full |  | `commitments` entries [83,960, 83,980); `paths` entries [327, 328) | `commitments` 0/0, 0/1; `paths` 0/0, 0/1 |
| A new column block after a full one |  | `commitments` entries [83,968, 83,975) | `commitments` 0/1; `paths` 0/0 |
| A group unit that was full: the next unit read whole |  | `commitments` entries [524,288, 524,300) | `commitments` 0/6; `paths` 0/2, 0/3 |
| Leaves within one half of a group: that half's block |  | `commitments` entries [37,888, 37,900) | `commitments` 0/0; `paths` 0/0 |
| The copy's open group from its first half into its second: both blocks |  | `commitments` entries [38,000, 38,053) | `commitments` 0/0; `paths` 0/0, 0/1 |
| Leaves across groups: the halves of each, joined per block |  | `commitments` entries [37,800, 37,900); `paths` entries [147, 148) | `commitments` 0/0; `paths` 0/0, 0/1 |
| Leaves across units: the last group's half, and the new unit whole |  | `commitments` entries [524,200, 524,300); `paths` entries [2,047, 2,048) | `commitments` 0/6; `paths` 0/1, 0/2, 0/3 |
| Leaves in two group tables: each group's half in its own table |  | `commitments` entries [50,000,000, 50,000,200); `paths` entries [195,312, 195,313) | `commitments` 0/19, 1/19, 2/19; `paths` 0/7, 1/6 |
| `changed` newer on one block |  | `first-coins-changes` entries [1,240, 1,241) | `first-coins` 0/0 |
| A changed generation unit: its masks and its group roots |  | `generation-paths` entries [0, 40) | `generation-paths` 0/0, 0/1 |
| A changed generation unit in two tables: the unit's roots across both |  | `generation-paths` entries [4,096, 7,812) | `generation-paths` 1/2, 1/3 |
| New nullifiers: the file from the count held, no masks at a sync |  | `nullifiers` entries [50,000,000, 50,000,003) | none |
| A split nullifier table: no masks at a sync |  | `nullifiers` entries [38,053, 38,060) | none |
| A rebuild: the rows changed |  | `commitments` entries [100,000, 100,001) | `commitments` 0/0 (rebuilt); `paths` 0/1 |
| A split: the tables changed |  | `commitments` entries [38,053, 38,054) | `commitments` 0/0, 1/0 (rebuilt); `paths` 0/1 |
| A new ledger era | new era: drop every file | `spends` from chunk 0 (index bytes [0, 8)), skipping 0; `first-coins` entries [0, 3); `date-map` whole | `paths` 0/0, 0/1; `first-coins` 0/0; `generation-paths` 0/0, 0/1 |
| A new genesis | new genesis: drop every file | `commitments` entries [0, 5); `nullifiers` entries [0, 2); `date-map` whole | `commitments` 0/0; `paths` 0/0, 0/1 |
| A name appeared |  | `paths` entries [0, 148) | `paths` 0/0, 0/1 (new) |
| A name disappeared | drop `nullifiers` | none | none |
| The spend file and the date map |  | `spends` from chunk 225 (index bytes [1,800, 1,808)), skipping 1,557; `date-map` whole | none |

## Test vectors

In `test/private-sync/vectors/manifest/`; `test/private-sync/tables/manifest-vectors.test.ts` runs them against the server's code, and a client runs the same files against its own.

| File | Holds |
|---|---|
| `shielded-mainnet.json`, `dust-mainnet.json` | The two Mainnet manifests above, in the canonical form |
| `shielded-50-million.json` | A shielded manifest at 50 million outputs: `commitments` in 3 tables, `paths` in 2, `nullifiers` in 1 |
| `shielded-table-0-ahead.json` | The same shapes at 47,861,761 outputs, an earlier height: table 0 of `commitments` holds records in 20 blocks, tables 1 and 2 in 19, and a wallet downloads the masks of all 20 of each. A server with `chunks.commitments` at 2,500,000 publishes it; with the default chunk the rule gives other shapes there |
| `examples.json` | The four worked examples: inputs and expected values |
| `derived.json` | Per manifest and name: file entries and bytes, tables, records and blocks per table, the call, the setup inputs, groups, the masks to download at a sync and for a nullifier read; single entries' bytes, spend-file entries, date-map pointers, nullifier entries and records and what a record read at a position says, the block of a leaf and the blocks new leaves change. Recorded from the library, but the date pointers and the nullifier entries' and records' bytes, written by hand |
| `changes.json` | What changed since a copy: pairs of manifests and what a wallet reads again. Recorded from the library; each case is also checked against a fresh wallet's masks at the new height |
| `refusals.json` | Manifests a client refuses, each with the field at fault |
| `etags.json` | What each `etag` of these manifests stands for: per manifest and name, the label the file's bytes are, their SHA-256 and the etag, with the manifest's genesis, era and module; written with the `etag`s by `write-etags.ts` beside it |
