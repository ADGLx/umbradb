# The window of heights

A sync module answers a query, and serves a block's masks, at any height of its window, not only at the latest. This
document says which heights a wallet may name, what it gets at each, and what it does when its height has left. The
vectors are `test/private-sync/vectors/window/timeline.json`.

## Which heights a call or a masks read may name

- **The heights published since the server started, up to the last 20**: the latest and the 19 before it. In a
  manifest they are `oldestHeight` to `height`. At 6-second blocks the window is about 2 minutes: a wallet 19 blocks
  (114 seconds) late is answered, one 20 blocks (120 seconds) late is not.
- **The window grows from one height after a start.** A server that has just started holds the height it started at;
  after each height it publishes it holds one more, up to 20; then the oldest leaves at each publication. The window is
  never computed backwards: a height before the start is not served, whatever the window's length.
- **The height after the latest is waited for.** A request for it is answered once the server serves it, or with
  `409 height-ahead` after the server's limit, 10 seconds by default: it may take that long to answer
  ([refusals.md](refusals.md#the-next-height)). A height further ahead is refused without a wait.
- **A restart empties it.** After a restart the server holds one height again, the one it started at; a height of the
  window before the restart is `410 height-gone` (and before the first height is published, every request is `503
  not-ready`, refusals.md).

For example, a server started at height 1,000 holds 1,000 alone; at 1,019 it holds 1,000 to 1,019; at 1,020 it holds
1,001 to 1,020, and 1,000 is gone. At 1,045 a call at 1,026 is answered, one at 1,025 is `410 height-gone`, one at 1,046
is answered once 1,046 is served, and one at 1,047 is `409 height-ahead`.

## What an answer at a height of the window is

**The answer of the tables as they were at that height**, byte for byte: with that height's `tables`, `rows` and
`cols`, decoding with that height's masks to the records as they were then. A wallet reads that height's manifest
(`GET /<area>/<height>/manifest`), builds its call from it (calls.md), downloads its masks at that height (masks.md),
and decodes as at the latest height. A block's masks at a height of the window are those it was served with at that
height, whatever was written to it since. How the server makes such an answer from its current tables, and what the
wallet may assume of it, is in `../ipir-sp/answer-at-a-height.md`.

- **Answers and masks of one height go together.** A decoded answer is not authenticated: an answer decoded with the
  masks of another height gives other cells, with nothing to show it. A wallet labels its masks with the height they
  were read at and decodes an answer of a height with that height's masks only.
- **An answer that started is finished**, even if the call's height leaves the window meanwhile. A call whose height
  leaves before its answer starts is answered `410 height-gone`; so may be a call to a name of several tables, whose
  answers may not all start at once.
- **The server may have no room**: `503 server-busy`, at any height ([refusals.md](refusals.md)), or `503 height-busy`,
  below.
- **The latest height is the quickest.** A server keeps the tables of a few heights ready, the latest among them. A call
  at another height of the window may take longer: the server may have to prepare that height's tables again.

## Files at an earlier height

Each public file is served as of every height of the window, `GET /<area>/<height>/file/<name>` (`public-files.md`):
that height's size, bytes and `etag`. An append-only file is served so at every height of the window, its bytes of
an earlier height being a prefix of it; a file rewritten at its end (`spends`) or changed in place (`generation-paths`)
only while its bytes are still that height's, and `410 file-changed` after, its body naming the latest height. So a
wallet that reads at an earlier height of the window reads every file as of it, names it in its calls and its masks
reads, which the tables answer as they were then, and on `410 file-changed` reads every file as of a newer height.

## When a rebuild or a split falls inside the window

A table rebuilt with room for more records, or a name split into more tables, changes the call between two heights. The
height it happens at follows from the records and the server's `chunks` setting alone
([table-layout.md](table-layout.md)): two servers with the same setting change at the same one.

- **Each height's call is that height's.** Before the switch a name may be one table of 32 requests, after it two of
  16 each, or a table of other rows. The heights before the switch keep their layout for as long as they are in the
  window (19 heights after the switch at most): the server answers them with the tables as they were.
- **A call built for one height and sent at another is refused** `400 bad-call` when its length or its `counts` do not
  fit that height's layout. A full call is 32 requests of the rows' length whatever the tables, so across a split that
  keeps the rows the two heights' full calls have one length, and the server cannot tell them apart: a wallet builds
  its call from the manifest of the height it names, never from another's.

## When a name stops being served inside the window

A name whose table the server stops serving (its records need more tables than a call can reach) is left out of
the manifests from that height on. Its query and masks routes answer `404 not-found` at every height from then, the
heights of the window before it included, whose manifests still list its table: a wallet treats the name as absent
and reads the latest manifest.

## What a wallet does when its height has left

`410 height-gone`, with the latest height and its manifest's route in the body (refusals.md): the wallet reads the
manifest at `manifest`, downloads the masks of the blocks that changed since the manifest it holds (manifest.md, "What
changed since the wallet's copy"), and sends its call again at `latest`. A wallet that keeps up with the chain asks at
the latest height, or a few heights back, and rarely meets it.

- **It does not scan again first.** A record never moves: the tables append records, and a record changed in place
  keeps its position. The candidates the wallet found in the entries it scanned lie at the same positions at
  `latest`, so its calls at `latest` read them, each record as it is at `latest`.
- **Its position is what it scanned, not `latest`.** The entries added after those it scanned are not scanned yet:
  they wait for its next sync, which starts from them.

## What a wallet does on `height-busy`

`503 height-busy`, with the latest height and its manifest's route in the body ([refusals.md](refusals.md)): the server
prepares as many older heights again as it does at a time, and the call needs another. Nothing was answered. The wallet
does as when its height has left: it reads the manifest at `manifest` and sends its call at `latest`, which needs no
such preparation. A wallet that must read at that height sends the same call again after the `Retry-After` of the `503`.
The masks route never answers it.

## Test vectors

`test/private-sync/vectors/window/timeline.json`: for a start at height 1,000 and the 45 heights published after it,
the window at each latest height (`windows`: `oldest` and `latest`), and for sample heights asked at sample latest
heights whether a call is answered, `height-gone` or `height-ahead` (`asked`). The bytes of an answer at an earlier
height are the vectors of `../ipir-sp/answer-at-a-height.md`.
