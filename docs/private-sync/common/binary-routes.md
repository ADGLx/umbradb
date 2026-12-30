# Binary routes: reading a file, sending a query

How a client talks to UmbraDB's two kinds of binary routes over HTTP/1.1: **file routes**, which a client reads whole
or by byte range (`GET`), and **query routes**, to which a client sends a query as bytes (`POST`). The private sync
modules serve their manifests, public files and masks as file routes and their PIR calls as query routes; this
document covers what every such route shares. What a module's files and queries hold is in that module's documents.

The exchanges below are the [vectors](#vectors), each checked against a running listener by
`test/private-sync/binary-routes.test.ts`.

## What every answer carries

- **The height it was read at.** Every answer of a route, a refusal included, carries `X-Umbra-View: finalized`,
  `X-Umbra-Height` (the committed height, decimal) and `X-Umbra-Hash` (that block's hash, `0x` and lowercase hex).
  Before the first block commits, a route answers `503` with the code `no-committed-height`.
- **The build.** UmbraDB's listener adds `X-Umbra-Version` (and `X-Umbra-Config-Hash`) to every answer.
- **Headers that keep a browser from running a body**, on every answer of a route: `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`,
  `Referrer-Policy: no-referrer`.
- **Errors** are JSON, `{ "error": { "code", "message" } }` with the statuses of [Errors](#errors), unless a module
  refuses with a body of its own (see [Refusals of a module](#refusals-of-a-module)). A message never repeats what
  the client sent. UmbraDB's own refusals of a request it cannot route or read (`404`, `405`, `413`, an unreadable
  path) carry no `X-Umbra-Height`.

## Reading a file route

A file route is a `GET`. Its path names the file; it takes no body.

- **The whole file**: `200`, with `Content-Type`, `Accept-Ranges: bytes` and the file's `ETag` when it has one. The
  listener sends it with `Transfer-Encoding: chunked`: its length is the file's, which a ranged read's
  `Content-Range` also gives. ([file-whole])
- **A byte range**: the `Range` header, `Range: bytes=36-71` (bytes 36 to 71, both included), `bytes=500-` (from 500
  to the end) or `bytes=-500` (the last 500 bytes). One range is answered `206 Partial Content` with
  `Content-Range: bytes 36-71/72` (first, last, and the file's size) and those bytes only.
  ([file-range])
  - A `Range` header UmbraDB cannot read, or of another unit, is ignored: the whole file, `200`.
  - Several ranges (`bytes=0-1,5-6`) are answered whole, `200`: ask for one range at a time.
  - A range none of whose bytes exist (`bytes=72-` of a 72-byte file) is `416 Range Not Satisfiable`, code
    `range-not-satisfiable`, with `Content-Range: bytes */72` giving the size.
    ([file-past-end])
- **One version of the file**: `If-Match: "<etag>"`, the file's `ETag` as the module gave it to you (for the sync
  modules: the manifest's `etag` of the file at that height, [public-files.md](public-files.md#the-etag)). The read is answered
  only while the file is that version; otherwise `412 Precondition Failed`, code `precondition-failed`, carrying the
  file's current `ETag` and none of its bytes. A client that reads a file in several ranges sends the same `If-Match`
  with each, so it never mixes two versions; on a `412` it reads the manifest again.
  ([file-moved-on])
  - `If-Match: *` passes for any version; `If-Match: "a…", "b…"` for either. The comparison is strong: a weak tag
    (`W/"a…"`) never passes, and neither does an `If-Match` header UmbraDB cannot read.
- **Only if the file changed**: `If-None-Match: "<etag>"`. While the file is that version the answer is
  `304 Not Modified`: no body, with the file's `ETag`, `Cache-Control` and the height headers a `200` carries.
  Otherwise the file, or the range, is answered as without the header.
  - `If-None-Match: "a…", "b…"` names either; `If-None-Match: *` matches any file. The comparison is weak:
    `W/"a…"` matches the `ETag` `"a…"`. An `If-None-Match` header UmbraDB cannot read matches nothing.
- **A range only of that version**: `If-Range: "<etag>"` with a `Range`. While the file is that version the range is
  answered; otherwise the range is ignored and the whole file is the answer, `200` (or `429` when the whole file is
  over the route's answer limit). Without a `Range`, `If-Range` is ignored. Only one strong tag can pass: a weak tag,
  a date, a list and a header UmbraDB cannot read never do.
- **The order** is RFC 9110's: the range and the answer limit first, then `If-Match`, then `If-None-Match`, then
  `If-Range`. A request that would be `416` or `429` without its preconditions gets that answer whatever they say: a
  range past the end is `416` even with a stale `If-Match`.
- **Without headers** (a client that cannot set them): the query parameters `range` and `ifMatch` take the headers'
  values, with `bytes=` and the quotes optional: `?range=36-&ifMatch=107d…5b`. A request sends the header or the
  parameter, never both (`400`, code `invalid-request`). A parameter UmbraDB cannot read is `400` too, where the
  same header would have been ignored or failed. `If-None-Match` and `If-Range` have no parameter.
  ([file-range-parameters])
- **The route's answer limit.** Each file route answers at most a number of bytes at once (1 MiB unless the route
  says more). A range of more is answered `206` with its first bytes up to the limit, and its `Content-Range` names
  the bytes sent: ask again from the byte after the last. The whole file over the limit, asked without a range or with
  several, is `429 Too Many Requests`, code `answer-too-large`, and nothing is read: ask for a range.

A file of fixed-size entries is addressed by position: entry `i` of size `s` is bytes `i × s` to `(i + 1) × s − 1`.
A client that holds the first `n` entries asks for `bytes=<n × s>-`. Each `206` holds the bytes from there to the
file's end or to the route's limit, as its `Content-Range` says; the client asks again from the byte after the last
until an answer ends at the file's size. A `416` whose `Content-Range` gives the size `n × s` means the file has no
more entries.

## Sending a query route

A query route is a `POST` whose body is the query, as bytes. Its path may name parameters (the height, the table);
the query string may carry more, as the route says.

- **The request**: the body's bytes exactly, with `Content-Type: application/octet-stream` (UmbraDB does not read
  the type) and a `Content-Length`. A chunked body is taken too.
- **The answer**: `200`, the route's answer as bytes, with its `Content-Type` and `Content-Length` (and an `ETag` if
  the route gives one). `Range` and `If-Match` are not read on a `POST`: the answer is always whole.
  ([query])
- **The route's body limit.** Each query route takes a body of at most its own number of bytes (1 MiB unless the
  route says more, never more than 16 MiB; the sync modules state theirs with each query). A larger body is `413`,
  code `request-too-large`, with `Connection: close`, and the route never sees it. ([query-too-large])
  - The body is counted as it arrives, with a `Content-Length` or chunked, and refused the moment it passes the
    limit. A `Content-Length` above the limit is not refused by itself: the `413` comes once the bytes pass the limit.
  - So a request with `Expect: 100-continue` is answered `100 Continue` whatever its `Content-Length`, and a body over
    the limit is refused only after it starts to arrive.
  - The server closes the connection after the `413` without reading the rest. A client still sending a body far
    over the limit may then meet a reset in place of the `413` (the further over, the likelier): check the size
    before sending, and open a new connection after a `413` or a reset.
- **A `Content-Length` smaller than what is sent** passes only the bytes it declares: what follows is read as the
  next request on the connection, not as part of the body.
- **Errors of the request**: a `GET` to a query route is `405 Method Not Allowed` with `Allow: POST` (and a `POST` to
  a file route `405` with `Allow: GET`); a path parameter or query parameter the route refuses is `400`,
  `invalid-request`; an answer over the route's answer limit is `429`, `answer-too-large`.

## Refusals of a module

A route may refuse with a status and body of its own, which UmbraDB sends as the module wrote them, with the chain-data
headers: for example `410 Gone` with `{ "code": "height-gone", "message": …, "latest": …, "manifest": … }`, or
`409` and `503` with `Retry-After`. Which a module sends, and what its body holds, is in that module's documents. A
client tells them from UmbraDB's own errors by their body: UmbraDB's always have `error`.

## Errors

UmbraDB's own codes, in `{ "error": { "code", "message" } }`:

| Status | `code` | When |
|---|---|---|
| 400 | `invalid-request` | A path, parameter or body the route cannot read; a `range` or `ifMatch` refused |
| 404 | `not-found` | No route has this path |
| 405 | `method-not-allowed` | The path is a route's, the method is not (`Allow` names the method) |
| 412 | `precondition-failed` | A file route's `If-Match` does not name the file's version |
| 413 | `request-too-large` | A body over the route's limit; the connection is closed |
| 416 | `range-not-satisfiable` | No byte of the range is in the file |
| 429 | `answer-too-large` | A whole answer over the route's answer limit: a file asked without a range or with several, a query's answer |
| 500 | `internal-error` | A failure of the server, never the request's (one that could not hold a body within the limit included) |
| 503 | `no-committed-height` | No block has committed yet |
| 504 | `query-timeout` | The database took too long to read, or the answer too long to make |

## Vectors

`test/private-sync/vectors/binary-routes/` holds one file per exchange, each an HTTP/1.1 request as a client sends it
and the answer UmbraDB's listener gives, served by a test module `demo` at committed height 7: a file route
`GET /demo/file/commitments` (72 bytes, two entries of 36 bytes, `0x00` to `0x47`; its `ETag` the SHA-256 of those
bytes), a query route `POST /demo/:height/query/commitments` (a limit of 4,300,000 bytes; it answers the SHA-256 of
the body) and a second query route `POST /demo/:height/short-query` with a limit of 16 bytes. The test sends each
request byte for byte and checks the answer's status line, headers in order and body.

| Vector | Shows |
|---|---|
| [file-range] | The second entry by `Range`, with `If-Match` (206) |
| [file-range-parameters] | The same by the `range` and `ifMatch` parameters (206) |
| [file-whole] | The whole file (200, chunked) |
| [file-moved-on] | An `If-Match` of another version (412) |
| [file-past-end] | A range past the end (416) |
| [query] | A query of 8 bytes answered with 32 (200) |
| [query-too-large] | A body one byte over a 16-byte limit (413) |

The format of a vector:

```text
# What the exchange shows.
REQUEST
<the request line and the headers, one a line; CRLF ends each on the wire>

BODY <n>
<the body in lowercase hex, 36 bytes a line; no line when n is 0>
RESPONSE
<the status line and the headers, in the order sent>

BODY <n> text
<a JSON body as its text, on one line>
```

A response body is written after any chunked coding is undone. The answer's `Date` and `X-Umbra-Version` are left
out: they change with the time and the build.

[file-range]: ../../../test/private-sync/vectors/binary-routes/file-range.txt
[file-range-parameters]: ../../../test/private-sync/vectors/binary-routes/file-range-parameters.txt
[file-whole]: ../../../test/private-sync/vectors/binary-routes/file-whole.txt
[file-moved-on]: ../../../test/private-sync/vectors/binary-routes/file-moved-on.txt
[file-past-end]: ../../../test/private-sync/vectors/binary-routes/file-past-end.txt
[query]: ../../../test/private-sync/vectors/binary-routes/query.txt
[query-too-large]: ../../../test/private-sync/vectors/binary-routes/query-too-large.txt
