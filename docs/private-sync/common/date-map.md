# Date map

A wallet that knows its date (when it was created, or the date a restore starts from) syncs from that date on instead of
from the start: the date map gives, for each day, where each of its module's files was at the day's first block. It is
`GET …/<height>/file/date-map` (as of a height) and `GET …/file/date-map` of each sync module, an append-only public
file ([public-files.md](public-files.md)), read whole. The server's code is `src/private-sync/tables/files/date-map.ts`;
its reader (`decodeDateMap`, `dateMapDay`, `dateMapPointer`) imports nothing of Node.js and no package. The file imports
two files of its folder, `checks.ts` and `leb128.ts`, which import nothing, so a Web wallet copies the three files as
they are.

## Format

| Bytes | Hold |
|---|---|
| 0 to 7 | **T0**: u64, little-endian, seconds since 1970-01-01 UTC, rounded down. The time of the module's first block: genesis for `mod-shielded`, the ledger era's first block for `mod-dust` |
| Then, per day j = 0, 1, … | A **pair** of unsigned LEB128 integers, one per counter of the module: for day 0 the counters themselves (0 and 0), for each later day their growth since the day before |

| Module | First counter | Second counter |
|---|---|---|
| `mod-shielded` | Commitments: the tree position of the output (the entry of `commitments`) | Nullifiers: the entry of `nullifiers` |
| `mod-dust` | Spends: the entry of `spends` | First coins: the entry of `first-coins` (the generation index) |

- **Unsigned LEB128**: 7 bits a byte, low bits first; the high bit is set on every byte but the last. 0 is `00`, 127
  `7f`, 128 `80 01`, 300 `ac 02`. A value is written in its shortest form only: a last byte of `00` after others is
  refused, as is a value past 2^64 − 1. A pair took 2 to 5 bytes on Mainnet's chain up to height 3,610,536.
- **The days.** The pair's index is its day: day j starts at T0 + 86,400 j. A day with no block has a pair of zeros.
  The manifest's `date-map.entries` is the count of days, and its `etag` the file's.
- **A block's time** is whole seconds since 1970-01-01 UTC, rounded down: a block at 12:00:00.999 is at 12:00:00, so
  two servers place every block in the same day.
- A network whose genesis block has time 0 (a local test network can have one) gets, at its second block, a date map
  of 20,776 days in late 2026, 41,550 bytes of pairs of zeros: correct by the format, and read whole once.
- A file shorter than T0 and one pair, or one that ends inside a pair, is not a date map.

## The pointer of a day

**Pointer j** is the counters before the first block whose time is on or after T0 + 86,400 j: the first entry of that
block in each file. It is the sum of pairs 0 to j.

A wallet with date D (seconds since 1970-01-01 UTC):

1. reads the whole date map and sums its pairs into pointers;
2. takes day j = ⌊(D − T0) / 86,400⌋, kept within 0 and `entries` − 1 (a date before T0 is day 0, a date after the
   last day is the last day);
3. downloads each file from pointer j to the end: for `mod-shielded`, `commitments` from entry p₀ (byte 36 × p₀) and
   `nullifiers` from entry p₁ (byte 7 × p₁); for
   `mod-dust`, `spends` from the chunk holding entry p₀ and `first-coins` from entry p₁.

It misses nothing: no output is addressed to a wallet before the wallet exists, and no coin of it is spent before the
coin exists. It downloads at most one day more than it needs. A wallet with no date starts at 0. For `mod-dust` the
era's start applies too: a date before T0 is day 0.

### What a date tells the server

The date map is read whole, so reading it tells nothing. A wallet that then downloaded from its exact pointer would
tell the server its date to within a day. So a wallet **starts a random number of days before its day**: we suggest a
whole number r drawn uniformly from 0 to 30 by a cryptographic source, freshly at each first sync and never stored,
one r for every file of both modules (two independent draws would narrow the date to where both ranges meet), and
the start day max(0, j − r). Most wallets start at 0 (no date) or within the last few days (a returning wallet), so a
start in between tells the server little, and a fresh r at each first sync keeps two of them from matching. It costs
little: on Mainnet the 30 days up to height 3,610,536 added 5,714 commitments (206 KB) and 2,865 nullifiers (20 KB of
their file).

With the server's reader, the start is one call: `dateMapPointer(map, D, r)` is pointer max(0, j − r), where each
file's download begins.

```ts
const map = decodeDateMap(bytes); // the whole file/date-map
const [first, second] = dateMapPointer(map, D, r); // D: seconds since 1970-01-01 UTC; r: drawn at this first sync
```

r is a whole number from 0, and 0 when left out (no step back). The reader draws nothing: the wallet draws r.

## A worked example

T0 = 1,000 (not a day's start), so day j starts at 1,000 + 86,400 j. The blocks, with the counters before each:

| Block | Time | Counters before | Writes |
|---|---|---|---|
| 0 | 1,000 | 0, 0 | T0 `e8 03 00 00 00 00 00 00`, day 0 `00 00` |
| 1 | 50,000 | 3, 1 | |
| 2 | 87,399 | 4, 2 | (one second before day 1) |
| 3 | 87,400 | 5, 2 | day 1 `05 02` (the first block on or after 87,400) |
| 4 | 87,401 | 9, 2 | |
| 5 | 260,205 | 12, 300 | day 2 `07 aa 02` (growth 7 and 298; day 2 had no block), day 3 `00 00` |
| 6 | 260,300 | 12, 300 | |

The file is `e8030000000000000000050207aa020000` (17 bytes); its pointers are (0, 0), (5, 2), (12, 300), (12, 300).
A wallet of date 100,000 takes day 1 and starts at (5, 2); one of date 10^9 takes day 3, the last.

On Mainnet, at height 3,610,536: `mod-shielded`'s date map has 254 days from genesis (03:17:00 UTC on 2026-03-17,
a day and a half before block 1) in 546 bytes, and pointer 252 is 38,053 commitments and 18,900 nullifiers;
`mod-dust`'s has 19 days from the era's first block, 3,346,139, in 98 bytes.

## How a server writes it

The date map follows from the chain alone, so every server writes the same bytes. At each block, in chain order, a
module:

1. takes the block's step from the writer, `DateMapWriter.block(time, counters before the block)`;
2. appends the step's bytes to the file at the block's height (most blocks have none);
3. commits the step (`step.commit()`).

The writer moves on only at the commit. A block whose append failed is given again once the file is opened again, and
gives the same bytes. A module that starts, or that opened the file again after a failed append, may instead resume a
writer from the file's bytes (`DateMapWriter.resume`) and give again every block after the file's height.

## Vectors

In [`test/private-sync/vectors/date-map/`](../../../test/private-sync/vectors/date-map/), each a JSON file of the
chain's blocks (`[height, time, first counter before, second counter before]`), the date map's bytes in hex, the
pointers they decode to, and lookups (`[date, day, first, second]`):

- [`small.json`](../../../test/private-sync/vectors/date-map/small.json): the worked example above.
- [`generated.json`](../../../test/private-sync/vectors/date-map/generated.json): 60 generated blocks over 25 days,
  eight of them without a block, with blocks exactly at a day's start and one second before it.
- [`mainnet-shielded.json`](../../../test/private-sync/vectors/date-map/mainnet-shielded.json) and
  [`mainnet-dust.json`](../../../test/private-sync/vectors/date-map/mainnet-dust.json): Mainnet's chain for each
  module, read from an UmbraDB database by
  [`recorded-chain.sql`](../../../test/private-sync/vectors/date-map/recorded-chain.sql). Their blocks are those a
  writer needs: the first, the block before and the block at each day's start, and the last; their pointers are the
  database's own count. Each file's `source` names the database, the heights and the kinds it was read with; the
  database was synced by an earlier build, which kept every ledger event in one table, and the query then read that
  table.

`recorded-chain.sql` reads a database of this build. It counts four kinds of event, each in the table that stores it:

| Kind | Table | Heights it counts |
|---|---|---|
| `zswap-output` (commitments) | `core_ledger_state.zswap_outputs` | Any `core-ledger-state` stored |
| `zswap-input` (nullifiers) | `core_ledger_state.zswap_inputs` | Any `core-ledger-state` stored |
| `dust-spend-processed` (spends) | `core_dust_spends.spends` | Ledger 9 and later, where `core-dust-spends` ran |
| `dust-initial-utxo` (first coins) | `core_dust_generations.first_coins` | Ledger 9 and later, where `core-dust-generations` ran |

It refuses, with an error and no row, any other kind; a kind whose table the database lacks; a range with a height
that no configuration entry of the kind's module covers; a range with a ledger 8 height for a Dust kind, since no table
holds ledger 8's Dust events; and a first or last height with no stored block. So `mod-shielded`'s counters are read
from genesis, and `mod-dust`'s from the first block of the ledger 9 era, as the two Mainnet files are.
