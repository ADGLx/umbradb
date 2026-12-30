# Refusals of the query and masks routes

What `POST …/<height>/query/<name>` and `GET …/<height>/masks/<name>/<table>/<block>` refuse, what each refusal carries and what a client does. It is written by `scripts/private-sync/calls-documents.ts` from the code (`src/private-sync/tables/refusals.ts`) and the vectors; a test fails when it differs.

## The refusals

Each is a standard HTTP status, with `Content-Type: application/json; charset=utf-8` and the JSON body `{ "code", "message", "latest", "manifest" }`:

- `code`: the refusal, as below;
- `message`: what happened, for a person; it never repeats what the request sent;
- `latest`: the newest height the server serves, a JSON number; `null` before the first height is published;
- `manifest`: the route of the manifest to read next, with the area's prefix: the manifest of height `latest` (`/shielded/3605000/manifest`), or the latest-manifest route (`/shielded/manifest`) before the first height.

A request is checked in this order, the first that holds answering: `not-ready`, `chain-changed`, `era-changed`, `height-gone`, `height-ahead`; then a name, table or block that is not served (`404`); then, on the query route, the body (`bad-call`) and last the server's room: for one more answer (`server-busy`), then for an older height (`height-busy`). A body the scheme refuses may get either of the two first. So with no height published every request is `not-ready`, whatever its height or body, and a body of the wrong length at a height outside the window gets the height's refusal.

UmbraDB reads a query's body, up to the route's limit (8,221,968 bytes), before the route runs: a call is received whole even when its height, its name or its length is then refused, and a body over the limit is UmbraDB's `413` whatever its height (below). A client that is not sure of the height reads the manifest first, or sends a short call.

| Order | Status | `code` | Header | Body | When |
|---|---|---|---|---|---|
| 1 | 503 | `not-ready` | `Retry-After` (5 s by default) | The refusals' body | No height is published since the server started: after a restart it loads its tables first |
| 2 | 410 | `chain-changed` |  | The refusals' body | The request's `genesis` is not the server's: another chain, as when an undeployed chain restarts |
| 3 | 410 | `era-changed` |  | The refusals' body | `mod-dust` only: the height is below the first height of the ledger era the server serves |
| 4 | 410 | `height-gone` |  | The refusals' body | The height is below the window's oldest: the window holds the heights published since the server started, up to the last 20 |
| 5 | 409 | `height-ahead` | `Retry-After` (2 s by default) | The refusals' body | The height is above the latest the server serves; for the height after the latest, once the server has waited for it ([below](#the-next-height)) |
| 6 | 404 | `not-found` |  | UmbraDB's envelope | A name with no table at the height (a submodule that did not start), a table at or above `tables`, a block at or above `cols` / `ring` |
| 7 | 400 | `bad-call` |  | The refusals' body | A short call's counts that the name at the height does not have (one a table, from 0 to R, one at least), a body that is not the full call or the short call its counts name, or one holding a request the scheme refuses (its magic or setup identifier is not the table's) |
| 8 | 503 | `server-busy` | `Retry-After` (2 s by default) | The refusals' body | Query route only, at any height: the server is making as many answers as it takes at a time |
| 9 | 503 | `height-busy` | `Retry-After` (2 s by default) | The refusals' body | Query route only, at an older height of the window: the server must prepare that height's tables again to answer it, and prepares as many heights as it does at a time already. The latest height never needs it |

For example ([refusals.json](../../../test/private-sync/vectors/calls/refusals.json)): `{"code":"height-gone","message":"the height has left this server's window, 3604981 to 3605000: read the manifest of height 3605000 and ask again","latest":3605000,"manifest":"/shielded/3605000/manifest"}`.

### The next height

A request for exactly the height after the latest waits: UmbraDB holds it until the module serves that height, then answers it as any other. If the height does not come within the server's limit (10 seconds by default, 20 at most, 0 for a server that does not wait), the client gets `height-ahead`.

- **Such a request may take up to the limit to answer.** A client gives it a timeout above that: 30 seconds.
- A height further ahead is refused without a wait. So is the next height while the server holds as many requests as it takes.
- The other refusals of such a request (another chain's `genesis`, a name not served, a body of the wrong length) come after the wait too.
- A height's manifest and a height's file ([generations.md](generations.md#the-routes)) wait in the same way.

## What a client does

| `code` | The client | The message, from the vectors |
|---|---|---|
| `not-ready` | Waits `Retry-After` seconds, then reads the latest manifest (`manifest`, here the latest-manifest route) and asks at its height. Heights from before the restart are then `height-gone` | "no height is published yet since the server started: ask again later" |
| `chain-changed` | Drops every file of the module and syncs again from the manifest `manifest` | "this server serves another chain: drop every file and sync again from the manifest of height 3605000" |
| `era-changed` | Drops its Dust files and syncs Dust again from the new era's start, reading the manifest `manifest` | "the height is before the ledger era this server serves, which starts at 3604995: drop the Dust files and sync again from the manifest of height 3605000" |
| `height-gone` | Reads the manifest `manifest` (the height `latest`), downloads the masks of the blocks that changed, and sends the call again at `latest` | "the height has left this server's window, 3604981 to 3605000: read the manifest of height 3605000 and ask again" |
| `height-ahead` | Waits `Retry-After` seconds and asks again, or asks at `latest` | "the height is not served yet; the latest is 3605000: ask again later" |
| `not-found` | Reads the manifest: what it lists is what the server serves. Not retried | "this module serves no table of that name at this height" |
| `bad-call` | A bug of the client: builds the call again from the manifest of the height the route names | "the body is not a call of this name at this height: requests of 40228 bytes, 32 to each of its 1 table in the full call (1287296 bytes), or in a short call as many as its counts name, from 0 to 32 a table and one at least; the latest height is 3605000" |
| `server-busy` | Waits `Retry-After` seconds and sends the same call again, at the same height | "this server is answering as many calls as it takes at a time: send the same call again later" |
| `height-busy` | Reads the manifest `manifest` and sends the call at `latest`, as after `height-gone`; or waits `Retry-After` seconds and sends the same call again | "this server is preparing as many older heights as it can: ask at the latest height, 3605000, or ask again later" |

**The `genesis` parameter.** A route names a height and nothing else of the wallet's state, so a server tells a wallet of another chain by the chain the wallet says it follows: the `genesis` query parameter, the 64 lower-case hex digits of the manifest's `genesis` its files are of, which both routes require. The genesis is public, so the parameter tells the server nothing. A request without it is refused `400 invalid-request` by UmbraDB before the route runs. Without the parameter an undeployed chain that restarts would leave a wallet of the old chain three cases, not two: `height-gone` below the new window, `height-ahead` above it, and inside it an answer from the new chain's tables, which the wallet would decode with the old chain's masks (the setup identifier is the same on both chains). With it, once a height is published, the wallet gets `chain-changed` at any height.

## UmbraDB's own errors on these routes

UmbraDB answers these itself, in its envelope `{ "error": { "code", "message" } }`. A client tells them from a refusal by the body: UmbraDB's always has `error`, a refusal has `code` at the top.

| Status | `code` | When |
|---|---|---|
| 400 | `invalid-request` | A parameter the route cannot read: a height, table or block that is not a whole number from 0, a `genesis` missing or not 64 lower-case hex digits, a query parameter the route does not take |
| 404 | `not-found` | A path no route has (a module that is not enabled), and a name, table or block the module does not serve (above) |
| 405 | `method-not-allowed` | A `GET` to the query route or a `POST` to the masks route; `Allow` names the method |
| 412 | `precondition-failed` | The masks route with an `If-Match` naming a tag: the masks have none |
| 413 | `request-too-large` | A body over the query route's limit, 8,221,968 bytes, refused before the route runs, the connection then closed. It is UmbraDB's own answer, not a refusal of the module, so it has no `latest` or `manifest` (the design names it `call-too-large`) |
| 416 | `range-not-satisfiable` | The masks route with a range none of whose bytes exist |
| 429 | `answer-too-large` | An answer over the route's answer limit: never at the limits these routes declare |
| 500 | `internal-error` | A failure of the server, never the request's; nothing of a half-made answer is sent |
| 503 | `no-committed-height` | No block has committed yet in the database: before any module runs. Not the module's `not-ready`, and like every error of this table it has no `latest` or `manifest` |
| 504 | `query-timeout` | The query route's answer was not made within the server's limit, 20 seconds by default. The same call may be sent again |

Every answer of these routes, a refusal included, carries UmbraDB's chain-data headers: `X-Umbra-View: finalized`, `X-Umbra-Height` and `X-Umbra-Hash`. **`X-Umbra-Height` is the database's committed height, not the module's `latest`**: a sync module publishes a height after its block's work, so its `latest` can be lower (in the exchanges below, 101 against 100). A client reads heights from the manifest and the refusals' `latest`.

## Test vectors

[refusals.json](../../../test/private-sync/vectors/calls/refusals.json) holds each refusal with the module's state, the request, the status, the headers and the exact body, served from the Mainnet manifest vectors. The HTTP exchanges, in the format of [binary-routes.md](binary-routes.md#vectors), use the small test profile `tiny` (window 81 to 100, the Dust era from 95, the database at height 101):

| Exchange | Shows |
|---|---|
| [not-ready.txt](../../../test/private-sync/vectors/calls/not-ready.txt) | TEST PROFILE tiny: a full call when no height is published since the server started (503, Retry-After); UmbraDB received the whole body before the route refused the height. |
| [chain-changed.txt](../../../test/private-sync/vectors/calls/chain-changed.txt) | TEST PROFILE tiny: masks asked with the genesis of another chain (410). |
| [era-changed.txt](../../../test/private-sync/vectors/calls/era-changed.txt) | TEST PROFILE tiny: Dust masks at height 90, before the era served, which starts at 95 (410). |
| [height-gone.txt](../../../test/private-sync/vectors/calls/height-gone.txt) | TEST PROFILE tiny: masks at height 80, which the window (81 to 100) has left (410). |
| [height-ahead.txt](../../../test/private-sync/vectors/calls/height-ahead.txt) | TEST PROFILE tiny: a full call at height 101, above the latest, 100 (409, Retry-After); UmbraDB received the whole body before the route refused the height. |
| [bad-call.txt](../../../test/private-sync/vectors/calls/bad-call.txt) | TEST PROFILE tiny: a body one byte short of a call to commitments at height 100 (400). |
| [server-busy.txt](../../../test/private-sync/vectors/calls/server-busy.txt) | TEST PROFILE tiny: a full call at height 100, the latest, while the server makes as many answers as it takes at a time (503, Retry-After). |
| [height-busy.txt](../../../test/private-sync/vectors/calls/height-busy.txt) | TEST PROFILE tiny: a full call at height 90 of the window (81 to 100), whose tables the server must prepare again while it prepares as many heights as it does at a time (503, Retry-After). |
| [not-found.txt](../../../test/private-sync/vectors/calls/not-found.txt) | TEST PROFILE tiny: a call to nullifiers, a name the manifest of height 100 does not have (404, the core's envelope). |
