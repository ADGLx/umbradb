# A shielded output's ciphertext

Each shielded (zswap) output on chain has a commitment and, unless its sender left it out, a ciphertext for its
recipient: the output's coin encrypted to the recipient's encryption public key. UmbraDB stores both with the output's
ledger event, in `core_ledger_state.zswap_outputs` (the [module guide](../../module-guide.md), "Ledger events"):
`commitment` (32 bytes), `evidence` (the kind of evidence the output carries) and `ciphertext` (224 bytes, or null).

## The evidence kinds

| `evidence` | The ledger's `ZswapPreimageEvidence` | `ciphertext` | What a wallet does with it |
|---|---|---|---|
| `ciphertext` | `Ciphertext(CoinCiphertext)` | 224 bytes, below | Tests whether the output is its own with element 0, and, if it is, reads the coin from elements 1 to 5 |
| `none` | `None` | null | Nothing: the output cannot be found by trying a key. Either a contract owns it (its coin goes to the contract, which claims it in the same transaction), or the sender gave the coin to its recipient another way, and the recipient's wallet must already know the coin to recognize its commitment (the ledger's `ZswapLocalState.watchFor`) |
| `public` | `PublicPreimage { coin, recipient }` | null | Reads the coin and the recipient in the clear. Only the ledger's shielded treasury payment makes such outputs, and it is disabled in every ledger UmbraDB carries (v8, and v9 as runtimes 2.0, 2.1.0 and 2.1.100 build it), so no stored output has it today |

Every other kind of event has `evidence` and `ciphertext` null. The table's constraints hold this: `evidence` is set
exactly for `zswap-output` rows, and `ciphertext` exactly when `evidence` is `ciphertext`, at 224 bytes.

## The 224 bytes

| Offset | Bytes | Part | Holds |
|---|---|---|---|
| 0 | 32 | Point | The sender's one-time point `G × y` on Jubjub (the curve embedded in BLS12-381), in its 32-byte compressed encoding: `v` little-endian, the sign of `u` in the top bit of the last byte |
| 32 | 32 | Element 0 | `Poseidon(k, 0) + 0`: it encrypts zero, so it equals the first pad. The wallet's test of whether the output is its own |
| 64 | 32 | Element 1 | `Poseidon(k, 1) + nonce[31]`: the coin nonce's last byte |
| 96 | 32 | Element 2 | `Poseidon(k, 2) + nonce[0..31]`: the nonce's other 31 bytes, as a little-endian integer |
| 128 | 32 | Element 3 | `Poseidon(k, 3) + type[31]`: the token type's last byte |
| 160 | 32 | Element 4 | `Poseidon(k, 4) + type[0..31]`: the token type's other 31 bytes, as a little-endian integer |
| 192 | 32 | Element 5 | `Poseidon(k, 5) + value`: the coin's value, a 128-bit integer |

- Each element is an integer modulo the BLS12-381 scalar field's prime
  `p = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001`, written as 32 bytes little-endian, and
  each `+` is addition modulo `p`.
- The pads: with the recipient's encryption secret `x`, `k* = point × x`, `k = Poseidon(k*.u, k*.v)` (the ledger's
  `transient_hash` of the two coordinates), and the pad of element `i` is `Poseidon(k, i)`. Subtracting the pads gives
  the plaintext; element 0's plaintext is 0 for the recipient and, for any other key, a random-looking element, so a
  test of all 32 bytes has a negligible chance of a false match, and a test of fewer bytes matches by chance about once
  in `2^(8 × bytes)`.
- The order of the plaintext elements is the ledger's field representation of the coin
  (`coin_structure::coin::Info`: nonce, token type, value; a 32-byte value takes two elements, its last byte first).
- The ledger's own serialization of the event holds the same point and elements, but each element as a SCALE compact
  integer (33 bytes or fewer), not as 32 fixed bytes; the 224-byte form above is UmbraDB's, fixed-size so that it can
  be cut by offset.

## Test vector

[`test/private-sync/vectors/output-ciphertext/`](../../../test/private-sync/vectors/output-ciphertext/) holds real outputs
of Preprod: for each, its height, transaction and event index, commitment, evidence kind and ciphertext, and, for one
of them, the ciphertext split into its point and six elements. A test checks the vector against the vendored ledger
package's reading of each output's event.
