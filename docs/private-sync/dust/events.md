# The Dust events as stored values

UmbraDB stores what each Dust event of ledger 9 or a later ledger holds as values, so no reader decodes the ledger's
serialization. Two core modules write them (the [module guide](../../module-guide.md), "Dust event values"):

| Module | Table | One row per |
|---|---|---|
| `core-dust-spends` | `core_dust_spends.spends` | Dust spend (`dust-spend-processed`) |
| `core-dust-generations` | `core_dust_generations.first_coins` | first coin (`dust-initial-utxo`) |
| `core-dust-generations` | `core_dust_generations.updates` | generation update (`dust-generation-dtime-update`) |

Each row is keyed `(height, tx_index, event_index)`: the block, the transaction's index in it, and the event's number
among that transaction's events (every kind but contract logs counted, from 0, in emission order), the same numbering
as `core-ledger-state`'s ledger event tables. Key order is chain order. Contract logs are not counted: a client
that numbers a transaction's events from the ledger's own list skips them, or its numbers differ from the stored ones
after the first contract log.

## The era

The node's fork from ledger 8 to ledger 9 wipes the on-chain Dust state, so nothing of ledger 8's Dust exists after it:
no coin, nullifier or generation record. The modules store the Dust events of ledger 9 and later only; ledger 8's are
not stored.

| Network | Era's first height | At that height |
|---|---|---|
| Mainnet | 3,346,139 | Both trees empty; its first 150 first coins come at 3,346,148 |
| Preprod | 3,348,434 | 100 first coins in the block itself |
| Preview | 1,572 | Both trees empty |

At the era's first height, commitment positions and generation indexes start again from 0, and each rises by one per
event that appends to its tree: first coins and spends share the commitment tree's positions, in chain order; only
first coins append to the generation tree.

## Encodings

- A field element (a key, a nonce, a commitment, a nullifier): 32 bytes, the element little-endian.
- An initial nonce and a generation leaf: the ledger's 32 bytes as they are.
- A time: whole seconds since 1970-01-01T00:00:00Z.
- A Dust value or fee: specks (a `u128`, stored as `numeric`); a Night value: stars (a `u128`).
- A position or an index: its number from 0 (`bigint`).

## A spend

A Dust coin spent to pay a fee, and the coin it became. A wallet derives its next coin from the declared time, the fee
and the new coin's position.

| Column | Holds | From the ledger's event |
|---|---|---|
| `nullifier` | The spent coin's nullifier | `nullifier` |
| `declared_time` | The time the spend declared | `declared_time` |
| `fee` | The fee paid, in specks | `v_fee` |
| `commitment` | The new coin's commitment | `commitment` |
| `commitment_index` | The new coin's position in the Dust commitment tree | `commitment_index` |

## A first coin

The first Dust coin of a Night output, and the generation record the same event appends for that Night. The coin's
owner is the record's owner, and its initial nonce the record's nonce. Its `seq` is always 0 and is not stored. The
event carries the coin's and the record's owner and nonce, and the `seq`, separately; `core-dust-generations` checks
that they agree before it stores the row (below, "What a stored row holds to").

| Column | Holds | From the ledger's event |
|---|---|---|
| `initial_value` | The coin's initial value, in specks | `output.initial_value` |
| `owner` | The owner's Dust public key | `output.owner` (= `generation.owner`) |
| `nonce` | The coin's nonce, `dust_first_nonce(initial_nonce, owner)` | `output.nonce` |
| `initial_nonce` | The Night output's initial nonce | `output.backing_night` (= `generation.nonce`) |
| `creation_time` | The coin's creation time: the block's time, or a cNIGHT entry's observed time | `output.ctime` |
| `commitment_index` | The coin's position in the Dust commitment tree | `output.mt_index` |
| `commitment` | The coin's commitment, computed: the ledger's `dust_commitment` of the output | — |
| `generation_index` | The record's index in the generation tree | `generation_index` |
| `night_value` | The record's Night value, in stars | `generation.value` |
| `generation_leaf` | The record's leaf in the generation tree, computed (below) | — |

The record's `dtime` (`generation.dtime`) is not stored: every record is created unspent, so it is null, and
`core-dust-generations` stops at a first coin whose `dtime` is set.

## A generation update

A generation record rewritten in place: its `dtime` is set when its Night is spent (or its cNIGHT entry destroyed), so
its leaf changes. The tree is not append-only: a wallet that holds a record's leaf or path reads the updates since.

| Column | Holds | From the ledger's event |
|---|---|---|
| `generation_index` | The record's index, read from the event's insertion path (below) | `update.path` |
| `dtime` | The record's new `dtime`: when its Night was spent | `update.leaf.1.dtime` |
| `generation_leaf` | The record's new leaf, as the event carries it; checked to equal the record's hash (below) | `update.leaf.0` |

The record's Night value, owner and nonce (`update.leaf.1.value`, `.owner`, `.nonce`) are its first coin's, and are
not stored again: read them from the first coin of the same `generation_index` stored at or after the first height of
the update's era (the index is reused in each era), at or before the update's height.

- The index: the path has 32 entries from the leaf up, and entry k goes right (`goes_left` false) exactly where bit k
  of the index is set.

## What a stored row holds to

The ledger makes some of an event's values agree with each other. `core-dust-generations` checks them for every first
coin and generation update before it stores the block's rows; an event that breaks one stops the module at that block,
which is then not stored, with a message naming the event and the field. So every stored row holds to them:

| Row | Holds to | Field of the ledger's event that breaks it |
|---|---|---|
| First coin | The record's owner is the coin's | `generation.owner` |
| First coin | The record's nonce is the coin's initial nonce | `generation.nonce` |
| First coin | The coin's `seq` is 0 | `output.seq` |
| First coin | The record's `dtime` is null | `generation.dtime` |
| Generation update | The record has a `dtime` | `update.leaf.1.dtime` |
| Generation update | A first coin of its index is stored in its era | `update.path` |
| Generation update | The record's Night value, owner and nonce are that first coin's | `update.leaf.1` |
| Generation update | The path has the generation tree's 32 entries | `update.path` |
| Generation update | The carried leaf is the record's hash | `update.leaf.0` |

The ledger adapter, which reads each event for every server, only checks each value's form (an integer in its range,
a field element, 32 bytes, a time in whole seconds), so a server without `core-dust-generations` applies such a block as
the ledger gives it. A value in another form does not stop that server either: the adapter carries its reason, naming
the field, in place of the event's values, and both Dust modules stop at that block with the reason. No real event
has been found so.

## The generation leaf

A record's leaf is the ledger's `merkle_hash` of it (`ledger/src/dust.rs`, `DustGenerationInfo`): `transient_hash`
over five field elements, the record's field representation, then `upgrade_from_transient`, which gives 32 bytes
whose byte 31 is 0.

| Element | Value |
|---|---|
| 1 | The Night value |
| 2 | The owner |
| 3 | The initial nonce's byte 31 |
| 4 | The initial nonce's bytes 0 to 30, as a little-endian integer |
| 5 | `dtime` in seconds, or 2^64 − 1 (the ledger's `Timestamp::MAX`) while unspent |

The tree's own node for a leaf is `degrade_to_transient` of these 32 bytes (bytes 0 to 30 as a field element). Built
from the stored leaves, with an empty subtree hashed as 0, the generation tree has the root
`core_ledger_state.dust_generation_tree` stores for the height (its last row at or below it); so does the commitment
tree, from the first coins' and the spends' commitments at their positions (`dust_commitment_tree`).

## Test vector

[`test/private-sync/vectors/dust-events/`](../../../test/private-sync/vectors/dust-events/) holds real events of
Preprod and Mainnet, first coins, spends and generation updates: for each, its place, the event's own bytes and the
values the modules read from it (a first coin's `dtime` and an update's record included, which the tables leave
out), and, for one first coin, the five elements its leaf hashes. A test checks the vector against each
vendored ledger 9 package's reading of the bytes and against the ledger's hash.
