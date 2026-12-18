# The ledger parameters

UmbraDB's core module `core-ledger-parameters` keeps the ledger parameters in force after each block and answers
them at one route (the [module guide](../../module-guide.md), "Ledger parameters"). A wallet reads it for two things:
how long the paths it synced stay valid (`shieldedRootTtl` for a shielded path; a Dust path, by the grace period
`dust.dustGracePeriodSeconds`, below), and the parameters it prices a transaction with (the fee prices and the rest
of the parameters).

## The route

`GET /chain/parameters?height=<height>`: the parameters in force after the block at `height`; with
no `height`, after the latest committed block. For example, Mainnet after block 3,617,806:

```json
{
  "height": "3617806",
  "globalTtl": "1209600",
  "shieldedRootTtl": "1209600",
  "dust": { "nightDustRatio": "5000000000", "generationDecayRate": "8267", "dustGracePeriodSeconds": "10800" },
  "feePrices": {
    "overallPrice": 10,
    "readFactor": 0.5714285714285714,
    "computeFactor": 0.5714285714285714,
    "blockUsageFactor": 0.5714285714285714,
    "writeFactor": 2.2857142857142856
  },
  "parameters": "0x6d69646e696768743a6c65646765722d706172…"
}
```

Integers are decimal digits in a string; the fee prices are JSON numbers; `parameters` is `0x` and lowercase
hexadecimal.

| Refusal | Status | `error.code` |
|---|---|---|
| A height above the latest committed one | 400 | `height-ahead` |
| A height the server stores no parameters for (before the module started, after it stopped) | 404 | `height-not-stored` |
| A height that is not an integer from 0 | 400 | `invalid-request` |

## The values

| Field | Unit | What it is |
|---|---|---|
| `height` | block | The block the parameters are in force after; they govern the next block |
| `globalTtl` | seconds | The ledger parameter `global_ttl`, as the parameters hold it: how long the ledger keeps the Dust trees' past roots, and the longest an intent may live (below) |
| `shieldedRootTtl` | seconds | How long a shielded path's root stays accepted after its block: 3,600 under ledger 8, `global_ttl` from ledger 9 on (below) |
| `dust.nightDustRatio` | specks per star | A Night output's Dust cap: the specks each of its stars generates at most (`night_dust_ratio`) |
| `dust.generationDecayRate` | specks per star per second | How fast that Dust is generated, and lost once the Night is spent (`generation_decay_rate`) |
| `dust.dustGracePeriodSeconds` | seconds | How far before its block a Dust spend's declared time may be (`dust_grace_period`) |
| `feePrices.overallPrice` | DUST | The price of a full block in the average cost dimension |
| `feePrices.readFactor`, `computeFactor`, `blockUsageFactor`, `writeFactor` | — | Each cost dimension's factor; their mean is 1 |
| `parameters` | bytes | The whole parameters, the ledger's tagged serialization (`midnight:ledger-parameters[v8]:` under ledger 9, `[v5]:` under ledger 8) |

The ledger holds each fee price as a fixed-point number, an integer over 2^64; `feePrices` gives each as the ledger
package gives it to JavaScript (`LedgerParameters.feePrices`), and `parameters` holds them exactly.

## What `shieldedRootTtl` and `globalTtl` mean for a path

A shielded spend proves its coin against a root of the zswap commitment tree, and the ledger accepts the root while it
is among the roots of the last `shieldedRootTtl` seconds: at the end of each block it keeps the roots whose block time
is within that window of the block's time. So a path that leads to h's root can be spent until a block more than
`shieldedRootTtl` seconds after h's block time ends. A wallet whose path leads to an older root assembles it again
against a root still accepted: from public data and, when its coin's group was full at its read, the record it holds,
with no call; recommended, the root of its most recent sync
([../shielded/path.md](../shielded/path.md#the-root-a-spend-states)). A read made right before the spend is allowed,
and shows the server the spend that follows.

The ledger parameter `global_ttl` (`globalTtl`) is how long the ledger keeps the Dust trees' past roots, and bounds an
intent's time to live (at most its block's time plus `global_ttl`), under every ledger. A Dust spend is checked
against one root of each Dust tree, not any root of that window: the one in force at the time the spend declares,
which may be at most `dustGracePeriodSeconds` before the block that holds it. So a Dust path stays usable while its roots are
those in force at a time the spend may still declare: the grace period, not `global_ttl`, is the limit that binds.

- Under ledger 9 the zswap roots are kept `global_ttl` too, so `shieldedRootTtl` equals `globalTtl`. Mainnet, Preprod
  and Preview hold 1,209,600 s (14 days).
- Under ledger 8 the zswap roots were kept 3,600 s, fixed in the ledger's code, whatever the parameter held, so a
  ledger 8 height answers `shieldedRootTtl` 3,600, and `globalTtl` the parameter (1,209,600 on Preprod from block 0).

## What the Dust parameters are for

A Dust coin's value is computed, not stored: from its creation it grows by `generationDecayRate` specks a second for
each star of its backing Night, up to `nightDustRatio` specks a star; once the Night is spent it falls at the same rate
to 0. A wallet needs them to know what its Dust coins are worth now (the ledger package's `DustLocalState` and
`updatedValue` take them as `DustParameters`), and to declare a spend's time within `dustGracePeriodSeconds` of the
block that will hold it.

## How the fee prices price a transaction

The ledger charges a transaction's fee in Dust: its cost in the ledger's cost dimensions (from the cost model in the
parameters), normalized to the block limits (also in the parameters), priced by the fee prices. A wallet does not
compute this itself; it deserializes `parameters` with the ledger package of the chain's ledger and asks the
transaction:

```ts
const parameters = LedgerParameters.deserialize(bytesOf(answer.parameters));
const fee = transaction.feesWithMargin(parameters, 3); // in specks, allowing for prices rising over 3 blocks
```

The ledger adjusts the fee prices at the end of every block with transactions. `fees(parameters)` is the fee at these
prices; `feesWithMargin` allows for the prices rising for the given number of blocks, at most
`LedgerParameters.maxPriceAdjustment()` times a block (the number is an exponent). Both are exact only for a proven
transaction.

When a wallet reads the parameters is its choice; the server requires no read at any time.

- **Recommended: the parameters of its last sync.** A wallet reads the route at each sync and prices a transaction
  with those parameters and `feesWithMargin`, the number of blocks covering those since that read as well as those
  until the transaction is included, so the margin grows with the time since the sync.
- **A read before a transaction.** A read made right before a transaction is built gives the latest prices, and shows
  the server, by its time, that a transaction follows from that connection.

## Vectors

`test/private-sync/vectors/parameters/parameters.json`: the route's answer at real heights of Mainnet, Preview and
Preprod, under ledger 9 and ledger 8, with the whole parameters each was computed from.
