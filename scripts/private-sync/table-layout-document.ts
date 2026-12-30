/**
 * Writes the client document of the table layout, `docs/private-sync/common/table-layout.md`, from the table layer's
 * code (`src/private-sync/tables/`) and its worked examples (`test/private-sync/vectors/table-layout/examples.json`):
 * the profile, every size, shape, split and place it states comes from the functions.
 * `test/private-sync/tables/table-layout-document.test.ts` fails when the committed document differs from what this
 * writes.
 *
 *     node --import tsx scripts/private-sync/table-layout-document.ts           # writes the document
 *     node --import tsx scripts/private-sync/table-layout-document.ts --check   # exits 1 when it is stale
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  allocationFor,
  answerBytes,
  type Allocation,
  blockMasksBytes,
  blocksHoldingRecords,
  colsFor,
  exchangeBytes,
  GROUP_LEAVES,
  GROUP_RECORD_BYTES,
  GROUP_TABLE_MAX_BLOCKS,
  groupCount,
  groupOf,
  IPIR_SP_1,
  isOpenGroup,
  LEAF_BYTES,
  leafRuns,
  mostRecordsPerTable,
  NAMED_TABLES,
  namedTable,
  NULLIFIER_BYTES,
  NULLIFIER_ENTRY_BYTES,
  NULLIFIER_RECORD,
  placeRecord,
  recordCells,
  recordGeometry,
  recordsInTable,
  rewriteRuns,
  recordsPerBlock,
  requestBytes,
  requestsPerTable,
  servedCols,
  type Shape,
  smallestShape,
  tablesFor,
} from "../../src/private-sync/tables/index.js";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
/** The document this script writes, relative to the repository. */
export const TABLE_LAYOUT_DOCUMENT = "docs/private-sync/common/table-layout.md";
const VECTORS = "test/private-sync/vectors/table-layout/";

const read = (path: string): string => readFileSync(REPOSITORY + path, "utf8");
const p = IPIR_SP_1;

/** 38053 → "38,053". */
const n = (x: number): string => String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const shape = (s: Shape): string => `${n(s.rows)} × ${n(s.cols)}`;
const WORDS: Readonly<Record<number, string>> = { 1: "one", 2: "two", 3: "three", 4: "four", 5: "five" };
const word = (x: number): string => WORDS[x] ?? n(x);
const log2 = (x: number): number => Math.log2(x);

/** The cheapest shape for `records` records of `recordBytes` bytes with no width limit: the rule before the group cap. */
function cheapestWithoutCap(recordBytes: number, records: number): Shape {
  const g = recordGeometry(p, recordBytes);
  let best: Shape | undefined;
  for (let rows = p.ring; rows <= p.maxRows; rows += p.ring) {
    const cols = colsFor(p, g, rows, records);
    if (rows * cols > p.maxCells) continue;
    const better = best === undefined || exchangeBytes(p, { rows, cols }) < exchangeBytes(p, best) ||
      (exchangeBytes(p, { rows, cols }) === exchangeBytes(p, best) && rows * cols < best.rows * best.cols);
    if (better) best = { rows, cols };
  }
  return best!;
}

/** The key column of the tables' table, by module and name. */
const KEYS: Readonly<Record<string, string>> = {
  "mod-shielded commitments": "The tree position",
  "mod-shielded nullifiers": "The entry's position in the nullifier file (below)",
  "mod-shielded paths": `The group, ⌊position / ${GROUP_LEAVES}⌋`,
  "mod-dust paths": "The group of the Dust commitment's position",
  "mod-dust first-coins": "The map index (the generation index)",
  "mod-dust generation-paths": "The group of the generation index",
};

function profileSection(): string {
  const smallest = { rows: p.ring, cols: p.ring };
  return `## The profile

The manifest's \`profile\` names the IPIR+SP parameters. This document is for \`${p.name}\`; a client built for it
refuses any other name, or a value that differs from these.

| Field | \`${p.name}\` | Meaning |
|---|---|---|
| \`ring\` | ${n(p.ring)} | The ring dimension of IPIR+SP. Rows and columns are multiples of it; a **column block** is \`ring\` columns |
| \`cellBytes\` | ${p.cellBytes} | A **cell** holds ${8 * p.cellBytes} bits |
| \`maxRows\` | ${n(p.maxRows)} | Most rows of one table (where the scheme's correctness certificate for its queries ends) |
| \`maxCells\` | 2^${log2(p.maxCells)} (${n(p.maxCells)}) | Most cells of one table |
| \`callRequests\` | ${p.callRequests} | Requests in every call, whatever the wallet needs |

The name also fixes the sizes of what goes on the wire:

| What | Bytes | At ${shape(smallest)} |
|---|---|---|
| One request to a table of \`rows\` rows | ${p.headerBytes} + ${n(p.keyBytes)} + ⌈${p.queryBits} × \`rows\` / 8⌉ | ${n(requestBytes(p, smallest.rows))} |
| One answer from a table of \`cols\` columns | ${p.headerBytes} + ${p.answerDigestBytes} + ⌈${p.answerBits} × \`cols\` / 8⌉ | ${n(answerBytes(p, smallest.cols))} |
| One column block's masks | ${p.maskBits} × ${n(p.ring)} / 8 = ${n(blockMasksBytes(p))} | ${n(blockMasksBytes(p))} |

A request is a ${p.headerBytes}-byte header (magic and setup identifier), a ${n(p.keyBytes)}-byte key and ${p.queryBits} bits per row; it does not depend
on the columns. An answer is the header, the SHA-256 of its request and ${p.answerBits} bits per column.`;
}

function tablesSection(): string {
  const cell = p.cellBytes;
  const padded = NAMED_TABLES.filter((t) => t.recordBytes % cell !== 0).map((t) => {
    const g = recordGeometry(p, t.recordBytes);
    return `\`${t.name}\` (${n(t.recordBytes)} bytes in ${n(g.cellsPerRecord)} cells)`;
  });
  const rows = NAMED_TABLES.map((t) => {
    const g = recordGeometry(p, t.recordBytes);
    const perRow = g.blocksPerRecord === 1 ? n(g.recordsPerRow) : `1 per ${g.blocksPerRecord} blocks`;
    return `| \`${t.module}\` | \`${t.name}\` | ${n(t.recordBytes)} | ${n(g.cellsPerRecord)} | ${g.blocksPerRecord} | ${perRow} | ${KEYS[`${t.module} ${t.name}`]} |`;
  });
  return `## Tables, records and column blocks

- A **table** is \`rows × cols\` cells. One request reads one whole row; the wallet keeps the record it asked for.
- A **record** of \`tableBytes\` bytes takes **E** = ⌈\`tableBytes\` / \`cellBytes\`⌉ cells, side by side in one row, and
  spans **S** = ⌈E / \`ring\`⌉ column blocks.
- A record's bytes fill its E cells in order: cell j holds bytes ${cell}j to ${cell}j + ${cell - 1} of the record, little-endian (byte
  ${cell}j is the cell's lowest 8 bits). When \`tableBytes\` is not a multiple of \`cellBytes\`, the last cell's bytes past
  the record are zero, and a reader drops them${padded.length === 0 ? "" : `: of the tables below, ${padded.join(", ")}`}.
- A row of a column block holds ⌊\`ring\` / E⌋ records when S = 1. A record wider than a block (S > 1) takes S whole
  blocks, one record per row of them: those S blocks are a **unit**. When S = 1 a unit is one block.
- **P**, the records of one unit, is \`rows\` × records per row.
- **Column block first.** Records fill a unit row by row, all \`rows\` of it, before the next unit starts. A record
  never crosses the edge of a block it does not fill; the cells after the last whole record of a block's row are
  zeros.

The tables of the two sync modules:

| Module | Name | Record (\`tableBytes\`) | E | S | Records per row | Key |
|---|---|---|---|---|---|---|
${rows.join("\n")}`;
}

function placementSection(): string {
  const half = (p.ring * p.cellBytes) / LEAF_BYTES;
  const nullifiers = namedTable("mod-shielded", "nullifiers");
  if (nullifiers.recordBytes !== NULLIFIER_RECORD.bytes) throw new Error(`the nullifier table's records are ${nullifiers.recordBytes} bytes, its record ${NULLIFIER_RECORD.bytes}`);
  const fileBytes = NULLIFIER_ENTRY_BYTES;
  const cells = recordGeometry(p, nullifiers.recordBytes).cellsPerRecord;
  const cellBytes = NULLIFIER_RECORD.cellsBytes;
  return `## Where a record lies

For a name with N = \`tables\` tables of \`rows\` rows, the record of key \`key\`:

| What | Rule |
|---|---|
| Its table k | \`key\` mod N |
| Its index in that table, l | ⌊\`key\` / N⌋ |
| Its unit b | ⌊l / P⌋ |
| Its row | ⌊(l mod P) / records per row⌋ |
| Its slot | (l mod P) mod records per row |
| Its columns | from b × S × \`ring\` + slot × E, E of them |
| Its column blocks | b × S to b × S + S − 1 |

The wallet requests that row of table k and decodes those columns of the answer, with the masks of those blocks.

**Groups.** A tree position p is in group ⌊p / ${GROUP_LEAVES}⌋ at offset p mod ${GROUP_LEAVES}; its leaf is bytes ${LEAF_BYTES} × offset to
${LEAF_BYTES} × offset + ${LEAF_BYTES - 1} of the group's ${n(GROUP_RECORD_BYTES)}-byte record. A tree of n leaves has ⌈n / ${GROUP_LEAVES}⌉ groups, ⌊n / ${GROUP_LEAVES}⌋ of them full;
when n is not a multiple of ${GROUP_LEAVES}, the last group is still filling. The record's two column blocks are its two halves,
side by side in one row: leaves 0 to ${half - 1} (bytes 0 to ${n(half * LEAF_BYTES - 1)}) in its first block, ${half} to ${GROUP_LEAVES - 1} in its second. A new leaf
changes cells of one block only, the first when its offset is below ${half} and the second otherwise.

**Records in each table.** Table k holds ⌈(\`entries\` − k) / N⌉ records, so the tables differ by one at most, table 0
being the fullest. Its blocks holding records are ⌈records / P⌉ × S, at most \`cols\` / \`ring\`; every table serves
table 0's, \`cols\` / \`ring\` of them, a block its own records have not reached holding zeros.

### The nullifier table

A nullifier's record is found by its entry's position in the public nullifier file: record i belongs to entry i, so
its key is i and it lies as any record of key i. A record is ${nullifiers.recordBytes} bytes: bytes ${fileBytes} to ${NULLIFIER_BYTES - 1} of the nullifier (its first ${fileBytes}
are its entry of the file), the height it was spent at (u32) and the transaction's index in that block (u32),
little-endian.${cellBytes === nullifiers.recordBytes ? "" : ` Its ${cells} cells hold ${cellBytes} bytes: ${cellBytes - nullifiers.recordBytes === 1 ? `the last, byte ${cellBytes - 1}, is zero` : `bytes ${nullifiers.recordBytes} to ${cellBytes - 1} are zero`}.
A wallet cuts the record as its ${cellBytes} bytes and keeps ${cellBytes - nullifiers.recordBytes === 1 ? "that byte" : "those bytes"} for \`settleNullifier\`, which takes cells whose
${cellBytes - nullifiers.recordBytes === 1 ? "last byte is" : "last bytes are"} not zero for cells that are no record (a wrong answer), not for another nullifier's record.`}`;
}

function cellsSection(): string {
  const example = Uint8Array.of(0x01, 0x02, 0x03);
  const cells = [...recordCells(example)].map((c) => `0x${c.toString(16).padStart(4, "0")}`);
  const hex = [...example].map((b) => `0x${b.toString(16).padStart(2, "0")}`);
  const g = recordGeometry(p, GROUP_RECORD_BYTES);
  const half = (p.ring * p.cellBytes) / LEAF_BYTES;
  const leafCells = LEAF_BYTES / p.cellBytes;
  const layout = { rows: p.ring, tables: 1 };
  const position = 3 * GROUP_LEAVES + half + 5;
  const [leaf] = leafRuns(p, layout, position, new Uint8Array(LEAF_BYTES));
  const coins = namedTable("mod-dust", "first-coins");
  const [spent] = rewriteRuns(p, coins.recordBytes, layout, 70_000, 60, new Uint8Array(4));
  const coinPlace = placeRecord(p, coins.recordBytes, layout, 70_000);
  const nullifierBytes = namedTable("mod-shielded", "nullifiers").recordBytes;
  const nullifierCells = { recordBytes: nullifierBytes, cells: recordGeometry(p, nullifierBytes).cellsPerRecord };
  return `## A record's cells

A record's bytes are its cells, little-endian, side by side in its row from its first column: cell j holds byte 2j (its
low 8 bits) and byte 2j + 1 (its high 8 bits), and the last cell of a record of an odd length has a high byte of zero.
So bytes ${hex.join(", ")} are the cells ${cells.join(", ")}. A wallet reads a record back from the cells of its row in the
answer (\`recordOfRow\`); the server writes it the same way.

What a change writes, as a run of cells along one row of one table, inside one column block (\`cells.ts\`):

- **A record appended**: its E cells at its place. A record wider than a column block (a group's, S = ${g.blocksPerRecord}) is one run
  a block.
- **A record changed in place**: the cells holding the bytes changed, which are whole cells (an even offset, and an even
  length or one that reaches the record's end). A first coin's spent time, bytes 60 to 63 of its ${coins.recordBytes}-byte record, is
  cells 30 and 31: for first coin 70,000 at ${n(p.ring)} rows, row ${n(coinPlace.row)} from column ${n(spent!.col)}.
- **A leaf of a group**, appended or changed in place: the leaf at tree position p is cells ${leafCells} × (p mod ${GROUP_LEAVES}) to
  ${leafCells} × (p mod ${GROUP_LEAVES}) + ${leafCells - 1} of its group's record, in the record's first block when p mod ${GROUP_LEAVES} < ${half} and in its second
  otherwise. Position ${n(position)} is leaf ${half + 5} of group 3: block ${leaf!.block}, row ${leaf!.row}, from column ${n(leaf!.col)}.
- **A nullifier**: its ${nullifierCells.recordBytes}-byte record, appended as any record: its ${nullifierCells.cells} cells at the place of its entry's position in the
  nullifier file.

A chain block compiles again only the column blocks its runs fall in, and the blocks it newly serves: every table of a
name serves the same blocks, those holding records in its fullest table, so a table whose records have not reached a
newly served block serves it as zeros.`;
}

function shapeSection(): string {
  const dust = vectorExamples()[3].paths;
  const dustBuild = allocationFor(p, GROUP_RECORD_BYTES, { entries: dust.groupsToday, chunk: dust.chunk });
  const groupCols = GROUP_TABLE_MAX_BLOCKS * p.ring;
  const groupsARow = GROUP_TABLE_MAX_BLOCKS / recordGeometry(p, GROUP_RECORD_BYTES).blocksPerRecord;
  return `## The shape rule

The server chooses each table's shape; the manifest publishes it, so a wallet never needs the rule. The rule gives
one shape for a capacity, and a name's capacity follows from its records and the server's chunk alone (below), so
every server with the same chunk publishes the same shapes.

- For \`records\` records: for every \`rows\` from ${n(p.ring)} to ${n(p.maxRows)} in steps of ${n(p.ring)}, the columns that hold them column
  block first are max(1, ⌈\`records\` / P⌉) × S × \`ring\`. Among the shapes of at most 2^${log2(p.maxCells)} cells, the one whose request
  plus answer is fewest bytes is taken; a tie goes to fewer cells, then to fewer rows.
- **A group table is at most ${GROUP_TABLE_MAX_BLOCKS} column blocks wide** (${n(groupCols)} columns): ${groupsARow} groups a row. The shapes wider than that
  are not among those the rule picks from, so a group table has less packing memory and fewer masks than the
  cheapest shape would have, for a request a little longer. The Dust \`paths\` table sized for ${n(dustBuild.capacity)} groups is
  ${shape(dustBuild)}, where ${shape(cheapestWithoutCap(GROUP_RECORD_BYTES, dustBuild.capacity))} would be the cheapest. A table of records one block wide has no such limit.
- An empty table is the smallest: ${shape(smallestShape(p, 98))}, or ${shape(smallestShape(p, GROUP_RECORD_BYTES))} for group records.`;
}

function balancedSection(): string {
  const commitments = recordGeometry(p, 98);
  const most = mostRecordsPerTable(p, 98);
  const groups = mostRecordsPerTable(p, GROUP_RECORD_BYTES);
  const groupSplit = tablesFor(p, GROUP_RECORD_BYTES, groups + 1);
  const groupsARow = GROUP_TABLE_MAX_BLOCKS / recordGeometry(p, GROUP_RECORD_BYTES).blocksPerRecord;
  return `## Balanced tables

A table holds at most 2^${log2(p.maxCells)} cells. A name is one table while a shape holds all its records; past that it is split
into N **balanced tables**: the fewest N whose shape holds ⌈records / N⌉ each. The \`commitments\` table holds
at most ${n(most)} records in one table (2^${log2(p.maxCells)} cells are 2^${log2(p.maxCells / p.ring)} rows of one column block, each holding ${commitments.recordsPerRow} records), so
its first split is at ${n(most + 1)}. A group table holds at most ${n(p.maxRows)} rows of ${groupsARow} groups, ${n(groups)} groups (${n(groups * GROUP_LEAVES)}
leaves), so its first split is at ${n(groups + 1)} groups: ${word(groupSplit.tables)} tables of ${shape(groupSplit)}.

- Every table of a name serves the same shape (\`rows\`, \`cols\`).
- A call sends ⌈${p.callRequests} / N⌉ requests to each of the N tables (${requestsPerTable(p, 3)} each, ${3 * requestsPerTable(p, 3)} in all, at N = 3), the real ones among them
  and the rest dummies. The table a request goes to depends only on key mod N, never on the coin's age, and every
  call of a name and height has the same size.
- **At a split** N becomes larger and every record is placed again: its table is key mod the new N and its index
  ⌊key / new N⌋. The shape is chosen again. A wallet computes every place again from the manifest of the height it
  queries; a query at a height before the split uses that height's manifest, with the old N.`;
}

function capacitySection(): string {
  const chunk = namedTable("mod-shielded", "commitments").defaultChunk;
  const at = 400_000;
  const other = 5000;
  const [build, elsewhere] = [chunk, other].map((c) => allocationFor(p, 98, { entries: at, chunk: c }));
  const served = (a: Allocation): Shape => ({ rows: a.rows, cols: servedCols(p, 98, a, at) });
  return `## Capacity, chunks and what changes at a rebuild

- A name's **capacity** is the next multiple of its **chunk** above its records at the height,
  (⌊records / chunk⌋ + 1) × chunk (for a group table, groups; the chunk is a server option per table, about six months
  of growth). The server allocates the shape the rule gives for that capacity, in the fewest tables. Nothing else goes
  into it: neither when the server started nor how often.
- Inside the allocation the table grows by column blocks: the manifest's \`cols\` is the blocks holding records in
  table 0, at least one unit, one block (unit) more when the records reach it. A new block changes nothing else: the
  public setup depends on the rows only. The wallet downloads the masks of the new block, in every table.
- When a chain block's records reach a multiple of the chunk whose capacity has another allocation, the name is
  **rebuilt**: from that height on it is served at the new one, usually with more rows. A change of rows changes every
  block's public data: the wallet downloads every block's masks again at the first height of the new shape. When no
  shape holds the new capacity (past 2^${log2(p.maxCells)} cells, or for a group table past ${n(p.maxRows)} rows of ${GROUP_TABLE_MAX_BLOCKS} blocks), the name is
  **split** instead (above). A multiple whose capacity has the same allocation changes nothing.
- **Two servers on one chain** with the same chunk publish the same \`tables\`, \`rows\` and \`cols\` at every height, and
  change them at the same height: at ${n(at)} \`commitments\` records with the default chunk of ${n(chunk)} the capacity is
  ${n(build!.capacity)}, and every server serves ${shape(served(build!))}. So a wallet takes the manifest from one and the masks and the
  answers from the other. A server with another chunk serves other shapes (${shape(served(elsewhere!))} there with a chunk of ${n(other)}):
  a wallet that changes to it reads its manifest and downloads its masks again, and a call built for the first server's
  shape is refused with \`400\`.`;
}

function sizesSection(): string {
  return `## Sizes

- A call of ${p.callRequests} requests to one table of \`rows × cols\`: ${p.callRequests} × (request + answer) bytes; to N tables,
  N × ⌈${p.callRequests} / N⌉ × (request + answer).
- A wallet downloads the masks of every block served, \`cols\` / \`ring\` in every table of every name it queries that holds
  records: ${n(blockMasksBytes(p))} bytes each.
- The server holds each table's cells (${p.cellBytes} × \`rows\` × \`cols\` bytes) and the packing of each column block (about
  ${(p.packingBytes / 1e6).toFixed(1)} MB each).`;
}

/** The worked examples' inputs, as `examples.json` gives them. */
function vectorExamples(): any[] {
  return JSON.parse(read(`${VECTORS}examples.json`)).examples;
}

function examplesSection(): string {
  const [e1, e2, e3, e4] = vectorExamples();
  const one = (() => {
    const c = e1.commitments;
    const a = tablesFor(p, c.recordBytes, c.entries);
    const g = recordGeometry(p, c.recordBytes);
    const at = placeRecord(p, c.recordBytes, a, c.key);
    const group = groupOf(e1.paths.position);
    const pa = tablesFor(p, e1.paths.recordBytes, groupCount(e1.paths.treeSize));
    const pg = recordGeometry(p, e1.paths.recordBytes);
    const pat = placeRecord(p, e1.paths.recordBytes, pa, group.group);
    return `1. **Mainnet, ${word(a.tables)} table: a shielded output at position ${n(c.key)}.** \`commitments\` has ${n(c.entries)} entries in ${word(a.tables)} table of
   ${shape(a)}. Its record: E = ${g.cellsPerRecord}, ${g.recordsPerRow} per row, P = ${n(recordsPerBlock(g, a.rows))}; table ${at.table}, l = ${n(at.index)}, block ${at.unit}, row ${at.row}, slot ${at.slot}: columns
   ${n(at.firstColumn)} to ${n(at.lastColumn)}. The request selects row ${at.row} of ${n(a.rows)}. Its path: group ${group.group} (offset ${group.offset}); \`paths\` has ${groupCount(e1.paths.treeSize)} groups at
   ${shape(pa)}: E = ${n(pg.cellsPerRecord)}, S = ${pg.blocksPerRecord}, unit ${pat.unit}, row ${pat.row}, blocks ${pat.firstBlock} and ${pat.lastBlock}.`;
  })();
  const two = (() => {
    const c = e2.commitments;
    const a = tablesFor(p, c.recordBytes, c.entries);
    const g = recordGeometry(p, c.recordBytes);
    const at = placeRecord(p, c.recordBytes, a, c.key);
    const blocks = a.cols / p.ring;
    const masks = Array.from({ length: a.tables }, (_, k) => blocksHoldingRecords(p, c.recordBytes, a, recordsInTable(c.entries, a.tables, k)));
    const group = groupOf(e2.paths.position);
    const groups = groupCount(e2.paths.treeSize);
    const pa = tablesFor(p, e2.paths.recordBytes, groups);
    const pat = placeRecord(p, e2.paths.recordBytes, pa, group.group);
    const perTable = requestsPerTable(p, a.tables);
    return `2. **50 million outputs, ${word(a.tables)} tables: the output at position ${n(c.key)}.** One \`commitments\` table would need ${((c.entries * g.cellsPerRecord) / 1e9).toFixed(2)} billion
   cells; N = ${a.tables} at ${shape(a)}, ${blocks} blocks each. k = ${at.table}, l = ${n(at.index)}; P = ${n(recordsPerBlock(g, a.rows))}: block ${at.unit}, row ${n(at.row)}, slot ${at.slot},
   columns ${n(at.firstColumn)} to ${n(at.lastColumn)} of table ${at.table}. The call: ${perTable} requests to each table, ${perTable * a.tables} in all; masks: ${a.tables} × ${blocks} = ${masks.reduce((x, y) => x + y, 0)} blocks.
   Its group ${n(group.group)} is ${isOpenGroup(group.group, e2.paths.treeSize) ? "still filling" : "full"}. \`paths\` has ${n(groups)} groups, more than one group table holds: N = ${pa.tables} at
   ${shape(pa)}. k = ${n(group.group)} mod ${pa.tables} = ${pat.table}, l = ${n(pat.index)}: unit ${pat.unit}, row ${n(pat.row)}, blocks ${pat.firstBlock} and ${pat.lastBlock}.`;
  })();
  const three = (() => {
    const u = e3.nullifiers;
    const a = tablesFor(p, u.recordBytes, u.entries);
    const g = recordGeometry(p, u.recordBytes);
    const at = placeRecord(p, u.recordBytes, a, u.key);
    const masks = blocksHoldingRecords(p, u.recordBytes, a, recordsInTable(u.entries, a.tables, 0));
    return `3. **50 million outputs, ${word(a.tables)} table: where the nullifier at entry ${n(u.key)} was spent.** Its ${u.fileBytes} bytes are \`nullifiers\` file
   bytes ${n(u.key * u.fileBytes)} to ${n((u.key + 1) * u.fileBytes - 1)}. \`nullifiers\` has N = ${a.tables} at ${shape(a)} (one table holds up to ${n(mostRecordsPerTable(p, u.recordBytes))}
   records). Its record: E = ${g.cellsPerRecord}, ${g.recordsPerRow} per row, P = ${n(recordsPerBlock(g, a.rows))}; table ${at.table}, l = ${n(at.index)}, block ${at.unit}, row ${n(at.row)}, slot ${at.slot}:
   columns ${n(at.firstColumn)} to ${n(at.lastColumn)}. The call: ${requestsPerTable(p, a.tables)} requests to the one table; masks: ${masks} blocks.`;
  })();
  const four = (() => {
    const f = e4.firstCoins;
    const a = tablesFor(p, f.recordBytes, f.entries);
    const g = recordGeometry(p, f.recordBytes);
    const at = placeRecord(p, f.recordBytes, a, f.key);
    const group = groupOf(e4.paths.position);
    const half = (p.ring * p.cellBytes) / LEAF_BYTES;
    const leafBlock = Math.floor(group.offset / half);
    const build = allocationFor(p, e4.paths.recordBytes, { entries: e4.paths.groupsToday, chunk: e4.paths.chunk });
    const pat = placeRecord(p, e4.paths.recordBytes, build, group.group);
    const gen = groupOf(e4.generationPaths.position);
    const ga = tablesFor(p, e4.generationPaths.recordBytes, groupCount(e4.generationPaths.treeSize));
    const gat = placeRecord(p, e4.generationPaths.recordBytes, ga, gen.group);
    return `4. **Dust on Mainnet: a first coin at map index ${n(f.key)}.** \`first-coins\` has ${n(f.entries)} entries at ${shape(a)}: E = ${g.cellsPerRecord},
   ${g.recordsPerRow} per row, P = ${n(recordsPerBlock(g, a.rows))}; block ${at.unit}, row ${at.row}, slot ${at.slot}, columns ${n(at.firstColumn)} to ${n(at.lastColumn)}. Its commitment at position ${n(e4.paths.position)} is in
   group ${n(group.group)} at slot ${group.offset}, bytes ${n(group.firstByte)} to ${n(group.lastByte)} of the group record (in its ${leafBlock === 0 ? "first" : "second"} half, block ${leafBlock} of the unit); Dust
   \`paths\`, allocated ${shape(build)} for its ${n(e4.paths.groupsToday)} groups, holds it in unit ${pat.unit}, row ${n(pat.row)}, blocks ${pat.firstBlock} and ${pat.lastBlock}. Its generation group is ${gen.group}: \`generation-paths\`
   row ${gat.row}, blocks ${gat.firstBlock} and ${gat.lastBlock}.`;
  })();
  return `## Worked examples

${[one, two, three, four].join("\n")}`;
}

function vectorsSection(): string {
  const split = mostRecordsPerTable(p, 98) + 1;
  const groupSplit = mostRecordsPerTable(p, GROUP_RECORD_BYTES) + 1;
  return `## Test vectors

\`${VECTORS}\` holds JSON files of inputs and expected outputs; each has a \`description\`.

| File | Holds |
|---|---|
| \`sizes.json\` | The profile, and for shapes the request, answer, masks, cells and memory bytes; calls to N tables |
| \`shapes.json\` | The shape rule and balanced tables for record counts (splits at ${n(split)}, 50 and 100 million; a group table's at ${n(groupSplit)} groups; the nullifier records'), and the named tables' allocations at Mainnet's records |
| \`placement.json\` | Places by key (table, index, unit, row, slot, blocks, columns), the nullifier records by position among them, records per table, blocks holding records, requests per table, groups and trees |
| \`examples.json\` | The four worked examples above, inputs and expected values |

\`test/private-sync/tables/vectors.test.ts\` runs them against the server's code; a client runs the same files
against its own.`;
}

/** The document, as this script writes it. */
export function tableLayoutDocument(): string {
  return `${[
    `# Table layout

How the private sync modules lay their records out in IPIR+SP tables, and the rules a wallet runs to find a record:
which table, which row to request, which columns of the answer to decode. The server runs the same rules
(\`src/private-sync/tables/\`); the test vectors in \`${VECTORS}\` let a client check its own
implementation against them.

This document is written by \`scripts/private-sync/table-layout-document.ts\` from the code and the worked examples'
vectors; a test fails when it differs. To change it, change the script and run
\`node --import tsx scripts/private-sync/table-layout-document.ts\`.

Every value a rule needs is either in the manifest (\`profile\`, and for each name \`tableBytes\`, \`entries\`, \`tables\`,
\`rows\`, \`cols\`) or fixed by the manifest's \`format\` (groups of ${GROUP_LEAVES} leaves). Sizes are in bytes; KB, MB and GB are
10^3, 10^6 and 10^9 bytes. Divisions written ⌊x / y⌋ and ⌈x / y⌉ round down and up.`,
    profileSection(),
    tablesSection(),
    placementSection(),
    cellsSection(),
    shapeSection(),
    balancedSection(),
    capacitySection(),
    sizesSection(),
    examplesSection(),
    vectorsSection(),
  ].join("\n\n")}\n`;
}

/** Whether the committed document is what this script writes. */
export function tableLayoutDocumentIsCurrent(): boolean {
  return read(TABLE_LAYOUT_DOCUMENT) === tableLayoutDocument();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    if (!tableLayoutDocumentIsCurrent()) {
      console.error(`${TABLE_LAYOUT_DOCUMENT} is stale: run node --import tsx scripts/private-sync/table-layout-document.ts`);
      process.exit(1);
    }
  } else {
    writeFileSync(REPOSITORY + TABLE_LAYOUT_DOCUMENT, tableLayoutDocument());
  }
}
