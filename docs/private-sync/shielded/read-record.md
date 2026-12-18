# The read record: an output's coin, read by PIR

A wallet that matched an entry of `file/commitments` in its scan ([scan.md](scan.md)) reads the output's **read
record** at the entry's position, from the table of the name `commitments`, by PIR: the server answers a whole row of
the table and cannot tell which record the wallet wanted. The record holds what the scan did not give: the coin's
messages, and enough of the commitment to confirm that the coin is the wallet's. The submodule
`mod-shielded-outputs` (`src/features/mod-shielded-outputs/`) gives the table's records from the stored outputs
([output-ciphertext.md](output-ciphertext.md)); `mod-shielded` builds, follows and serves the table
([../common/table-layout.md](../common/table-layout.md)). The manifest's `commitments` carries both parts: the file
(`fileBytes` 36, `entries`, `etag`) and the table (`tableBytes` 98, `tables`, `rows`, `cols`); the table holds
`entries` records.

## The record

98 bytes, record p for tree position p:

| Bytes | Hold |
|---|---|
| 0 to 15 | The output's commitment's first 16 bytes |
| 16 | Element 1's low byte: the message is the nonce's last byte |
| 17 to 48 | Element 2, all 32 bytes: the nonce's other 31 bytes |
| 49 | Element 3's low byte: the token type's last byte |
| 50 to 81 | Element 4, all 32 bytes: the token type's other 31 bytes |
| 82 to 97 | Element 5's low 16 bytes: the value |

- Element i of the ciphertext is `Poseidon(k, i) + m_i` in the BLS12-381 scalar field, 32 bytes little-endian. A wallet
  computes every pad `Poseidon(k, i)` from the entry's point, so a message of b bytes needs only its element's low b
  bytes. A message of 31 bytes plus its pad passes the field's prime about once in 200, and only the top byte would
  tell: elements 2 and 4 are kept whole.
- **An output with no ciphertext** (a contract owns it, or its sender left the ciphertext out) has the commitment's 16
  bytes and 82 zero bytes. A wallet takes no coin from it; one that knows such a coin another way can still confirm its
  commitment at the position. Its entry in the file is zeros, so no scan matches it.
- Not in the record: the position (it is the record's key), the point and element 0 (the file's entry has them), the
  whole commitment (the wallet recomputes it), the coin's nullifier, and the output's height or transaction.
- The code: `readRecord(commitment, ciphertext | null)`, `readRecordParts(record)` (the 16 bytes, and the shortened
  elements or none) and `rebuildElements(shortened, pads)` in `src/private-sync/tables/shielded.ts`, which imports
  nothing of Node.js.

## Where record p lies

Its key is the tree position p, the entry's index in the file. Its table is p mod N, its index there ⌊p / N⌋, and its
unit, row, slot and columns follow from the manifest's `rows` and `tables` as
[../common/table-layout.md](../common/table-layout.md#where-a-record-lies) gives them (`placeKey`). A record is 49
cells; a row of a column block of 2,048 columns holds 41 records side by side, so a block holds 83,968 records at
2,048 rows.

- **Mainnet, one table of 2,048 rows, position 30,000**: the match is file bytes [1,080,000, 1,080,036). Table 0,
  index 30,000, column block 0, row 731, slot 29: columns 1,421 to 1,469. The wallet requests row 731 and decodes those
  49 columns with block 0's masks.
- **50 million outputs, three tables of 20,480 rows, position 49,999,999**: table 49,999,999 mod 3 = 1, index
  16,666,666; a block holds 20,480 × 41 = 839,680 records, so block 19, row 17,384, slot 2: columns 39,010 to 39,058 of
  table 1.

## The masks a wallet keeps

A wallet decodes an answer with the masks of the table at the height its call names
([../common/masks.md](../common/masks.md)): every column block the route serves, of every table of `commitments`
(`masksToDownload`: blocks 0 to `cols` / `ring` − 1 of each, a table whose records stop a block short of table 0's
included), never only the blocks its own records are in, which would tell the server where they are. The
client takes them as one masks file: its header, then every block's first mask in order, then every block's second
mask ([../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md#the-masks)); laying the blocks' masks one
after another decodes nothing. Records are only appended, so a returning wallet downloads only the blocks that changed
since its copy and those served since. An empty table (0 entries) has no record: the wallet downloads no masks and
has nothing to read.

## Reading the records of its matches

The server requires only that a call names a height of its window ([../common/window.md](../common/window.md)); the
wallet decodes the answer with the masks of that height. In order, at one height h:

1. Read the manifest of a height h, and the file up to `commitments.entries` of h ([commitments-file.md](commitments-file.md)).
2. Scan it; keep **every** matching entry, never only the first: each is a candidate.
3. Download the masks of h, as above.
4. Plan the calls (`planCalls`, [../common/calls.md](../common/calls.md)): one row a request, however many of the
   wallet's records lie in it. **A full call** holds 32 requests (⌈32 / N⌉ to each of N tables), the wallet's rows
   then dummies, the same size for every wallet; **a short call** holds the wallet's rows alone and shows the server how
   many it reads, never which. Recommended: a full call at a sync, where the wallet reads all its candidates, and a
   short call when it needs one record. A wallet with more candidates than a call carries in one table sends more
   calls (at one table, more than 32 rows); a second call shows the server that it reads more rows of one table than a
   call holds.
5. Send each call to `POST /shielded/<h>/query/commitments?genesis=<hex>` (and `&counts=` for a short call), decode
   each of its own rows with its request's secret, and cut each candidate's record from its row's columns
   (`recordOfRow`).
6. Settle each candidate, below.

- **Recommended for a sync whose scan may take longer than the window** (a first sync, a wallet long offline: the scan
  grows with the chain, the window is about 2 minutes): scan the file of a manifest; then read the latest manifest,
  read the entries added since and scan them; then download the masks of that latest height and send the calls at it
  (steps 3 to 6 at the latest height). The second scan covers only the entries of the last minutes, so the calls name
  a height still in the window.
- **The other way**, the steps as they stand at the first manifest's height, shows the server nothing more: the calls'
  height, name and count are of the same kind. When the scan outlasted the window, the masks read or a call is `410
  height-gone`, answered as [../common/window.md](../common/window.md#what-a-wallet-does-when-its-height-has-left)
  says.

The server learns the height, the name and how many calls the wallet sends, and for short calls how many rows
([../common/calls.md](../common/calls.md#full-or-short-what-the-server-learns)); never which rows. Two wallets with
different matches send full calls of one size at a height.

## Rebuilding the elements and decrypting the coin

For a candidate at position p, with the entry's point P and the wallet's encryption secret x:

1. **The pads**: `k* = P × x`, `k = Poseidon(k*.u, k*.v)`, pad i = `Poseidon(k, i)` for i = 0 to 5, as the scan gives
   pad 0 ([scan.md](scan.md)).
2. **The elements**: element 2 and element 4 are the record's 32 bytes. Element i of 1, 3 and 5, kept to its low b bytes
   (1, 1 and 16): `m = (low − pad_i) mod 2^(8b)`, then element i = `(pad_i + m) mod prime` (`rebuildElements`). When
   `pad_i + m` passed the prime the low bytes do not give m: about once in 2^127 for the value and 2^247 for a byte; the
   check below then fails.
3. **The messages**: `m_i = (element_i − pad_i) mod prime`. The ledger encodes a 32-byte value as its last byte, then
   its bytes 0 to 30 little-endian, and a coin as its nonce, its token type and its value: so the nonce is m2 as 31 bytes
   then m1 as its byte 31, the token type is m4 then m3 likewise, and the value is m5. A message out of its range (a
   byte past 255, 31 bytes past 2^248, a value past 2^128) is not a coin.
4. **The check**: recompute the coin's commitment with the wallet's own coin public key, as the ledger does
   (`coinCommitment(coin, coinPublicKey)` of the ledger's package), and compare its first 16 bytes with the record's.

With the position, the coin (nonce, token type, value) is what the wallet spends; its Merkle path comes from `paths`.

## What authenticates a record

- **The record itself**: a coin decrypted with the wallet's own pads whose commitment, recomputed with the wallet's own
  key, starts with the record's 16 bytes shows, at 128-bit strength, that the record is that coin's and that the
  ciphertext was made for this wallet. It drops a false match of the commitments file and a ciphertext a sender forged
  (the ledger does not check that a ciphertext matches its commitment).
- **Not shown by the record**: that the commitment is in the chain's tree. The coin's path shows it only against the
  manifest's root of `paths`, which is the server's word ([path.md](path.md#what-authenticates-a-path)); the ledger
  accepts a spend only against a root of its own history.
- **A failed check does not prove the entry is not the wallet's**: a decoded PIR answer is not authenticated, so a
  forged or stale answer, or masks of another height, give wrong cells that fail it too. A call names its height and
  the masks must be those of the same height. **After a failure** the candidate is dropped at this sync, and no call
  is made for it: a wallet sends the same calls whatever it found, and a call made after a failure would show the
  server that a check failed. A wallet that wants to tell wrong cells from another's coin reads the position again only
  inside the next sync's own calls, among that sync's candidates, with that height's manifest and masks. A false match
  costs no request of its own; a stale or mixed answer leaves the coin to the next sync, and a server that always
  answers wrong still hides it.
- **What a wallet cannot detect**: a server that answers with other cells on purpose, beyond the failed check, or that
  leaves an entry out of the commitments file: the wallet then misses a coin. Two servers serve the same records at one
  height, so a wallet can compare. And a server that knows the wallet's public key can make a coin for it, write the
  entry and the record of that coin, and serve a path to a root of its own: every check passes, and the wallet holds a
  coin that is not on chain until the ledger refuses its spend.

## Test vectors

[`test/private-sync/vectors/read-record/`](../../../test/private-sync/vectors/read-record/):

| File | Holds |
|---|---|
| `records.json` | The record of each output of the recorded tape `preprod-0-10000` (34) and of a Preprod output a contract owns (no ciphertext), as the proof of concept's rule gives them; and of the 15 outputs of the shielded submodules' fixture chain |
| `decrypt.json` | For the fixture chain's two wallets: their keys, then for each of their outputs the entry, the record, the six pads, the rebuilt elements, the coin and its commitment; and the other wallet's outputs, which do not settle |
| `rows.json` | The fixture chain's table at its head: a position, its place, its row's cells as an answer decodes them, and the record cut from them; the two worked examples above |

`test/private-sync/tables/read-record.test.ts` and `test/features/mod-shielded-outputs/vectors.test.ts` check them.
