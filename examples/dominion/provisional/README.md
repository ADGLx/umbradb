# Provisional inclusion experiment

Use only for a reversible status message while the normal confirmation path runs. A suitable label is **Seen in block · awaiting confirmation**. Never unlock a build, grant a Worker, mark an order paid, change a timeout, resubmit or release a sponsor slot on this signal. Even a successful transaction might not carry the expected game receipt.

## Live module

The local module serves `GET /dominion/preview?identifier=0x…&after=…`. Supply a lowercase 33-byte identifier and the decimal snapshot height before submission. The result contains the configured world address and a nullable hint with provisional status, block height, block and transaction hashes, and remaining lifetime in milliseconds. Poll only while waiting for the submitted transaction. Clear on missing hints, errors, expiry or completion. Keep this endpoint local because URLs contain transaction identifiers.

The Base Command House polls every 800 ms in UmbraDB read mode. Look in the Midnight queue for **In block · awaiting confirmation** during a settlement. The separate observer below is for measurement only.

## Reproduce locally

Run from the UmbraDB root on Node 24 after building. The existing [full Preprod instance](../README.md) must be caught up on port 18682. The read-only gateway uses port 8790. The observer starts an independent PGlite child (admin on loopback 18685, historical replay on 18686). It submits nothing. The trace contains public identifiers and provisional observations. Keep it local.

```bash
export BASES=fdf098d6fae607a0b88bc6b216263aaed316dd84279a3ee61882e832482d3858
node_modules/.bin/vitest run examples/dominion/provisional/
node examples/dominion/provisional/replay-world.mjs 3948307
trace=$(mktemp)
node examples/dominion/provisional/observe.mjs 240 > "$trace"
node examples/dominion/provisional/report.mjs "$trace" --verify
node examples/dominion/provisional/faults.mjs "$trace"
```

For a real display-only watch, also export `PROBE_IDENTIFIER` (0x-prefixed 33-byte transaction identifier) and `PROBE_AFTER` (decimal finalized height before submission). Start before the block arrives. The observer prints a hint to stderr only for the supplied identifier on a transaction calling the specified world. It cannot attribute an individual call to one party in a merged transaction. No browser or game service consumes these events.

## Safety boundaries

- A temporary module copies headers, rollbacks and parsed transaction metadata over private process IPC. Parsing also occurs on ordinary finalized catch-up. Only a matching best header and parse above the supplied cursor are eligible. Parsing precedes queue placement, so a candidate may still be discarded without a callback.
- [The display filter](preview.ts) keeps at most 12 candidate blocks in memory. It suppresses failed, partial and ambiguous identifier matches. It drops hints on replacements, ancestor rollback, gaps, finality, commit, stream reset or expiry after 30 seconds. A silent upstream disconnect can leave the hint until expiry. The watcher refreshes expiry every 250 ms. After a reset start with a new view and reconcile finalized receipts independently.
- The filter has no confirmed state. Clearing means return to the original pending UI. Keep NightKit spendability, receipt binding, transaction outcome, segment, revision and price checks unchanged. Use the existing game journal for crash recovery.
- The benchmark replays parent-clock arrivals through the same filter with the world restriction disabled and identifiers selected from observed transactions. It measures the earliest possible hint, not browser delivery or pre-registered wallet coverage. It matches exact block and transaction hashes against GraphQL and the temporary commit, and requires an exact final-head event. Finality jumps and truncated samples can be excluded. The optional full check verifies the selected identifier, transaction hash, outcome and segments on PostgreSQL.
- A real fork is not required for the fault suite. The replay uses genuine chain data with deliberately injected candidate headers, rollback and late deliveries. The experiment does not establish production safety under every node failure.

## Observed on Preprod, 22 December 2026

In four minutes the probe found 18 eligible transactions. Of those, 17 across 13 blocks had complete timing pairs. All 17 beat both finality and GraphQL by at least five seconds. One candidate at height 3,949,170 was still pending at cutoff and was checked separately after finalization. All 18 matched the full indexer's finalized blocks, transaction hashes, identifiers and successful segments. No natural rollback occurred. Six synthetic cases per timed transaction passed, including delayed replays after invalidation.

| Interval in seconds, 17 transactions | Minimum | Median | p95 | Maximum |
|---|---:|---:|---:|---:|
| Best header callback to parsed hint | 0.140 | 0.238 | 0.465 | 0.465 |
| Hint to probe final-head callback | 8.864 | 12.942 | 19.468 | 19.468 |
| Hint to probe commit callback | 8.892 | 12.971 | 19.504 | 19.504 |
| Hint to GraphQL block subscription | 9.093 | 13.206 | 19.615 | 19.615 |

[Per-transaction timings](preprod-timings.json) are in milliseconds. Transactions in one block share observations. This is a small sample and p95 is the maximum by nearest rank. No live transaction called the configured world. A separate replay of an actual Base Command call at height 3,948,307 matched the transaction and exercised both simulated rollback and simulated finalization. It contributes no live timings.

The five-second target is credible for earlier feedback. Settlement, wallet readiness and construction remain unchanged. For end-to-end validation, watch a known order from submission on a controlled Preprod playthrough and measure the hint at the browser. Retain the original confirmation path regardless of the experiment's availability.

## Opening receipt preview

`GET /dominion/opening?receipt=0x…` takes a 32-byte receipt. On local Preprod,
a successful parsed world call makes that best block eligible for a pinned
`midnight_contractState` read. The node takes the unprefixed contract address
and the exact 0x-prefixed block hash. A single in-memory read is shared across
receipts per candidate. The route checks block membership again after the RPC.
A missing or incompatible state yields no preview. Finalized reads stay separate.

An account and deposit can persist across many blocks. The returned height
identifies the snapshot containing the receipt, not necessarily its first
appearance. Validate the receipt against the pending order and check the
finalized ledger independently before using any elapsed time.

On December 22, historical replay of the two one-Worker deposits at Preprod
heights 3949587 and 3949687 took 855 and 854 ms respectively for a cold
route read. Those timings exclude block delivery, polling and UI rendering.
Only the first deposit was at account revision 3. Neither replay measured
live player savings.
