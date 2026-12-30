# Table layout

How the private sync modules lay their records out in IPIR+SP tables, and the rules a wallet runs to find a record:
which table, which row to request, which columns of the answer to decode. The server runs the same rules
(`src/private-sync/tables/`); the test vectors in `test/private-sync/vectors/table-layout/` let a client check its own
implementation against them.

This document is written by `scripts/private-sync/table-layout-document.ts` from the code and the worked examples'
vectors; a test fails when it differs. To change it, change the script and run
`node --import tsx scripts/private-sync/table-layout-document.ts`.

Every value a rule needs is either in the manifest (`profile`, and for each name `tableBytes`, `entries`, `tables`,
`rows`, `cols`) or fixed by the manifest's `format` (groups of 256 leaves). Sizes are in bytes; KB, MB and GB are
10^3, 10^6 and 10^9 bytes. Divisions written ⌊x / y⌋ and ⌈x / y⌉ round down and up.

## The profile

The manifest's `profile` names the IPIR+SP parameters. This document is for `ipir-sp-1`; a client built for it
refuses any other name, or a value that differs from these.

| Field | `ipir-sp-1` | Meaning |
|---|---|---|
| `ring` | 2,048 | The ring dimension of IPIR+SP. Rows and columns are multiples of it; a **column block** is `ring` columns |
| `cellBytes` | 2 | A **cell** holds 16 bits |
| `maxRows` | 32,768 | Most rows of one table (where the scheme's correctness certificate for its queries ends) |
| `maxCells` | 2^30 (1,073,741,824) | Most cells of one table |
| `callRequests` | 32 | Requests in every call, whatever the wallet needs |

The name also fixes the sizes of what goes on the wire:

| What | Bytes | At 2,048 × 2,048 |
|---|---|---|
| One request to a table of `rows` rows | 36 + 27,648 + ⌈49 × `rows` / 8⌉ | 40,228 |
| One answer from a table of `cols` columns | 36 + 32 + ⌈22 × `cols` / 8⌉ | 5,700 |
| One column block's masks | 58 × 2,048 / 8 = 14,848 | 14,848 |

A request is a 36-byte header (magic and setup identifier), a 27,648-byte key and 49 bits per row; it does not depend
on the columns. An answer is the header, the SHA-256 of its request and 22 bits per column.

## Tables, records and column blocks

- A **table** is `rows × cols` cells. One request reads one whole row; the wallet keeps the record it asked for.
- A **record** of `tableBytes` bytes takes **E** = ⌈`tableBytes` / `cellBytes`⌉ cells, side by side in one row, and
  spans **S** = ⌈E / `ring`⌉ column blocks.
- A record's bytes fill its E cells in order: cell j holds bytes 2j to 2j + 1 of the record, little-endian (byte
  2j is the cell's lowest 8 bits). When `tableBytes` is not a multiple of `cellBytes`, the last cell's bytes past
  the record are zero, and a reader drops them: of the tables below, `nullifiers` (33 bytes in 17 cells).
- A row of a column block holds ⌊`ring` / E⌋ records when S = 1. A record wider than a block (S > 1) takes S whole
  blocks, one record per row of them: those S blocks are a **unit**. When S = 1 a unit is one block.
- **P**, the records of one unit, is `rows` × records per row.
- **Column block first.** Records fill a unit row by row, all `rows` of it, before the next unit starts. A record
  never crosses the edge of a block it does not fill; the cells after the last whole record of a block's row are
  zeros.

The tables of the two sync modules:

| Module | Name | Record (`tableBytes`) | E | S | Records per row | Key |
|---|---|---|---|---|---|---|
| `mod-shielded` | `commitments` | 98 | 49 | 1 | 41 | The tree position |
| `mod-shielded` | `nullifiers` | 33 | 17 | 1 | 120 | The entry's position in the nullifier file (below) |
| `mod-shielded` | `paths` | 8,192 | 4,096 | 2 | 1 per 2 blocks | The group, ⌊position / 256⌋ |
| `mod-dust` | `paths` | 8,192 | 4,096 | 2 | 1 per 2 blocks | The group of the Dust commitment's position |
| `mod-dust` | `first-coins` | 64 | 32 | 1 | 64 | The map index (the generation index) |
| `mod-dust` | `generation-paths` | 8,192 | 4,096 | 2 | 1 per 2 blocks | The group of the generation index |

## Where a record lies

For a name with N = `tables` tables of `rows` rows, the record of key `key`:

| What | Rule |
|---|---|
| Its table k | `key` mod N |
| Its index in that table, l | ⌊`key` / N⌋ |
| Its unit b | ⌊l / P⌋ |
| Its row | ⌊(l mod P) / records per row⌋ |
| Its slot | (l mod P) mod records per row |
| Its columns | from b × S × `ring` + slot × E, E of them |
| Its column blocks | b × S to b × S + S − 1 |

The wallet requests that row of table k and decodes those columns of the answer, with the masks of those blocks.

**Groups.** A tree position p is in group ⌊p / 256⌋ at offset p mod 256; its leaf is bytes 32 × offset to
32 × offset + 31 of the group's 8,192-byte record. A tree of n leaves has ⌈n / 256⌉ groups, ⌊n / 256⌋ of them full;
when n is not a multiple of 256, the last group is still filling. The record's two column blocks are its two halves,
side by side in one row: leaves 0 to 127 (bytes 0 to 4,095) in its first block, 128 to 255 in its second. A new leaf
changes cells of one block only, the first when its offset is below 128 and the second otherwise.

**Records in each table.** Table k holds ⌈(`entries` − k) / N⌉ records, so the tables differ by one at most, table 0
being the fullest. Its blocks holding records are ⌈records / P⌉ × S, at most `cols` / `ring`; every table serves
table 0's, `cols` / `ring` of them, a block its own records have not reached holding zeros.

### The nullifier table

A nullifier's record is found by its entry's position in the public nullifier file: record i belongs to entry i, so
its key is i and it lies as any record of key i. A record is 33 bytes: bytes 7 to 31 of the nullifier (its first 7
are its entry of the file), the height it was spent at (u32) and the transaction's index in that block (u32),
little-endian. Its 17 cells hold 34 bytes: the last, byte 33, is zero.
A wallet cuts the record as its 34 bytes and keeps that byte for `settleNullifier`, which takes cells whose
last byte is not zero for cells that are no record (a wrong answer), not for another nullifier's record.

## A record's cells

A record's bytes are its cells, little-endian, side by side in its row from its first column: cell j holds byte 2j (its
low 8 bits) and byte 2j + 1 (its high 8 bits), and the last cell of a record of an odd length has a high byte of zero.
So bytes 0x01, 0x02, 0x03 are the cells 0x0201, 0x0003. A wallet reads a record back from the cells of its row in the
answer (`recordOfRow`); the server writes it the same way.

What a change writes, as a run of cells along one row of one table, inside one column block (`cells.ts`):

- **A record appended**: its E cells at its place. A record wider than a column block (a group's, S = 2) is one run
  a block.
- **A record changed in place**: the cells holding the bytes changed, which are whole cells (an even offset, and an even
  length or one that reaches the record's end). A first coin's spent time, bytes 60 to 63 of its 64-byte record, is
  cells 30 and 31: for first coin 70,000 at 2,048 rows, row 1,093 from column 1,566.
- **A leaf of a group**, appended or changed in place: the leaf at tree position p is cells 16 × (p mod 256) to
  16 × (p mod 256) + 15 of its group's record, in the record's first block when p mod 256 < 128 and in its second
  otherwise. Position 901 is leaf 133 of group 3: block 1, row 3, from column 2,128.
- **A nullifier**: its 33-byte record, appended as any record: its 17 cells at the place of its entry's position in the
  nullifier file.

A chain block compiles again only the column blocks its runs fall in, and the blocks it newly serves: every table of a
name serves the same blocks, those holding records in its fullest table, so a table whose records have not reached a
newly served block serves it as zeros.

## The shape rule

The server chooses each table's shape; the manifest publishes it, so a wallet never needs the rule. The rule gives
one shape for a capacity, and a name's capacity follows from its records and the server's chunk alone (below), so
every server with the same chunk publishes the same shapes.

- For `records` records: for every `rows` from 2,048 to 32,768 in steps of 2,048, the columns that hold them column
  block first are max(1, ⌈`records` / P⌉) × S × `ring`. Among the shapes of at most 2^30 cells, the one whose request
  plus answer is fewest bytes is taken; a tie goes to fewer cells, then to fewer rows.
- **A group table is at most 8 column blocks wide** (16,384 columns): 4 groups a row. The shapes wider than that
  are not among those the rule picks from, so a group table has less packing memory and fewer masks than the
  cheapest shape would have, for a request a little longer. The Dust `paths` table sized for 38,000 groups is
  10,240 × 16,384, where 8,192 × 20,480 would be the cheapest. A table of records one block wide has no such limit.
- An empty table is the smallest: 2,048 × 2,048, or 2,048 × 4,096 for group records.

## Balanced tables

A table holds at most 2^30 cells. A name is one table while a shape holds all its records; past that it is split
into N **balanced tables**: the fewest N whose shape holds ⌈records / N⌉ each. The `commitments` table holds
at most 21,495,808 records in one table (2^30 cells are 2^19 rows of one column block, each holding 41 records), so
its first split is at 21,495,809. A group table holds at most 32,768 rows of 4 groups, 131,072 groups (33,554,432
leaves), so its first split is at 131,073 groups: two tables of 18,432 × 16,384.

- Every table of a name serves the same shape (`rows`, `cols`).
- A call sends ⌈32 / N⌉ requests to each of the N tables (11 each, 33 in all, at N = 3), the real ones among them
  and the rest dummies. The table a request goes to depends only on key mod N, never on the coin's age, and every
  call of a name and height has the same size.
- **At a split** N becomes larger and every record is placed again: its table is key mod the new N and its index
  ⌊key / new N⌋. The shape is chosen again. A wallet computes every place again from the manifest of the height it
  queries; a query at a height before the split uses that height's manifest, with the old N.

## Capacity, chunks and what changes at a rebuild

- A name's **capacity** is the next multiple of its **chunk** above its records at the height,
  (⌊records / chunk⌋ + 1) × chunk (for a group table, groups; the chunk is a server option per table, about six months
  of growth). The server allocates the shape the rule gives for that capacity, in the fewest tables. Nothing else goes
  into it: neither when the server started nor how often.
- Inside the allocation the table grows by column blocks: the manifest's `cols` is the blocks holding records in
  table 0, at least one unit, one block (unit) more when the records reach it. A new block changes nothing else: the
  public setup depends on the rows only. The wallet downloads the masks of the new block, in every table.
- When a chain block's records reach a multiple of the chunk whose capacity has another allocation, the name is
  **rebuilt**: from that height on it is served at the new one, usually with more rows. A change of rows changes every
  block's public data: the wallet downloads every block's masks again at the first height of the new shape. When no
  shape holds the new capacity (past 2^30 cells, or for a group table past 32,768 rows of 8 blocks), the name is
  **split** instead (above). A multiple whose capacity has the same allocation changes nothing.
- **Two servers on one chain** with the same chunk publish the same `tables`, `rows` and `cols` at every height, and
  change them at the same height: at 400,000 `commitments` records with the default chunk of 28,000 the capacity is
  420,000, and every server serves 4,096 × 6,144. So a wallet takes the manifest from one and the masks and the
  answers from the other. A server with another chunk serves other shapes (2,048 × 10,240 there with a chunk of 5,000):
  a wallet that changes to it reads its manifest and downloads its masks again, and a call built for the first server's
  shape is refused with `400`.

## Sizes

- A call of 32 requests to one table of `rows × cols`: 32 × (request + answer) bytes; to N tables,
  N × ⌈32 / N⌉ × (request + answer).
- A wallet downloads the masks of every block served, `cols` / `ring` in every table of every name it queries that holds
  records: 14,848 bytes each.
- The server holds each table's cells (2 × `rows` × `cols` bytes) and the packing of each column block (about
  33.6 MB each).

## Worked examples

1. **Mainnet, one table: a shielded output at position 30,000.** `commitments` has 38,053 entries in one table of
   2,048 × 2,048. Its record: E = 49, 41 per row, P = 83,968; table 0, l = 30,000, block 0, row 731, slot 29: columns
   1,421 to 1,469. The request selects row 731 of 2,048. Its path: group 117 (offset 48); `paths` has 149 groups at
   2,048 × 4,096: E = 4,096, S = 2, unit 0, row 117, blocks 0 and 1.
2. **50 million outputs, three tables: the output at position 49,999,999.** One `commitments` table would need 2.45 billion
   cells; N = 3 at 20,480 × 40,960, 20 blocks each. k = 1, l = 16,666,666; P = 839,680: block 19, row 17,384, slot 2,
   columns 39,010 to 39,058 of table 1. The call: 11 requests to each table, 33 in all; masks: 3 × 20 = 60 blocks.
   Its group 195,312 is still filling. `paths` has 195,313 groups, more than one group table holds: N = 2 at
   24,576 × 16,384. k = 195,312 mod 2 = 0, l = 97,656: unit 3, row 23,928, blocks 6 and 7.
3. **50 million outputs, one table: where the nullifier at entry 49,999,999 was spent.** Its 7 bytes are `nullifiers` file
   bytes 349,999,993 to 349,999,999. `nullifiers` has N = 1 at 18,432 × 47,104 (one table holds up to 62,914,560
   records). Its record: E = 17, 120 per row, P = 2,211,840; table 0, l = 49,999,999, block 22, row 11,162, slot 79:
   columns 46,399 to 46,415. The call: 32 requests to the one table; masks: 23 blocks.
4. **Dust on Mainnet: a first coin at map index 9,876.** `first-coins` has 10,410 entries at 2,048 × 2,048: E = 32,
   64 per row, P = 131,072; block 0, row 154, slot 20, columns 640 to 671. Its commitment at position 700,123 is in
   group 2,734 at slot 219, bytes 7,008 to 7,039 of the group record (in its second half, block 1 of the unit); Dust
   `paths`, allocated 10,240 × 16,384 for its 3,647 groups, holds it in unit 0, row 2,734, blocks 0 and 1. Its generation group is 38: `generation-paths`
   row 38, blocks 0 and 1.

## Test vectors

`test/private-sync/vectors/table-layout/` holds JSON files of inputs and expected outputs; each has a `description`.

| File | Holds |
|---|---|
| `sizes.json` | The profile, and for shapes the request, answer, masks, cells and memory bytes; calls to N tables |
| `shapes.json` | The shape rule and balanced tables for record counts (splits at 21,495,809, 50 and 100 million; a group table's at 131,073 groups; the nullifier records'), and the named tables' allocations at Mainnet's records |
| `placement.json` | Places by key (table, index, unit, row, slot, blocks, columns), the nullifier records by position among them, records per table, blocks holding records, requests per table, groups and trees |
| `examples.json` | The four worked examples above, inputs and expected values |

`test/private-sync/tables/vectors.test.ts` runs them against the server's code; a client runs the same files
against its own.
