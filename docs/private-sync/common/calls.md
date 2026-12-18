# Calls

How a wallet reads a record by PIR: a call to a name's tables, `POST …/<height>/query/<name>`, and its answer. A call is full or short, the wallet's choice at each call: the server takes either. Recommended, the faster for the case: a full call when a wallet reads many records (a sync), a short call when it needs one record (an update). A full call is padded with dummies to the size of every other full call of the name at the height; a short call holds only the requests the wallet needs, as few as one. What the requests and answers hold inside is the IPIR+SP scheme's, in its own documents; this document is their framing: how many requests, to which tables, in which order, each of which length, and what each kind of call shows the server.

This document is written by `scripts/private-sync/calls-documents.ts` from the code (`src/private-sync/tables/call.ts`, `routes.ts`) and the vectors; a test fails when it differs. Sizes are in bytes. A range [a, b) holds a but not b. The manifest's fields and rules are in [manifest.md](manifest.md); the masks in [masks.md](masks.md); what a route refuses in [refusals.md](refusals.md); what every query route shares in [binary-routes.md](binary-routes.md).

## The route

- `POST /<area>/<height>/query/<name>`: the area (`shielded` or `dust`), a height of the window (`oldestHeight` to `height` of the latest manifest), and a name with a table in that height's manifest: `commitments`, `nullifiers`, `paths` for `mod-shielded`; `paths`, `first-coins`, `generation-paths` for `mod-dust`.
- The body is the call's bytes, sent with `Content-Type: application/octet-stream` and its `Content-Length`.
- A query parameter `genesis`, required: the 64 lower-case hex digits of the genesis the wallet's files are of, the manifest's `genesis` (`…/query/commitments?genesis=<64 hex digits>`). A server of another chain answers `410 chain-changed`; a request without it is `400 invalid-request` (see [refusals.md](refusals.md)).
- A query parameter `counts`, a short call's only: its requests to each table of the name, in table order, whole numbers between commas (`…&counts=2,0,1`). The full call sends none.
- The answer is `200`, `Content-Type: application/octet-stream`, with its `Content-Length` and no `ETag`.

## The body and the answer

Everything follows from the manifest of the height the route names and, for a short call, its counts. For the name, N is `<name>.tables` and R = ⌈`callRequests` / N⌉ (`callRequests` is 32 under `ipir-sp-1`).

- **The full call** is R requests to each table, N × R in all, the wallet's and dummies (below).
- **A short call** is `counts[k]` requests to table k, each count from 0 to R and one at least in all, so it is never longer than the full call. Counts of R to every table are the full call itself, which a client sends without `counts`.
- **The body** is the requests and nothing else, table by table: table 0's, then table 1's, up to table N − 1's. Each request is `requestBytes(rows)` = 36 + 27,648 + ⌈49 × `rows` / 8⌉ bytes (40,228 at 2,048 rows): the scheme's 4-byte magic and the 32-byte setup identifier of its table, its key, and one 49-bit coefficient a row. There is no header: the route names the height, the name and a short call's counts, and that height's manifest fixes N, R and the request's length.
- **The answer** is one answer for each request, in the order of the requests: answer i of table k answers request i of table k. Each is `answerBytes(cols)` = 36 + 32 + ⌈22 × `cols` / 8⌉ bytes (5,700 at 2,048 columns): the magic and the setup identifier, the SHA-256 of its request, and one 22-bit coefficient a column. `cols` is the columns served at the height the route names, so the answer's length follows that height.
- Request i of table k is bytes [(b + i) × request, (b + i + 1) × request) of the body, b being the requests to tables 0 to k − 1 (k × R in the full call); its answer the same with the answer's length (`requestRange`, `answerRange`).

R and the requests of the full call for each N:

| N | R | Requests |
|---|---|---|
| 1 | 32 | 32 |
| 2 | 16 | 32 |
| 3 | 11 | 33 |
| 4 | 8 | 32 |
| 5 | 7 | 35 |
| 6 | 6 | 36 |
| 7 | 5 | 35 |
| 8 | 4 | 32 |

A sync module splits a name into at most 8 tables, which the route's limit is declared for (below): it publishes no manifest with more (`servedState` refuses one, and the route answers `500` if it meets one). The manifest's parser takes up to 32 tables, one for each request of a call, so a client meets more than 8 only from a server whose route is declared for more.

## Lengths at the vector manifests

The full calls, from [layouts.json](../../../test/private-sync/vectors/calls/layouts.json), which also gives the byte range of every request and answer:

| Manifest | Name | N | R | Shape | Request | Answer | Call | Answers |
|---|---|---|---|---|---|---|---|---|
| Shielded, Mainnet | `commitments` | 1 | 32 | 2,048 × 2,048 | 40,228 | 5,700 | 1,287,296 | 182,400 |
| Shielded, Mainnet | `nullifiers` | 1 | 32 | 2,048 × 2,048 | 40,228 | 5,700 | 1,287,296 | 182,400 |
| Shielded, Mainnet | `paths` | 1 | 32 | 2,048 × 4,096 | 40,228 | 11,332 | 1,287,296 | 362,624 |
| Dust, Mainnet | `paths` | 1 | 32 | 12,288 × 4,096 | 102,948 | 11,332 | 3,294,336 | 362,624 |
| Dust, Mainnet | `first-coins` | 1 | 32 | 2,048 × 2,048 | 40,228 | 5,700 | 1,287,296 | 182,400 |
| Dust, Mainnet | `generation-paths` | 1 | 32 | 2,048 × 4,096 | 40,228 | 11,332 | 1,287,296 | 362,624 |
| Shielded, 50 million outputs | `commitments` | 3 | 11 | 20,480 × 40,960 | 153,124 | 112,708 | 5,053,092 | 3,719,364 |
| Shielded, 50 million outputs | `nullifiers` | 1 | 32 | 18,432 × 47,104 | 140,580 | 129,604 | 4,498,560 | 4,147,328 |
| Shielded, 50 million outputs | `paths` | 2 | 16 | 24,576 × 16,384 | 178,212 | 45,124 | 5,702,784 | 1,443,968 |

A short call of k requests is k requests and k answers of those lengths. At Mainnet's `commitments` (N = 1) `counts=1` is 40,228 bytes and 5,700 back, against 1,287,296 and 182,400 for the full call. At 50 million outputs, `commitments` in 3 tables, `counts=0,0,1` is 153,124 bytes and 112,708 back and `counts=6,0,1` is 1,071,868 bytes and 788,956 back, against 5,053,092 and 3,719,364. [layouts.json](../../../test/private-sync/vectors/calls/layouts.json) gives two short calls of every name.

## Full or short: what the server learns

- **Neither shows which rows.** A request names no key, position or row in the clear, and a dummy is built as a request for a row is.
- **A full call** is the same size as every other full call of the name at the height, whatever the wallet reads. What the server sees is the number of calls a wallet sends to a name: one, or more when one table holds more than R of the wallet's rows. At N = 1 a second call means more than 32 rows read. At N above 1 it also depends on how the wallet's rows fall into the tables (a record's table is its key mod N), so a wallet of fewer rows sends a second call too, as below. The count of calls is not fixed: a wallet sends as many as its reads need.
- **A short call** shows how many requests go to each table: how many records the wallet reads at that moment and, at N above 1, how many in each table, which is each record's key mod N (its table, not its row). It shows nothing of which row, and the server cannot tell a new record from an update or from a row that holds nothing of the wallet's. It is smaller and answered sooner, so it is the one recommended for one record.
- **A second call** to a name at one height shows that the wallet reads more rows of one table than a call holds; a wallet that leaves what does not fit to its next sync's call shows nothing more than the one call.
- **With nothing to read** a wallet that uses full calls still sends one to each name it queries; one that uses short calls sends none, which the server sees.

The chance that a wallet sends a second full call to a name, for rows read spread over N tables at random (`secondCallChance` in the script that writes this document):

| Rows read | N = 1 (R = 32) | N = 2 (R = 16) | N = 3 (R = 11) | N = 5 (R = 7) | N = 8 (R = 4) |
|---|---|---|---|---|---|
| 8 | 0 | 0 | 0 | under 0.1 % | 1.0 % |
| 16 | 0 | 0 | 0.2 % | 3.5 % | 31.2 % |
| 20 | 0 | 0.3 % | 3.9 % | 16.0 % | 64.0 % |
| 24 | 0 | 6.4 % | 20.3 % | 42.6 % | 90.0 % |
| 32 | 0 | 86.0 % | 92.6 % | 96.4 % | over 99.9 % |

## How many calls, and the dummies

A wallet lists the rows it reads: for each record, its table and row (`placeKey`; a nullifier's key is its entry's position in `file/nullifiers`). Then (`planCalls(manifest, name, reads, "full" | "short")`):

- each table and row is read once, however many of the wallet's records lie in that row;
- a call holds at most R rows of a table, so a table with more than R of the wallet's rows needs more calls, full or short: as many as the largest ⌈rows of table k / R⌉. In [plans.json](../../../test/private-sync/vectors/calls/plans.json), 33 rows of one table of `commitments` (R = 32) give 2 full calls, or 2 short calls of 32 and 1 requests;
- in a full call each table's share of R requests holds the wallet's rows first, then dummies. A dummy asks a row drawn uniformly from [0, `rows`) by a cryptographic source, and is built by the same function as a request for a row, with a fresh secret of its own, so the two differ in nothing the server sees;
- a short call holds the wallet's rows alone, table by table, and its route carries `counts` (`countsParameter`);
- **a wallet with nothing to read** sends one full call to each name it queries, or no short call. At a sync a wallet queries `commitments` (shielded) and `paths`, `first-coins`, `generation-paths` (Dust). The shielded `paths` table is needed only to spend: a wallet reads it at a time of its own and keeps its masks current at each sync (see [../shielded/path.md](../shielded/path.md)). The nullifier table is read only to show where a coin was spent, recommended on demand after a sync (see [masks.md](masks.md)).

The wallet keeps the answers of its own rows (`splitAnswers`) and decodes each with its request's secret.

## A call is built for the height its route names

- **A split.** When a name gains a table at height h, a full call at h − 1 still sends 32 requests to the one table and one at h 16 to each of two. Each height's full call sent at the other is refused `400 bad-call` when its length differs, which it does whenever the rows changed with the split. A split that kept the rows gives two full calls of one length, 32 = 2 × 16 requests, and one setup identifier: a full call built for one height and sent at the other is then answered from the other layout's tables. The server cannot tell; a client always builds a call from the manifest of the height its route names. A short call's counts name one count a table, so counts built for one N are `400 bad-call` at another.
- **A new column block** (the same rows, `cols` one block more): the request's length is unchanged and each answer is 5,632 bytes longer, a full call of 32 answers 180,224 bytes longer. The setup identifier does not depend on the columns, so a wallet's requests do not change with a new block; it decodes the answers with the `cols` of the height its route names.
- **An empty table** (0 entries, its smallest shape): no block holds records, so a wallet downloads none of its masks (`masksToDownload` lists none) and has no record to read in it. A wallet that sends full calls still sends one full call to the name, of dummies, which the server answers as any call and the wallet does not decode; one that sends short calls sends none (`planCalls`).

## The route's limit

The route takes a body of at most 8,221,968 bytes: the longest full call of up to 8 tables the profile admits (36 requests, N = 6, of 228,388 bytes at 32,768 rows); a short call is never longer than the full one. A larger body is refused `413` with the code `request-too-large` in UmbraDB's own envelope, before it is read whole, and the connection is closed: check the length before sending. UmbraDB reads a body up to the limit before the route checks anything, so a call is received whole even when its height is then refused (see [refusals.md](refusals.md)). A body under the limit that is not the call's length at the height is `400 bad-call`. An answer is at most 51,906,960 bytes (36 answers at 524,288 columns).

## Test vectors

In `test/private-sync/vectors/calls/`; `test/private-sync/call-vectors.test.ts` runs them against the server's code. The JSON files a client runs against its own:

| File | Holds |
|---|---|
| [layouts.json](../../../test/private-sync/vectors/calls/layouts.json) | Per vector manifest and name with a table: N, R, both lengths, both totals, the bytes of every request and answer of the full call, and two short calls with theirs |
| [plans.json](../../../test/private-sync/vectors/calls/plans.json) | Read sets and the calls they give, full and short: per call and table its rows and how many of them are the wallet's, a short call's counts, the dummies drawn by a seeded source the vector names |

The HTTP exchanges, in the format of [binary-routes.md](binary-routes.md#vectors), use the small test profile `tiny` (ring 16, 8 requests in a full call, so a full call is 688 bytes) and a stand-in scheme that hides nothing (a request carries its row in the clear after its 4-byte magic; an answer is a 4-byte magic, the first 4 bytes of its request's SHA-256, then filler). They show the framing, never IPIR+SP's bytes, whose vectors are the scheme's:

| Exchange | Shows |
|---|---|
| [call.txt](../../../test/private-sync/vectors/calls/call.txt) | TEST PROFILE tiny (ring 16, 8 requests in a full call), the stand-in scheme: a full call to commitments at height 100 (8 requests of 86 bytes, row 3 then 7 dummies) answered with its 8 answers of 48 bytes (200). |
| [short-call.txt](../../../test/private-sync/vectors/calls/short-call.txt) | TEST PROFILE tiny, the stand-in scheme: a short call of one request, row 3, to commitments at height 100 (counts=1, 86 bytes) answered with its one answer of 48 bytes (200). |
| [short-call-tables.txt](../../../test/private-sync/vectors/calls/short-call-tables.txt) | TEST PROFILE tiny, commitments split into 2 tables (4 requests to each in a full call): a short call of rows 5 and 2 of table 1 at height 100 (counts=0,2, 172 bytes) answered with their 2 answers, 96 bytes (200). |
| [bad-call.txt](../../../test/private-sync/vectors/calls/bad-call.txt) | TEST PROFILE tiny: a body one byte short of a call to commitments at height 100 (400). |
