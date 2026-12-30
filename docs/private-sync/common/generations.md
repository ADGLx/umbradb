# Generations

How a sync module (`mod-shielded`, `mod-dust`) publishes what it serves: a generation at every height, each described
by its manifest. The server's side is `src/private-sync/tables/module/`.

## A height per block

A generation is everything a module serves at one height: its manifest ([manifest.md](manifest.md)), each public
file's bytes at that height ([public-files.md](public-files.md)), and each table's state at that height
([calls.md](calls.md), [masks.md](masks.md)). The module publishes one at every height of the chain once it has
started, in order, after the height's block is stored. A generation is published whole: a request is answered from
one generation, never from parts of two. A file read with the `etag` of a manifest returns that state's bytes or
`412`; a call at a manifest's height is answered with that height's tables or refused `410 height-gone`.

## The routes

| Route | Answers |
|---|---|
| `GET /<area>/manifest` | The latest manifest, its canonical bytes as `application/json`, with their SHA-256 as `ETag` |
| `GET /<area>/<height>/manifest` | The manifest of a height of the window, its bytes as they were published |
| `GET /<area>/file/<name>` | A file of the latest manifest, whole or by `Range`, at most 8 MiB an answer, its `ETag` the manifest's `etag` ([public-files.md](public-files.md#the-etag)); for `mod-dust` also `spends-chunks`, the spend file's index, served with `spends`: no manifest names its tag, its `ETag` is its own `etag`, and it is read with no `If-Match` |
| `GET /<area>/<height>/file/<name>` | A file as it was published at a height of the window, whole or by `Range`, at most 8 MiB an answer, with that height's size and `ETag`; `spends` and `generation-paths` only while their bytes are still that height's, `410 file-changed` after ([public-files.md](public-files.md#every-file-at-one-height)) |
| `POST /<area>/<height>/query/<name>` | A call to a name's tables ([calls.md](calls.md)) |
| `GET /<area>/<height>/masks/<name>/<table>/<block>` | A column block's masks ([masks.md](masks.md)) |

- **Before the module has started** every route answers `503 not-ready` ([refusals.md](refusals.md)). A module
  starts once the indexer is within a distance of the chain's head (100 heights by default): a server that is still
  syncing the chain serves nothing yet. `mod-dust` also serves nothing before its ledger era, on a chain still in
  ledger 8 ([../dust/era.md](../dust/era.md)).
- **The height after the latest** is waited for on the four routes that name a height: such a request may take up to the
  server's limit, 10 seconds by default, to answer ([refusals.md](refusals.md#the-next-height)).
- **A height's manifest** is refused as a call at that height is: `height-gone` below the window, `height-ahead`
  above the latest, `chain-changed` when the request's optional `genesis` parameter names another chain (send it once
  the wallet holds files), and for `mod-dust` `era-changed`.
- **A file** is answered at most 8 MiB at a time (`FILE_READ_BYTES`): a wider range is answered `206` with its first
  8 MiB and the `Content-Range` of what is sent. A wallet reads an append-only file's tail with no `If-Match`; with
  `If-Match`, a file that moved on is `412` ([public-files.md](public-files.md#reading-a-files-tail)).
- **A name not in the latest manifest** answers `404` in the core's envelope on its file, query and masks routes.

## Which names a manifest holds

A name is in the manifest when the submodules that give it run: its file's and, for a name with a table, its table's
(`commitments`: the file of `mod-shielded-commitments`, the table of `mod-shielded-outputs`), and when every name it
depends on is in it: a group table needs the name its tree's size comes from (`paths` needs `commitments`,
`generation-paths` needs `first-coins`), and `date-map` needs both of its columns (`commitments` and `nullifiers`;
`spends` and `first-coins`). `first-coins` and `first-coins-changes` are in it together or not at all: the map's
records change in place, and the change log is how a returning wallet learns of it.

- A name absent from a manifest is not served: its routes answer `404`. A submodule that is not installed, failed
  at its start, or failed at a block leaves the manifest with the names that depend on it, from that height until the
  server restarts (for `mod-dust`, or until a new ledger era starts: [../dust/era.md](../dust/era.md)).
- A name whose table the server stopped serving keeps its file: its entry has its file's fields only, and its query
  and masks routes answer `404` ([manifest.md](manifest.md), "Names").
- A module with no submodule publishes a manifest with no name at every height.

## The window

A manifest's `oldestHeight` is the oldest height its tables answer: the window runs from it to `height`. It holds the
heights published since the server started, up to the last 20: the latest and the 19 before it ([window.md](window.md)).
A manifest's bytes are fixed when it is published: the manifest of an earlier height of the window keeps the
`oldestHeight` it was published with.

- **Every height of the window is served as it was**: its manifest at `GET /<area>/<height>/manifest`, and a call or
  a block's masks at that height answered by the tables as they were then, with that height's `tables`, `rows` and
  `cols`. A wallet builds each call from the manifest of the height it names: across a rebuild or a split two heights'
  calls can have one length, and the server cannot tell them apart ([window.md](window.md)). The files are served at
  the latest height only ([window.md](window.md#files-at-an-earlier-height)).
- A height that left the window, or one from before the server's start, is `410 height-gone` on every route that
  names it, with the latest height and its manifest's route in the body.
- A restart starts the window again at the height the module starts at: a height from before the restart is
  `410 height-gone`.
- A name that leaves the manifest at a height (its submodule dropped) stays in the manifests of the earlier heights
  of the window, and is answered at those heights until they leave.

## What a wallet reads

- **At a first sync**: the latest manifest; the date map, if it knows its date ([date-map.md](date-map.md)); each
  file it keeps from the start, or from its date's pointer, by range ([public-files.md](public-files.md)); the masks
  of the names it queries ([masks.md](masks.md)); then its calls at the manifest's height.
- **At a return**: the latest manifest, then what changed since its copy (`changesSince`,
  [manifest.md](manifest.md), "What changed since the wallet's copy"): each file from the entries it holds, and the
  masks of the blocks that changed.
- **Interrupted** in a download (`412`, or `410` for a call): it reads the latest manifest again and goes on from
  what it holds.

## Two servers

Two servers fed the same chain serve the same files and date map, byte for byte, at every height both publish: the
files follow from the chain alone. With the same modules and the same `chunks` setting they serve the same tables too:
`tables`, `rows` and `cols` follow from the records and the chunk ([table-layout.md](table-layout.md)), so both change
them at the same height, and their masks and answers are the same bytes. Their manifests at a height differ in two
fields at most: `oldestHeight` (each window starts where its server started) and `changed` (a server gives the height
it started at for a block that no chain block has changed since: a wallet then reads that block's masks once more).

So a wallet may read the manifest from one and send its calls to the other, as it does through one address with several
servers behind it. A server one block behind the other answers at the next height once it serves it. A height it does
not hold is refused as with one server: `height-ahead` when it is further behind, `height-gone` when it started after
it. A wallet that changes to a server with another `chunks` setting keeps its files and downloads the new server's
masks where the shapes differ.
