# Preprod shadow measurements · 22 December 2026

The dominant observed delay was chain finality. Across 30 matched transactions, the median paired advantage for the local transaction-only indexer was **89 ms**. That figure measures feed arrival and read timing on this host. It does not predict a change in end-to-end player wait.

## Five-minute live comparison

UmbraDB at commit `88ee7f3f` with the PGlite transaction profile, started at 3,948,150. The observer used the existing local gateway for both RPC and GraphQL. No transactions were submitted. [Raw observations](preprod-3948166.jsonl) contain public block/transaction hashes, local monotonic times in milliseconds, durations and sizes. Recompute with `node examples/dominion/report.mjs examples/dominion/preprod-3948166.jsonl`.

| Observed interval (ms) | n | Median | p95 | Max |
|---|---:|---:|---:|---:|
| Pending pool observation to best head | 29 | 4,067 | 12,856 | 16,981 |
| Best head to finalized head | 42 | 13,533 | 23,172 | 26,527 |
| Finalized head to GraphQL transaction in block subscription | 30 | 246 | 411 | 411 |
| Finalized head to UmbraDB transaction in block response | 30 | 162.5 | 199 | 199 |
| GraphQL arrival minus UmbraDB arrival, paired by transaction | 30 | 89 | 258 | 258 |
| UmbraDB local block request | 42 | 8 | 12 | 13 |
| GraphQL Base Command contract state request | 49 | 575 | 658 | 1,034 |

- Medians average the two middle samples for even counts. p95 uses nearest rank. Different rows have different populations. Do not add the percentiles.
- The observer samples pending extrinsics every two seconds and matches their digests to extrinsics in observed best blocks. This misses short-lived entries and excludes time before first observation. It cannot identify a player's signing or exact submission time. The pool covers the whole network. It is a separate population from the matched Midnight transactions.
- New and finalized header timestamps are local message arrivals. The observer checks the canonical header roots, groups by hash and excludes startup and incomplete groups (five in this run). Complete blocks ran from 3,948,166 to 3,948,207. Thirty regular transactions appeared on both feeds in 16 of these blocks. Transactions in the same block share a latency sample. No unmatched UmbraDB transaction occurred in a complete group.
- GraphQL subscribes to blocks including transaction hashes. UmbraDB polls the local head every 200 ms then fetches the block. Feed delivery can precede the separate RPC finality notification. The differences include transport and scheduling. Production Dominion's additional status and segment reads are outside this comparison.
- GraphQL state requests used the active v10 world every six seconds and read the entire state. The transaction-only profile deliberately skips ledger execution. Full replay, wallet readiness, sponsor limits, proof work, journal reconciliation and the game's own polling interval are separate costs.

## Decoder replay

At block 3,948,166 the last action was at 3,948,165. The 35,956-byte public state contained 9 accounts, 179 receipts, 38 deposits, 9 sites and one troop. All 236 keyed lookups returned a record. The Ledger 9 implementation also deserialized the public Zswap and ledger parameter bytes.

| Local worker interval (ms) | n | Median | p95 | Max |
|---|---:|---:|---:|---:|
| Reload identical bytes and read economy, including first worker startup | 40 | 9.302 | 11.259 | 139.151 |
| Warm keyed record lookup including worker messaging | 236 | 0.083 | 0.203 | 1.727 |

This replay excludes database, HTTP and chain time. For a fresh sample, save the GraphQL JSON response to the following read and run `node examples/dominion/snapshot.mjs /path/to/response.json` with Node 24.

```graphql
query Snapshot($address: HexEncoded!) {
  block { hash height protocolVersion ledgerParameters }
  contractAction(address: $address) {
    state zswapState transaction { block { hash height protocolVersion } }
  }
}
```

## Full PostgreSQL replay

The [published Preprod snapshot](https://snapshots.umbradb.zkdojo.com/) for build `07fe26334` at 3,940,578 passed its advertised SHA-256 (`a6e85cc544882b7e5cb2259fe8a69f61bfff12f7e16f02a03c105bc1002c8fb4`) and UmbraDB's restore checks. PostgreSQL 18 ran with two CPUs, 4 GiB and a private Unix socket. After restore, catch-up to 3,948,410 took about 11 minutes. This is startup time.

During replay, `watch.mjs` subscribed at 3,940,608 and received both the world notification and the filtered transaction for 3,948,307. The first parity probe encountered a newer GraphQL action while the local index was behind. The equality check refused the pair. At 3,948,411, `verify.mjs` matched the anchored block, latest action, serialized contract and parameters. The client obtained the filtered Zswap bytes from GraphQL for that action and deserialized the bundle. This checks compatibility, not independent Zswap reconstruction.

| Warm loopback API call (ms) | n | Median | p95 | Max |
|---|---:|---:|---:|---:|
| Full state and parameters | 40 | 2.616 | 6.060 | 8.896 |
| Commander account | 40 | 1.613 | 2.760 | 12.765 |
| Construction data with Zswap cache hit | 40 | 2.448 | 4.801 | 8.481 |
| Transaction by identifier | 40 | 2.491 | 4.345 | 8.062 |
| Public wallet snapshot | 40 | 1.978 | 4.081 | 6.299 |
| Public wallet changes since snapshot | 40 | 1.118 | 2.524 | 8.605 |

One address and one world were used. These are sequential reads including HTTP, JSON decoding and normal database access. They do not include a cold state worker or first Zswap fetch. The wallet delta represents a quiet interval. No private balances or NightKit readiness were measured.

## Same-state comparison

`paired.mjs` ran 20 sequential pairs, each starting with a GraphQL head and state read and then requesting the same height from the full local API. The state bytes, action block hash and requested block hash agreed on all 20. No height was ahead of UmbraDB in this run. Median paired savings were 353.921 ms. These measurements include the network trip to the remote provider through the gateway. They do not isolate the cache's contribution from network and database differences.

| State request (ms) | n | Median | p95 | Max |
|---|---:|---:|---:|---:|
| GraphQL | 20 | 358.842 | 823.214 | 834.727 |
| UmbraDB | 20 | 5.002 | 7.638 | 16.669 |
| Paired savings | 20 | 353.921 | 818.516 | 829.373 |

## Full profile at the live head

After catch-up, the same observer ran for 150 seconds against PostgreSQL with ledger execution, the restored modules and the two new modules. The [second sample](preprod-3948416.jsonl) contains 21 complete blocks, 3,948,416 through 3,948,436, with 18 matching regular transactions in nine blocks, zero unmatched UmbraDB transactions and six incomplete or startup groups. The paired state comparisons overlapped this sample.

| Observed interval (ms) | n | Median | p95 | Max |
|---|---:|---:|---:|---:|
| Pending pool observation to best head | 18 | 4,700.5 | 9,113 | 9,113 |
| Best head to finalized head | 21 | 13,530 | 19,195 | 20,039 |
| Finalized head to GraphQL transaction in block subscription | 18 | 285 | 446 | 446 |
| Finalized head to full UmbraDB transaction in block response | 18 | 524 | 627 | 627 |
| Local block request | 21 | 4 | 7 | 8 |
| GraphQL state read | 24 | 354 | 695 | 698 |

The full local feed arrived a median **137 ms later** on matched transactions. This poll-based measurement includes up to a nominal 200 ms polling delay. No speedup in finality or in live pushed confirmation was established. The two profiles ran at different times, so differences cannot be assigned solely to ledger execution. Before switching a settlement operator, measure pushed outcomes against the existing GraphQL observer for the same submitted identifiers, plus the time until NightKit can spend the new output. The clearest measured win is the local state read.
