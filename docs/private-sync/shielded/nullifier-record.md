# The nullifier record: the table of `nullifiers`

The table of `mod-shielded`'s name `nullifiers` says where a coin was spent: the height and the transaction. It is
written by the submodule `mod-shielded-nullifiers`, from the same rows as the file
([nullifier-file.md](nullifier-file.md)). **It is optional for a wallet**: the file already tells a spend, so the
server requires no read of this table, to sync, to spend or at any other time. A wallet that keeps no history
downloads none of its masks and sends it no call.

## The record

- **33 bytes**: bytes 7 to 31 of the nullifier (25), then the height it was spent at and the transaction's index in
  that block, each a u32 little-endian. Its 17 cells hold 34 bytes, the last one zero
  ([../common/table-layout.md](../common/table-layout.md)); `readNullifierRecord` takes the 33 bytes or the 34, and a
  wallet cuts the 34 (below).
- **Record i is entry i's**: the record of key i is the nullifier of entry i of the file, so with the entry's 7 bytes
  its 25 bytes give the whole nullifier. It lies as any record of key i: table k = i mod N, index l = ⌊i / N⌋, then its
  column block, row and columns by the records rule (`placeKey(manifest, "nullifiers", i)`).
- For example, with the manifest of [../common/manifest.md](../common/manifest.md) (38,053 entries, one table of
  2,048 × 2,048): record 38,052 is in table 0, row 317, slot 12, columns 204 to 220.
- The table grows as any table of records by key: larger shapes, and more tables when one no longer holds them.

## Reading the records of a coin

1. **When**: the wallet's choice. Recommended: it completes its sync first, then reads where a coin was spent on
   demand, when that is wanted (the user opens the coin's history). A call to this table shows the server that the
   wallet holds a coin the file shows spent, since a wallet with no match has nothing to read in it; a read made the
   moment a spend arrives also shows when, that this wallet had a coin spent just then.
2. **The masks**: at the height it reads, every block the route serves of every nullifier table
   (`nullifierReadMasks(manifest)`), never only those of its records' blocks. It keeps none after the read: a block's
   masks change when a record is written to it ([../common/masks.md](../common/masks.md)).
3. **The call**: one request for the row of each matching position, built from the manifest of the height it names
   ([../common/calls.md](../common/calls.md), [../common/window.md](../common/window.md)): a full call to
   `nullifiers`, padded with dummies, or a short call of its rows alone. Recommended: a full call when the wallet reads
   the records of many coins, a short call when it needs one record (one coin's spend). A full call shows the server
   that the wallet read `nullifiers` then, and how many calls it sent
   ([../common/calls.md](../common/calls.md#full-or-short-what-the-server-learns)). A short call also shows how many
   records the wallet reads, which is how many entries its coins matched in the file: about how many of its coins were
   spent. A second call at one height shows that it reads more records in one table than a call holds.
4. **Settling**: the wallet reads the records at **all** the positions its coin's nullifier matched in the file
   (`nullifierMatches`) and cuts each from its row's cells as its 17 cells, 34 bytes:
   `recordOfRow(profile, NULLIFIER_RECORD.cellsBytes, layout, i, cells)`, not at the manifest's `tableBytes` (33),
   which would drop the byte that tells cells that are no record. It settles the coin from all of them:
   `settleNullifier(nullifier, records, unread)` keeps the one record whose 25 bytes are the nullifier's bytes 7 to
   31, and gives its position, height and transaction index. Cells that are no record (the last of their 34 bytes is
   not zero, which only a wrong answer gives) count as a record that does not complete the nullifier, and their
   position is given to `unread`. When a record completes the nullifier, the coin is settled all the same. When none
   does and a position was given to `unread`, the coin stays as the file shows it, spent, with no place yet. When none
   does and none was unread, the read is clean: every matching entry it read was another nullifier's with the same
   first 7 bytes, or the answer was wrong and its 34th bytes happened to be zero, which a wrong answer has about once
   in 256. **A coin is shown unspent only after two clean reads at different heights**, each of every matching
   position; after one, it stays as the file shows it, spent. Two records that both complete it are refused: the
   ledger spends a nullifier once, so the answer is wrong, and the coin stays as the file shows it. In every case the
   wallet sends no call because of it (a call made after a failed read would show the server that the read failed):
   its next read of the table, made when it reads anyway, reads every matching position again in that read's one full
   call, and is the second read when the first was clean.

## What a wallet can rely on

- A decoded answer is not authenticated by its decoding: a stale or forged answer, or masks of another height, decode
  to wrong cells with no error. A record whose 25 bytes differ from the nullifier's is either such cells or another
  nullifier's record; the comparison of the 25 bytes is what ties a record to the wallet's coin.
- The height and the transaction's index are not authenticated by anything a sync reads. A wallet that must rely on
  them reads that block's transaction from a node or from the core's routes.

## Vectors

| File | What it holds |
|---|---|
| `test/private-sync/vectors/nullifier-file/entries.json` | Nullifiers with their 33-byte record (and their entry); a wallet's coins with the records at every matching position and where they settle it |
