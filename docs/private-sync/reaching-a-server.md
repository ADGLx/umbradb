# Reaching a server

Where a client finds a sync server, what it asks first, and how it checks that the server serves the chain it
expects. Everything here holds for any server that runs both sync modules.

## No official server

No UmbraDB server is run for client developers, on any network: these documents give no address and name no host. A
client is built against a server its developer deploys ([below](#a-server-of-ones-own)): UmbraDB with both sync
modules, following the network the client is built for, with Blockfrost's Midnight RPC as the default node.

## The base URL and the routes

A client reaches a server over TLS: the base URL is `https://<host>` (with `:<port>` when it is not 443), and every
route below is the base URL followed by the route. UmbraDB's own listener (`listen.api`) speaks plain HTTP/1.1, so a
deployment puts TLS in front of it. The listener closes a connection idle for 5 seconds, so a client that computes
longer between two requests (a scan, for one) opens a new connection for the next, or sends again on a new connection
a request whose connection closed before any answer came.

| Route | Answers | Its page |
|---|---|---|
| `GET /shielded/manifest`, `GET /dust/manifest` | The latest manifest of each module | [common/generations.md](common/generations.md#the-routes) |
| `GET /<area>/<height>/manifest` | The manifest of a height of the window | [common/window.md](common/window.md) |
| `GET /<area>/<height>/file/<name>` | A public file as of a height of the window, whole or by `Range` (its tail with no `If-Match`), with that height's `ETag` | [common/public-files.md](common/public-files.md#every-file-at-one-height) |
| `GET /<area>/file/<name>` | A public file at the latest height, whole or by `Range`, with its `ETag` | [common/public-files.md](common/public-files.md) |
| `GET /<area>/<height>/masks/<name>/<table>/<block>?genesis=…` | One column block's masks | [common/masks.md](common/masks.md#the-route) |
| `POST /<area>/<height>/query/<name>?genesis=…` | A call to a name's tables | [common/calls.md](common/calls.md#the-route) |
| `shielded.generations`, `dust.generations` | The topic of each module, over the module API's WebSocket at the base URL with `wss://` in place of `https://` (`wss://<host>`, any path) | [common/generations-topic.md](common/generations-topic.md#subscribing) |
| `GET /chain/parameters` | The ledger parameters, the fee prices among them | [common/parameters.md](common/parameters.md#the-route) |

`<area>` is `shielded` (served by `mod-shielded`) or `dust` (by `mod-dust`). A module the server does not run answers `404` on every route
([common/refusals.md](common/refusals.md#umbradbs-own-errors-on-these-routes)).

## The headers every answer carries

Every answer of a route, a refusal included, carries `X-Umbra-View: finalized`, `X-Umbra-Height` and `X-Umbra-Hash`
(the database's committed height and its block's hash), and UmbraDB's listener adds `X-Umbra-Version`
([common/binary-routes.md](common/binary-routes.md#what-every-answer-carries)). `X-Umbra-Height` is not a sync
module's height: a client reads heights from the manifest and from a refusal's `latest`
([common/refusals.md](common/refusals.md#umbradbs-own-errors-on-these-routes)).

## From a web page on another origin

A browser shows a page the answer of a server on another origin only when the answer allows the page's origin, and
asks the server first (a preflight, `OPTIONS`) before a request that sends `If-Match`, a `Range` of more than one
range, or a body labelled `application/json` or `application/octet-stream`.

- **With the core's setting `apiCorsOrigins`**, off by default, a page of an origin it allows calls the routes
  directly. The operator sets `"*"`, any origin, or a list of exact origins as a browser sends them in `Origin`,
  `https://<host>` or `https://<host>:<port>`, with no path and no trailing slash
  ([operator guide](../operator-guide.md#web-pages-on-another-origin-apicorsorigins)). A preflight from an allowed
  origin is answered `204` with the methods of its path and the request headers a page may send: `Content-Type`,
  `If-Match` and `Range`. Every answer to an allowed origin, a refusal included, carries `Access-Control-Allow-Origin`
  and lets the page read these answer headers: `Accept-Ranges`, `Allow`, `Content-Range`, `ETag`,
  `Retry-After` (sent with `503 not-ready`, `503 server-busy`, `503 height-busy` and `409 height-ahead`),
  `X-Umbra-Config-Hash`, `X-Umbra-Hash`, `X-Umbra-Height`, `X-Umbra-Version` and `X-Umbra-View`. A page of an origin
  the setting does not allow gets the answer a server without the setting gives, which its browser hides from it.
- **Without the setting** a preflight is answered `405` and no answer allows another origin, so the browser blocks
  every request a page of another origin makes. Such a deployment serves a web wallet through a proxy on the page's
  own origin, or its TLS front adds the same headers: `204` to a preflight with the methods and the request headers
  above, and on every answer `Access-Control-Allow-Origin`, `Access-Control-Expose-Headers` naming the answer headers
  above, and `Vary: Origin`.
- **The WebSocket** takes an upgrade from a page of any origin, with the setting or without: a browser asks nothing
  before one.
- No answer allows credentials: the routes use no cookies and no logins.

## The genesis check

Every manifest names the chain it serves, `genesis`: its genesis block's hash, 64 lower-case hex digits without `0x`.
For Preprod:

**Preprod genesis:** `df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b`

(read from block 0 of a recorded Preprod chain and from an UmbraDB database synced on Preprod; UmbraDB's own list of
networks, `src/ledger/networks.json`, holds the same hash.)

- A client compares the manifest's `genesis` with the chain it expects before it uses anything of the server. A
  manifest of another genesis is another chain's: a client does not mix its files with its own.
- Every query and masks request carries the wallet's genesis as `genesis=<64 hex digits>`. A server of another chain
  answers `410` with the code `chain-changed`; a request without it is `400 invalid-request`
  ([common/refusals.md](common/refusals.md#what-a-client-does)).

## Preprod's Dust era

`mod-dust` serves the current ledger era only ([dust/era.md](dust/era.md)). On Preprod it starts at height
**3,348,434**, the first block of ledger 9, which a Preprod server's `mod-dust` manifest gives as `eraFirstHeight`.

## First contact

A client's first requests to a server, with `$BASE` the base URL and `$GENESIS` the genesis it expects. Each states
the answer a server gives; the test below runs the same sequence.

1. `GET $BASE/shielded/manifest`: `200`, `Content-Type: application/json`, an `ETag`. The manifest parses
   ([common/manifest.md](common/manifest.md#what-a-client-refuses)): `format` 1, `profile.name` `ipir-sp-1`, and
   `genesis` is `$GENESIS`. Its `height` is `H`.
2. `GET $BASE/dust/manifest`: the same, its `height` `D`; on Preprod its `eraFirstHeight` is 3,348,434.
3. `GET $BASE/chain/parameters`: `200`, JSON with `height`, `globalTtl`, `shieldedRootTtl`, `dust`,
   `feePrices` and `parameters` ([common/parameters.md](common/parameters.md#the-route)).
4. `GET $BASE/shielded/H/manifest`: `200`, the manifest of `H`. `410 height-gone` when `H` left the window
   meanwhile: start again at 1.
5. `GET $BASE/shielded/file/date-map` with `If-Match: "<date-map.etag>"` of the manifest of 1: `200`, the whole
   date map, its `ETag` that `etag`, which a client computes again over the bytes with the manifest's `genesis`, era 0,
   `mod-shielded` and `date-map` ([common/public-files.md](common/public-files.md#the-etag)), and whose days are
   `date-map.entries` ([common/date-map.md](common/date-map.md#format)). `412` when a block changed it since: start
   again at 1.
6. `GET $BASE/shielded/H/masks/<name>/0/0?genesis=$GENESIS`, `<name>` the first name a wallet queries at a sync
   whose table holds records: `200`, 14,848 bytes, no `ETag` ([common/masks.md](common/masks.md#the-route)).
7. The same with another genesis: `410`, the code `chain-changed`, and a body with `latest` and `manifest`.
8. `POST $BASE/shielded/H/query/<name>?genesis=<another genesis>` with an empty body: `410`, `chain-changed`; the
   height is checked before the body.
9. The masks request of 6 without `genesis`: `400`, `invalid-request` in UmbraDB's envelope.
10. Steps 4 to 9 for `mod-dust` at `D`, with its first name queried at a sync whose table holds records.

A client then syncs as the index's "By task" says ([README.md](README.md#by-task)).

**The check.** `test/private-sync/first-contact.test.ts` runs this sequence against a test listener of both sync
modules over a recorded test chain, and, when `UMBRADB_PRIVATE_SYNC_SERVER` holds a base URL, against that server with
Preprod's genesis and era:

```sh
UMBRADB_PRIVATE_SYNC_SERVER=https://<host> npx vitest run test/private-sync/first-contact.test.ts
```

## A server of one's own

A client is built against a server its developer runs, for the network the client is built for:

- a Midnight node's WebSocket RPC, the core's `node` setting. The default is Blockfrost's Midnight RPC of the network,
  which asks for no node of one's own: `wss://rpc.midnight-<network>.blockfrost.io?project_id=<project id>`, with the
  id of a Blockfrost project of that network. The address holds the project's key: the configuration file that names
  it stays private. A node of one's own is given the same way (`ws://<host>:<port>`), and a sync from it is faster
  the nearer it is, since every block costs the node several requests;
- UmbraDB from a clone of this repository, its database synced from height 0 with the core modules
  `core-ledger-state` and `core-ledger-parameters` ([operator guide](../operator-guide.md#private-shielded-sync-mod-shielded)),
  and `core-dust-spends` and `core-dust-generations`, which the Dust submodules read: without them `mod-dust`
  publishes a manifest with no name ([operator guide](../operator-guide.md#private-dust-sync-mod-dust));
- the IPIR+SP add-on built on that machine with `npm run build:native`, which needs a Rust toolchain
  ([operator guide](../operator-guide.md#the-ipirsp-add-on-private-sync)); it answers on the machine's GPU when its
  probe passes there and on its cores otherwise, with the same bytes either way
  ([operator guide](../operator-guide.md#answer-backends));
- both sync modules enabled with every submodule: `mod-shielded` with `mod-shielded-commitments`,
  `mod-shielded-outputs`, `mod-shielded-nullifiers` and `mod-shielded-paths`; `mod-dust` with `mod-dust-spends`,
  `mod-dust-first-coins`, `mod-dust-paths` and `mod-dust-generation-paths`
  ([operator guide](../operator-guide.md#private-dust-sync-mod-dust)), each module given a `folder` of its own that
  holds nothing else, and each listed with its submodules in the configuration file's `modules` export: the `umbradb`
  command's build carries only the core modules
  ([operator guide](../operator-guide.md#private-shielded-sync-mod-shielded));
- on a database that already runs, the sync modules' entries start above its cursor, as any added entry's; whatever
  height they start at, `mod-shielded` serves from genesis and `mod-dust` from its era's first block
  ([operator guide](../operator-guide.md#private-shielded-sync-mod-shielded),
  [operator guide](../operator-guide.md#private-dust-sync-mod-dust));
- the module API listening (`listen.api`) behind TLS.

The modules start once the database is within their `startWithin` of the chain's head; until then every route
answers `503 not-ready` ([common/refusals.md](common/refusals.md#the-refusals)). A module whose folder holds what it
does not own refuses to start and removes nothing: its routes answer `503 not-ready`, its log says why, and it tries
again at each block ([operator guide](../operator-guide.md#private-shielded-sync-mod-shielded)).
