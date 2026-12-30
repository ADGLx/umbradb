/**
 * Balanced tables, chunks and capacity: how many tables a name has and how much each allocates, from its records and
 * one setting, and what the next record does to them.
 *
 * - **Balanced tables.** A name is one table while one shape within `maxCells` (and, for a group table,
 *   `GROUP_TABLE_MAX_BLOCKS` blocks) holds its records. Past that it has more tables: N is the fewest whose shape holds
 *   ⌈records / N⌉, and a record's table is key mod N (`./placement.ts`), so every table holds the same number of
 *   records, to one. A split gives every record its place again at key mod the new N; N never goes down as records
 *   come. A group table, 4 groups a row, gains its second table past 131,072 groups.
 * - **Capacity.** A name's capacity is the next multiple of its chunk above its records, (⌊records / chunk⌋ + 1) ×
 *   chunk, the chunk being an option of its sync module in records (`NAMED_TABLES`: about 6 months of growth). The
 *   server allocates the shape the rule gives for that capacity, rows and columns. Nothing else goes into it: neither
 *   the records a server started at nor the times it was built. So two servers with the same chunk have the same
 *   allocation at the same records, and change it at the same record. A server serves only the column blocks that hold
 *   records, one more when the records reach it: `cols` in the manifest.
 * - **The next record** fits in its block, opens the next block, or reaches a multiple of the chunk whose capacity has
 *   another allocation. The name then has that allocation from this record on: as many tables of another shape (a
 *   rebuild), or, when no shape for that capacity is allowed (past `maxCells`, or a group table past `maxRows` rows of
 *   8 blocks), more tables (a split). Several multiples in a row can have one allocation: nothing changes at those.
 * - **The nullifier name** is a table of records like any other: its key is the entry's position in the nullifier
 *   file, so its records are appended in chain order and fill one column block before the next.
 */

import { checkCount, checkShape, type Profile, type Shape } from "./profile.js";
import { colsFor, maxColsFor, recordGeometry, recordsPerBlock, shapeFor } from "./shape.js";
import { recordsInTable } from "./placement.js";

/** A name's tables: N, and the shape each table allocates (`cols` is the allocation, not the served columns). */
export interface Allocation extends Shape {
  readonly tables: number;
}

/** The allocation of a name's records with the capacity it is for: the next multiple of the chunk above the records. */
export interface Build extends Allocation {
  readonly capacity: number;
}

/** What the next record does. `cols` is what the name serves once it is written. */
export type NextRecord =
  /** It fits in a block already holding records. */
  | { readonly kind: "fits"; readonly table: number; readonly unit: number; readonly cols: number }
  /** It is the first record of its block (of its unit of S blocks). */
  | { readonly kind: "opens-block"; readonly table: number; readonly unit: number; readonly cols: number }
  /** It reaches a multiple of the chunk with another allocation: the name is built again at `build`, N unchanged. */
  | { readonly kind: "rebuild"; readonly build: Build }
  /** It reaches a multiple of the chunk whose capacity needs more tables: the name gains tables, to `build.tables`. */
  | { readonly kind: "split"; readonly build: Build };

/** The tables of a name, by module and name, with the record size and the default chunk the design gives them. */
export interface NamedTable {
  readonly module: "mod-shielded" | "mod-dust";
  readonly name: string;
  readonly recordBytes: number;
  /** Records by key (`records`) or groups of 256 leaves (`groups`). */
  readonly layout: "records" | "groups";
  /** About 6 months of growth, in records (groups for a group table), from Mainnet's rates. */
  readonly defaultChunk: number;
}

/**
 * The six tables of the two sync modules. A nullifier record is 33 bytes: bytes 7 to 31 of the nullifier (its first 7
 * are its entry of the public file), the height it was spent at and the transaction's index there; record i belongs
 * to entry i of the file.
 */
export const NAMED_TABLES: readonly NamedTable[] = Object.freeze([
  { module: "mod-shielded", name: "commitments", recordBytes: 98, layout: "records", defaultChunk: 28_000 },
  { module: "mod-shielded", name: "nullifiers", recordBytes: 33, layout: "records", defaultChunk: 28_000 },
  { module: "mod-shielded", name: "paths", recordBytes: 8192, layout: "groups", defaultChunk: 110 },
  { module: "mod-dust", name: "paths", recordBytes: 8192, layout: "groups", defaultChunk: 38_000 },
  { module: "mod-dust", name: "first-coins", recordBytes: 64, layout: "records", defaultChunk: 110_000 },
  { module: "mod-dust", name: "generation-paths", recordBytes: 8192, layout: "groups", defaultChunk: 420 },
] as const);

/** The named table of a module; throws for a name the module does not have. */
export function namedTable(module: string, name: string): NamedTable {
  const found = NAMED_TABLES.find((t) => t.module === module && t.name === name);
  if (found === undefined) throw new RangeError(`${module} has no table ${name}`);
  return found;
}

/**
 * No table holds more records of `recordBytes` bytes than this, whatever its shape: the records of 2^30 cells of
 * whole units, and for a group table those of `maxRows` rows of `GROUP_TABLE_MAX_BLOCKS` blocks (131,072 groups).
 */
export function mostRecordsPerTable(profile: Profile, recordBytes: number): number {
  const g = recordGeometry(profile, recordBytes);
  const unitCols = g.blocksPerRecord * profile.ring;
  const byCells = Math.floor((profile.maxCells / unitCols) * g.recordsPerRow);
  const byWidth = profile.maxRows * Math.floor(maxColsFor(profile, g) / unitCols) * g.recordsPerRow;
  return Math.min(byCells, byWidth);
}

/**
 * The fewest tables whose shape holds ⌈records / N⌉ records, and that shape: a name of `records` records with no room
 * to spare.
 */
export function tablesFor(profile: Profile, recordBytes: number, records: number): Allocation {
  checkCount(records, "records");
  for (let tables = Math.max(1, Math.ceil(records / mostRecordsPerTable(profile, recordBytes))); ; tables++) {
    const shape = shapeFor(profile, recordBytes, Math.ceil(records / tables));
    if (shape !== undefined) return { tables, ...shape };
  }
}

/**
 * The allocation of a name holding `entries` records: the shape rule's for the next multiple of `chunk` above them. A
 * function of these values alone, so every server with the same chunk has it at the same records.
 */
export function allocationFor(
  profile: Profile,
  recordBytes: number,
  at: { readonly entries: number; readonly chunk: number },
): Build {
  checkCount(at.entries, "entries");
  checkCount(at.chunk, "a chunk", 1);
  const capacity = (Math.floor(at.entries / at.chunk) + 1) * at.chunk;
  checkCount(capacity, "a capacity", 1);
  return { ...tablesFor(profile, recordBytes, capacity), capacity };
}

function checkAllocation(profile: Profile, allocation: Allocation): void {
  checkShape(profile, allocation);
  checkCount(allocation.tables, "tables", 1);
}

/**
 * The columns a name of `entries` records serves: the blocks holding records in its fullest table (table 0), at
 * least one unit. Throws when the allocation does not hold them, or is wider than a table of these records may be.
 */
export function servedCols(profile: Profile, recordBytes: number, allocation: Allocation, entries: number): number {
  checkAllocation(profile, allocation);
  const g = recordGeometry(profile, recordBytes);
  const maxCols = maxColsFor(profile, g);
  if (allocation.cols > maxCols) {
    throw new RangeError(`a table of ${recordBytes}-byte records is at most ${maxCols} columns wide, got ${allocation.rows} × ${allocation.cols}`);
  }
  const records = recordsInTable(entries, allocation.tables, 0);
  const cols = colsFor(profile, g, allocation.rows, records);
  if (cols > allocation.cols) throw new RangeError(`${entries} records do not fit ${allocation.tables} tables of ${allocation.rows} × ${allocation.cols}`);
  return cols;
}

/**
 * What the next record of a name does, its key being `entries` (records are appended by key): it fits, it opens a
 * block, or the name has another allocation from it on (a rebuild or a split). `allocation` is the one the name has,
 * {@link allocationFor} its `entries`: any other throws.
 */
export function nextRecord(
  profile: Profile,
  recordBytes: number,
  at: { readonly entries: number; readonly chunk: number; readonly allocation: Allocation },
): NextRecord {
  const { entries, chunk, allocation } = at;
  const has = allocationFor(profile, recordBytes, { entries, chunk });
  if (!sameTables(allocation, has)) {
    throw new RangeError(
      `${entries} records with a chunk of ${chunk} have ${has.tables} tables of ${has.rows} × ${has.cols}, not ${allocation.tables} of ${allocation.rows} × ${allocation.cols}`,
    );
  }
  const build = allocationFor(profile, recordBytes, { entries: entries + 1, chunk });
  if (!sameTables(build, has)) return { kind: build.tables > has.tables ? "split" : "rebuild", build };
  const g = recordGeometry(profile, recordBytes);
  const table = entries % allocation.tables;
  const index = Math.floor(entries / allocation.tables);
  const p = recordsPerBlock(g, allocation.rows);
  const unit = Math.floor(index / p);
  const cols = servedCols(profile, recordBytes, allocation, entries + 1);
  return { kind: index % p === 0 ? "opens-block" : "fits", table, unit, cols };
}

/** Whether two allocations are the same tables: as many, of the same rows and columns. */
function sameTables(a: Allocation, b: Allocation): boolean {
  return a.tables === b.tables && a.rows === b.rows && a.cols === b.cols;
}
