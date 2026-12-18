# Private sync: the client documents

How to build a wallet client of UmbraDB's private sync from these documents and the test vectors alone, on Android,
iOS or the Web (a page on another origin than the server's:
[reaching-a-server.md](reaching-a-server.md#from-a-web-page-on-another-origin)), without reading UmbraDB's code.

## What private sync is

- **Two sync modules**, each a module of UmbraDB with its own routes: `mod-shielded` serves what a wallet needs to
  find, check and spend its shielded tokens, `mod-dust` the same for its Dust. A wallet uses either one, or both,
  each at its own height.
- **Public files** that every wallet downloads whole or by byte range, the same bytes for every wallet, and scans on
  its own device: the commitments file and the nullifier file (shielded); the Dust spend file and the first-coins
  map with its change log (Dust); the group roots of the three Merkle trees; a date map for each module.
- **Records read by PIR** (IPIR+SP, a private information retrieval scheme): an output's coin, where a nullifier was
  spent, a group of 256 Merkle leaves, a first coin's record. A wallet sends a padded call of requests; the server
  answers it from a whole table and learns which name and height the wallet read, never which record.
- **A manifest per module and height**, which holds what a wallet cannot compute; every place and size follows from
  it by the rules of the common documents.
- **What a client needs**, in three parts: the scan of the commitments file, the one heavy step, on the device's GPU
  ([shielded/scan.md](shielded/scan.md), with the secret it takes from the ledger's keys and Poseidon's every
  constant, its vectors in [`test/private-sync/vectors/poseidon/`](../../test/private-sync/vectors/poseidon/)); the
  Dust walk on the CPU ([dust/spend-file.md](dust/spend-file.md));
  and the IPIR+SP client, which builds a request and decodes an answer ([ipir-sp/README.md](ipir-sp/README.md)).

## Reading order

1. [reaching-a-server.md](reaching-a-server.md): the base URL, the routes from a web page on another origin, the first
   requests, the genesis check, and how to run a server of one's own.
2. [common/README.md](common/README.md): what both modules share: binary routes, public files, the manifest and its
   rules, generations and the window, refusals, table layout, masks, calls, the date map, the topic, Merkle paths and
   the ledger parameters.
3. [ipir-sp/README.md](ipir-sp/README.md): the IPIR+SP scheme a wallet reads records with: the setup identifier, the
   request, the answer and the masks, and the WebAssembly client; then, marked as the server's side, what the server
   does.
4. [shielded/README.md](shielded/README.md): shielded sync: the output ciphertext, the commitments file and its scan,
   the read record, the nullifier file and record, the path, and the topic's names.
5. [dust/README.md](dust/README.md): Dust sync: the era, the manifest's Dust fields, the stored events, the spend file,
   the first coins, the commitment path, the generation path, and the topic's names.
6. [what-is-authenticated.md](what-is-authenticated.md): for each kind of record, what checks it, what it leaves
   unshown, and what a wallet cannot detect.
7. [The test vectors](../../test/private-sync/vectors/README.md): every vector folder, the document that describes
   it, the tests that read it, and how it is written.

## By task

Each step links the section that defines it; no format is defined here. "Shielded" and "Dust" are the two modules: a
wallet that uses both does each part.

### 1. A wallet just created

1. Read the latest manifest of each module ([common/generations.md](common/generations.md#the-routes)) and check its
   `genesis` ([reaching-a-server.md](reaching-a-server.md#the-genesis-check)).
2. Read the date map and take today's pointer, after the step back a wallet draws at each first sync
   ([common/date-map.md](common/date-map.md#the-pointer-of-a-day),
   [common/manifest.md](common/manifest.md#deriving-the-rest)). For Dust, the later of that pointer and the era's start
   ([dust/era.md](dust/era.md#what-starts-at-the-eras-first-block)).
3. Shielded: download `commitments` and `nullifiers` from the pointer
   ([shielded/commitments-file.md](shielded/commitments-file.md#reading-it),
   [shielded/nullifier-file.md](shielded/nullifier-file.md#reading-it)) and scan the commitments
   ([shielded/scan.md](shielded/scan.md)). Dust: download `spends` and `first-coins` from the pointer
   ([dust/spend-file.md](dust/spend-file.md#reading-it), [dust/first-coins.md](dust/first-coins.md#the-map)).
4. Download the masks of every name it queries at a sync, and of the shielded `paths`, which it reads at a time of its
   own ([common/masks.md](common/masks.md#which-blocks-a-wallet-downloads)).
5. With nothing to read, send one full call to each name it queries (full calls are recommended at a sync), or, with
   short calls, none, which the server sees ([common/calls.md](common/calls.md#how-many-calls-and-the-dummies)).
6. Subscribe to both topics to stay current ([common/generations-topic.md](common/generations-topic.md#subscribing)).

### 2. A wallet with a known start date

1. As task 1, with the pointer of the wallet's date ([common/date-map.md](common/date-map.md#the-pointer-of-a-day)): a
   date before the era starts Dust at the era; a date in the future takes the newest pointer.
2. Shielded: for every match of the scan, read its record by PIR and settle it
   ([shielded/read-record.md](shielded/read-record.md#reading-the-records-of-its-matches),
   [shielded/read-record.md](shielded/read-record.md#rebuilding-the-elements-and-decrypting-the-coin)); every match is
   a candidate ([common/manifest.md](common/manifest.md#every-match-is-a-candidate)). Tell its spends from the
   nullifier file ([shielded/nullifier-file.md](shielded/nullifier-file.md#telling-a-spend)).
3. Dust: for every match of the first-coins map, read its record by PIR and settle it
   ([dust/first-coins.md](dust/first-coins.md#reading-records),
   [dust/first-coins.md](dust/first-coins.md#settling-a-candidate-the-coins-commitment)); walk each chain through the
   spend file with no call, keeping every coin the walk reaches
   ([dust/spend-file.md](dust/spend-file.md#following-a-chain-through-the-file)), and settle where each chain ends by
   reading those coins' groups in the sync's one padded call to `paths`
   ([dust/commitment-path.md](dust/commitment-path.md#the-check-of-a-chains-last-coin)).
4. Dust: in the same step and at the same height, read the groups of the generation leaves of the Dust it may spend in
   one padded call to `generation-paths`, at every sync, whether or not it will pay a fee
   ([dust/generation-path.md](dust/generation-path.md#reading-a-group-and-checking-the-wallets-slot)).

### 3. An old wallet with no start date

As task 2 from the first pointer: every file from entry 0, Dust from the era's first block
([common/date-map.md](common/date-map.md#the-pointer-of-a-day)).

### 4. A spend

1. Shielded: the coin's path, assembled against a root the ledger still accepts from its group, read by PIR, and the
   public group roots ([shielded/path.md](shielded/path.md#reading-the-coins-group),
   [common/merkle-path.md](common/merkle-path.md#assembling-a-path)). Recommended: the root of the wallet's most recent
   sync, and the group as read once it was full, so no call is made for the spend; a read made for the spend shows the
   server the spend that follows ([shielded/path.md](shielded/path.md#the-root-a-spend-states),
   [shielded/path.md](shielded/path.md#when-a-wallet-reads-its-group)).
2. The fee in Dust: both Dust paths from one height of `mod-dust`, assembled from the groups the last sync read in its
   calls to `paths` and `generation-paths` (recommended: no read is made for a fee), and a declared time at which that
   height's roots are in force ([dust/commitment-path.md](dust/commitment-path.md#paying-a-fee-with-the-path),
   [dust/generation-path.md](dust/generation-path.md#assembling-the-path)).
3. The fee prices: recommended, those read at the last sync, with a margin for the blocks since; a read made right
   before the transaction is built shows the server that a transaction follows
   ([common/parameters.md](common/parameters.md#how-the-fee-prices-price-a-transaction)).

### 5. A path's refresh

1. How long each path stays valid ([common/parameters.md](common/parameters.md#what-shieldedrootttl-and-globalttl-mean-for-a-path),
   [dust/manifest-fields.md](dust/manifest-fields.md)).
2. Assemble it at a newer height. A shielded path against any root still accepted, from the public group roots and
   the record of its coin's group held since a read made when the group was full, with no call; a group still filling
   at its last read is read on the wallet's own schedule (recommended). A Dust path from the groups its sync's own
   calls read ([shielded/path.md](shielded/path.md#the-root-a-spend-states),
   [dust/commitment-path.md](dust/commitment-path.md#refreshing),
   [dust/generation-path.md](dust/generation-path.md#what-a-returning-wallet-downloads-again),
   [common/merkle-path.md](common/merkle-path.md#refreshing-a-path)).

### 6. Real time

1. Subscribe to `shielded.generations` and `dust.generations`
   ([common/generations-topic.md](common/generations-topic.md#subscribing)).
2. Apply each message: the names it carries are [shielded/generations-topic.md](shielded/generations-topic.md) and
   [dust/generations-topic.md](dust/generations-topic.md); after a gap, catch up through the routes
   ([common/generations-topic.md](common/generations-topic.md#what-a-wallet-does)).

### 7. A return after minutes

1. Read the latest manifest and work out what changed since the wallet's copy
   ([common/manifest.md](common/manifest.md#what-changed-since-the-wallets-copy)): the files from the count it holds
   ([common/public-files.md](common/public-files.md#what-a-returning-wallet-downloads)), the masks of the blocks that
   changed, and the first-coins change log ([dust/first-coins.md](dust/first-coins.md#the-change-log)).
2. A call at a height that left the window gets `410 height-gone`: read the manifest its body names and ask again
   ([common/window.md](common/window.md#what-a-wallet-does-when-its-height-has-left),
   [common/refusals.md](common/refusals.md#what-a-client-does)).

## Generated pages

Five pages are written from the code and the vectors by three scripts, and a test fails when a committed page
differs. Change the script and run it; never edit the page:

| Page | Script |
|---|---|
| [common/manifest.md](common/manifest.md) | `node --import tsx scripts/private-sync/manifest-document.ts` |
| [common/table-layout.md](common/table-layout.md) | `node --import tsx scripts/private-sync/table-layout-document.ts` |
| [common/calls.md](common/calls.md), [common/masks.md](common/masks.md), [common/refusals.md](common/refusals.md) | `node --import tsx scripts/private-sync/calls-documents.ts` |

The vectors' list and its page are written the same way: `node --import tsx scripts/private-sync/vectors-bundle.ts`
([the test vectors](../../test/private-sync/vectors/README.md)).

## Open items

- **Decoding.** The checks certify a decoding failure below 2^-128 for the eleven recorded tables, and the worst-case
  screen bounds the query's part of the noise for any cells; the tables a server serves change at every block and
  rely on the recorded margin. An analysed form of a block's compile is open
  ([ipir-sp/setup-identifier.md](ipir-sp/setup-identifier.md#privacy)).
- **The setup's review.** An independent cryptographic review of the setup without the column count, and the same
  question put to upstream's maintainers, are open: until both answer, the setup is UmbraDB's assumption
  ([ipir-sp/setup-identifier.md](ipir-sp/setup-identifier.md#privacy)).
- **A decoded answer is not authenticated**: a wallet checks every record it decodes
  ([what-is-authenticated.md](what-is-authenticated.md)).
- **No official server** is run: a client developer deploys UmbraDB with both sync modules
  ([reaching-a-server.md](reaching-a-server.md#a-server-of-ones-own)). No vector is of a wallet on a public network:
  checking one would need its secret keys.
- **The measurement suite** of the server is not built yet; no page cites its results.

## Glossary

One word for each thing, spelt as the code spells it. The words in the last column are not used for it in these
documents.

| Term | Spelt in the code | What it is | Not used for it |
|---|---|---|---|
| name | `commitments`, `paths`, … (`MANIFEST_NAMES`) | A file and its table sharing one index, a key of the manifest | "dataset", "resource" |
| entry | `file/<name>`, `<height>/file/<name>`; `fileBytes`, `entries` | One element of a public file; entry i of a name belongs with its record of key i | "file record", "blob" |
| record | `query/<name>`; `tableBytes` | One element of a table, read by PIR at its key | "record set" |
| table | `tables`, `rows`, `cols` | An IPIR+SP table of `rows` × `cols` 16-bit cells; a name has one or more | "sub-table", "shard", "partition" |
| column block | `ring` columns; `<block>` of the masks route | 2,048 columns of a table, compiled and published as a unit | "column chunk", "column group", "segment" |
| masks | `GET …/<height>/masks/<name>/<table>/<block>`; the client's masks file `RNP3` | A column block's two published masks, which a wallet needs to decode | "mask set", "mask table" |
| request | `RNQ3`, `requestBytes` | The encrypted selection of one row of one table | "PIR query" |
| call | `POST …/<height>/query/<name>`; `planCalls` | The requests a wallet sends to a name at once, full (padded) or short | "batch", "query batch", "request batch", "bulk" |
| answer | `RNR2`, `answerBytes` | What the server sends back for one request: one coefficient a column | "reply" |
| height | `height`, `oldestHeight` | A published state of a module, named by its block's height | "block number", "chain height" |
| window | `oldestHeight` to `height` | The heights a call or a masks read may name: the last 20 published since the server started | "generation window", "time window" |
| manifest | `GET …/manifest`, `GET …/<height>/manifest`; `parseManifest` | A module's JSON at a height: what a wallet cannot compute | "manifest file", "index file" |
| group | ⌊position / 256⌋; `pathOf`, `groupsOf` | 256 positions of a Merkle tree, read as one record | "bucket", "leaf group" |
| group roots | `file/paths`, `file/generation-paths` | The roots of the full groups, also called closed roots in the path pages | "upper roots", "root file" |
| `openRoot` | `openRoot` | The root of the group still filling | "partial root", "open group root" |
| era | `eraFirstHeight` | The heights since the chain's Dust state last started from empty | "fork height" |
| date map | `file/date-map`; `dateStart`, `DateMapWriter` | A start time and one pair of counts a day | "date marks", "date index" |
| pointer | `dateMapPointer` | The two counts before a day's first block: where a wallet starts | "bookmark", "day index" |
| topic | `shielded.generations`, `dust.generations` | A module's WebSocket messages, one per generation published | "subscription", "channel", "feed" |
| candidate | `nullifierMatches`, `firstCoinMatches`, `findSpendPrefix` | An entry whose part of a value matches the wallet's, before it is settled | "hit" |
| the bundle's list | `test/private-sync/vectors/bundle.json` | The list of every vector folder and file, with lengths and digests | "vectors manifest", "bundle manifest" |
