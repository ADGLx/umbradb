/**
 * The builder `mod-dust-first-coins` registers with `mod-dust`: it writes the first-coins map (`file/first-coins`, 4
 * bytes a first coin, entry i for generation index i) and the change log (`file/first-coins-changes`, 8 bytes a record
 * changed in place, in chain order), and gives the table `first-coins` its source (`./source.ts`) and each block's
 * changes. `docs/private-sync/dust/first-coins.md` is the client document; the formats are the table layer's
 * (`src/private-sync/tables/dust-first-coins.ts`).
 *
 * - **A start at height c** of the era that begins at block E: both files are opened from their records (a crash's
 *   tail cut back), then checked against the chain. The map: whole entries, its height (the last block that changed
 *   it) not above c, and its entries the generation tree's size after that height (0 for a file no block changed). The
 *   change log: whole entries, its height not above c, its entries the updates of blocks E to its height, and its last
 *   entries the updates of the block at its height. A file that fails is refused with the reason, and the sync module
 *   leaves both names out (they come together), with `generation-paths` and `date-map`. Then each file is brought to c
 *   from the rows of the blocks after its own height, never below E, in ranges of {@link RANGE_HEIGHTS} heights:
 *   first coins in chain order, each one's index the map's next entry; updates in chain order, each of an index the
 *   era has at its block; appended in pieces of at most {@link PIECE_BYTES} bytes, each at the height of its last
 *   block, so a crash leaves files that end at a block's end. The files are then given c, and the map's entries checked
 *   against the tree's size after c. The two files may stand at different heights after a crash between their
 *   appends: each is brought from its own.
 * - **Block h**: its first coins (each the next index) and its updates (each of an index the era has after the block's
 *   first coins), read from the stored rows; the tree's size after h must be the entries after them. One append to each
 *   file (no bytes for a block without a first coin or an update, which writes nothing to disk). The table's changes:
 *   one record appended a first coin, and for each update its spent time rewritten in place at byte 60 (the table
 *   applies appends first, so a coin created and spent in one block ends spent); none for a block with neither, so
 *   the table does no work. The topic's message: the bytes appended to each file. A block a file holds already (given
 *   again after a publication failed) writes nothing to it and gives the same changes and message, from the rows.
 * - **Failures** (an index out of order, an update of an index the era does not have, a count that is not the tree's, a
 *   value the record cannot hold) are thrown: the sync module drops the submodule and the names that depend on it.
 * - **Reads**: inside `start` and `block`, the read each is given; the table's source, one short read a statement
 *   through `BuilderStart.reads`. No read is kept, and no copy of the first coins is kept beyond the two files.
 */

import { AppendOnlyFile } from "../../private-sync/tables/files/index.js";
import type { BlockChanges, Rewrite } from "../../private-sync/tables/follow/index.js";
import {
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  FIRST_COIN_SPENT_OFFSET,
  firstCoinChange,
  firstCoinMapEntry,
  spentTimeBytes,
} from "../../private-sync/tables/index.js";
import type {
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  RowRead,
  SubmoduleBuilder,
} from "../../private-sync/tables/module/index.js";
import { type FirstCoinRows, type Query, STORED_FIRST_COIN_ROWS, type StoredFirstCoin, type StoredUpdate } from "./rows.js";
import { firstCoinSource, recordOf } from "./source.js";

/** The name of the map and the table. */
export const FIRST_COINS_NAME = "first-coins";

/** The name of the change log. */
export const FIRST_COIN_CHANGES_NAME = "first-coins-changes";

/** The most bytes a start appends to a file at once. */
export const PIECE_BYTES = 4 * 1024 * 1024;

/** How many heights a start reads the rows of at once. */
export const RANGE_HEIGHTS = 10_000;

/** The rows and sizes the builder works with; the module's own by default, given others by the tests only. */
export interface FirstCoinsBuilderOptions {
  readonly rows?: FirstCoinRows;
  readonly pieceBytes?: number;
  readonly rangeHeights?: number;
  /** Records a piece of the table's source reads at once. */
  readonly sourcePiece?: number;
}

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

const queryOf = (read: RowRead): Query => (sql, params) => read.query(sql, params);

/** Checks that `coins` take the indexes from `next` on, one after another; returns the index after them. */
function checkIndexes(coins: readonly StoredFirstCoin[], next: number): number {
  let expected = next;
  for (const coin of coins) {
    if (coin.index !== expected) {
      throw new Error(`the first coin at height ${coin.height} has generation index ${coin.index}, where the map's next entry is ${expected}`);
    }
    expected++;
  }
  return expected;
}

/** Checks that each update of a block is of an index the era has after that block: `size` first coins. */
function checkUpdates(updates: readonly StoredUpdate[], height: number, size: number): void {
  for (const update of updates) {
    if (update.index >= size) {
      throw new Error(`the generation update at height ${height} is of index ${update.index}, and the era has ${size} first coins after that block`);
    }
  }
}

/** The changes of `name`s' table for a block's first coins and updates; undefined for a block with neither. */
function tableChanges(coins: readonly StoredFirstCoin[], updates: readonly StoredUpdate[]): BlockChanges | undefined {
  if (coins.length === 0 && updates.length === 0) return undefined;
  return {
    appended: coins.map((coin) => recordOf(coin.index, coin.values)),
    rewritten: updates.map((u): Rewrite => ({ key: u.index, offset: FIRST_COIN_SPENT_OFFSET, bytes: spentTimeBytes(u.spentTime) })),
  };
}

/** Groups rows of a height range by block, in order. */
function* byBlock<T extends { readonly height: number }>(rows: readonly T[]): Generator<readonly T[]> {
  for (let i = 0; i < rows.length; ) {
    const height = rows[i]!.height;
    let end = i;
    while (end < rows.length && rows[end]!.height === height) end++;
    yield rows.slice(i, end);
    i = end;
  }
}

/** Appends to a file in pieces at block ends (see the module comment). */
class Pieces {
  readonly #file: AppendOnlyFile;
  readonly #most: number;
  #parts: Uint8Array[] = [];
  #bytes = 0;
  #end = 0;

  constructor(file: AppendOnlyFile, most: number) {
    this.#file = file;
    this.#most = most;
  }

  /** Adds one block's bytes, appending what is held first when the piece would pass its size. */
  async add(height: number, bytes: readonly Uint8Array[]): Promise<void> {
    const length = bytes.reduce((n, b) => n + b.length, 0);
    if (length === 0) return;
    if (this.#bytes > 0 && this.#bytes + length > this.#most) await this.flush();
    // One at a time: a block of many first coins passes the most arguments a call takes.
    for (const part of bytes) this.#parts.push(part);
    this.#bytes += length;
    this.#end = height;
  }

  async flush(): Promise<void> {
    if (this.#bytes === 0) return;
    await this.#file.append(this.#end, concat(this.#parts));
    this.#parts = [];
    this.#bytes = 0;
  }
}

/** `mod-dust-first-coins`' builder (see the module comment). */
export class FirstCoinsBuilder implements SubmoduleBuilder {
  readonly #rows: FirstCoinRows;
  readonly #pieceBytes: number;
  readonly #rangeHeights: number;
  readonly #sourcePiece: number | undefined;
  #map: AppendOnlyFile | undefined;
  #log: AppendOnlyFile | undefined;
  /** The era's first block of the start running. */
  #first = 0;

  constructor(options: FirstCoinsBuilderOptions = {}) {
    this.#rows = options.rows ?? STORED_FIRST_COIN_ROWS;
    this.#pieceBytes = positive(options.pieceBytes ?? PIECE_BYTES, "a piece's bytes");
    this.#rangeHeights = positive(options.rangeHeights ?? RANGE_HEIGHTS, "a range's heights");
    this.#sourcePiece = options.sourcePiece === undefined ? undefined : positive(options.sourcePiece, "a source piece's records");
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    if (this.#map !== undefined) throw new Error("mod-dust-first-coins is started already");
    const options = { windowHeights: start.windowHeights };
    const query = queryOf(start.read);
    const map = await AppendOnlyFile.open(start.folder, FIRST_COINS_NAME, options);
    let log: AppendOnlyFile | undefined;
    try {
      log = await AppendOnlyFile.open(start.folder, FIRST_COIN_CHANGES_NAME, options);
      await this.#checkMap(map, start, query);
      await this.#checkLog(log, start, query);
      await this.#bringMap(map, start, query);
      await this.#bringLog(log, start, query);
    } catch (error) {
      await map.close();
      await log?.close();
      throw error;
    }
    this.#map = map;
    this.#log = log;
    this.#first = start.first;
    const first = start.first;
    return {
      files: { [FIRST_COINS_NAME]: map, [FIRST_COIN_CHANGES_NAME]: log },
      sources: { [FIRST_COINS_NAME]: firstCoinSource(this.#rows, start.reads, first, this.#sourcePiece) },
      entriesBefore: async (name: string, height: number, read: RowRead) => {
        if (name !== FIRST_COINS_NAME) throw new Error(`mod-dust-first-coins gives no date-map column ${name}`);
        return this.#entriesBefore(read, first, height);
      },
    };
  }

  /** The first coins before block `height`: the tree's size after the block before it, 0 at the era's first block. */
  async #entriesBefore(read: RowRead, first: number, height: number): Promise<number> {
    if (height < first) throw new RangeError(`mod-dust-first-coins: block ${height} is before the era's first block ${first}`);
    return height === first ? 0 : this.#rows.treeSize(read, height - 1);
  }

  async #checkMap(map: AppendOnlyFile, start: BuilderStart, query: Query): Promise<void> {
    if (map.size % FIRST_COIN_MAP_ENTRY_BYTES !== 0) {
      throw new Error(`file/first-coins holds ${map.size} bytes, not whole entries of ${FIRST_COIN_MAP_ENTRY_BYTES}`);
    }
    const at = map.height;
    if (at === undefined) {
      if (map.size !== 0) throw new Error(`file/first-coins holds ${map.size} bytes and no height`);
      return;
    }
    if (at > start.height || at < start.first) throw new Error(`file/first-coins holds height ${at}, outside the era's blocks ${start.first} to ${start.height}`);
    const held = await this.#rows.treeSize(start.read, at);
    if (map.size / FIRST_COIN_MAP_ENTRY_BYTES !== held) {
      throw new Error(`file/first-coins holds ${map.size / FIRST_COIN_MAP_ENTRY_BYTES} entries at height ${at}, and the chain's generation tree holds ${held} there`);
    }
  }

  async #checkLog(log: AppendOnlyFile, start: BuilderStart, query: Query): Promise<void> {
    if (log.size % FIRST_COIN_CHANGE_BYTES !== 0) {
      throw new Error(`file/first-coins-changes holds ${log.size} bytes, not whole entries of ${FIRST_COIN_CHANGE_BYTES}`);
    }
    const at = log.height;
    if (at === undefined) {
      if (log.size !== 0) throw new Error(`file/first-coins-changes holds ${log.size} bytes and no height`);
      return;
    }
    if (at > start.height || at < start.first) throw new Error(`file/first-coins-changes holds height ${at}, outside the era's blocks ${start.first} to ${start.height}`);
    const entries = log.size / FIRST_COIN_CHANGE_BYTES;
    const count = await this.#rows.updateCount(query, start.first, at);
    if (entries !== count) throw new Error(`file/first-coins-changes holds ${entries} entries at height ${at}, and the chain's blocks ${start.first} to ${at} hold ${count} updates`);
    const last = await this.#rows.updates(query, at, at);
    const want = concat(last.map((u) => firstCoinChange(u.index, u.spentTime)));
    const have = want.length === 0 ? new Uint8Array(0) : await log.snapshot().read(log.size - want.length, log.size);
    if (want.length === 0 || !same(have, want)) {
      throw new Error(`file/first-coins-changes does not end with the updates of block ${at}, its height`);
    }
  }

  /** Brings the map from its height to the start's (see the module comment). */
  async #bringMap(map: AppendOnlyFile, start: BuilderStart, query: Query): Promise<void> {
    let next = map.size / FIRST_COIN_MAP_ENTRY_BYTES;
    const pieces = new Pieces(map, this.#pieceBytes);
    for (let from = map.height === undefined ? start.first : map.height + 1; from <= start.height; from += this.#rangeHeights) {
      const coins = await this.#rows.firstCoins(query, from, Math.min(start.height, from + this.#rangeHeights - 1));
      for (const block of byBlock(coins)) {
        next = checkIndexes(block, next);
        await pieces.add(block[0]!.height, block.map((coin) => firstCoinMapEntry(coin.owner)));
      }
    }
    await pieces.flush();
    if (map.height === undefined || map.height < start.height) await map.append(start.height, new Uint8Array(0));
    const size = await this.#rows.treeSize(start.read, start.height);
    if (next !== size) throw new Error(`file/first-coins holds ${next} entries at height ${start.height}, and the chain's generation tree holds ${size} there`);
  }

  /** Brings the change log from its height to the start's (see the module comment). */
  async #bringLog(log: AppendOnlyFile, start: BuilderStart, query: Query): Promise<void> {
    const pieces = new Pieces(log, this.#pieceBytes);
    for (let from = log.height === undefined ? start.first : log.height + 1; from <= start.height; from += this.#rangeHeights) {
      const updates = await this.#rows.updates(query, from, Math.min(start.height, from + this.#rangeHeights - 1));
      for (const block of byBlock(updates)) {
        const height = block[0]!.height;
        checkUpdates(block, height, await this.#rows.treeSize(start.read, height));
        await pieces.add(height, block.map((u) => firstCoinChange(u.index, u.spentTime)));
      }
    }
    await pieces.flush();
    if (log.height === undefined || log.height < start.height) await log.append(start.height, new Uint8Array(0));
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const map = this.#map;
    const log = this.#log;
    if (map === undefined || log === undefined) throw new Error("mod-dust-first-coins is not started");
    const { height } = block;
    const query = queryOf(block.read);
    const coins = await this.#rows.firstCoins(query, height, height);
    const updates = await this.#rows.updates(query, height, height);
    const before = await this.#entriesBefore(block.read, this.#first, height);
    const after = checkIndexes(coins, before);
    const size = await this.#rows.treeSize(block.read, height);
    if (after !== size) throw new Error(`block ${height} brings the first coins to ${after}, and the chain's generation tree holds ${size} after it`);
    checkUpdates(updates, height, size);
    const entries = concat(coins.map((coin) => firstCoinMapEntry(coin.owner)));
    const changes = concat(updates.map((u) => firstCoinChange(u.index, u.spentTime)));
    const table = tableChanges(coins, updates);
    if (map.height === undefined || map.height < height) {
      if (map.size / FIRST_COIN_MAP_ENTRY_BYTES !== before) {
        throw new Error(`file/first-coins holds ${map.size / FIRST_COIN_MAP_ENTRY_BYTES} entries before block ${height}, and the chain's generation tree holds ${before}`);
      }
      await map.append(height, entries);
    }
    if (log.height === undefined || log.height < height) await log.append(height, changes);
    return {
      ...(table === undefined ? {} : { changes: { [FIRST_COINS_NAME]: table } }),
      message: { [FIRST_COINS_NAME]: entries, [FIRST_COIN_CHANGES_NAME]: changes },
    };
  }

  async close(): Promise<void> {
    const map = this.#map;
    const log = this.#log;
    this.#map = undefined;
    this.#log = undefined;
    await map?.close();
    await log?.close();
  }
}

function positive(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${what} is a whole number of 1 or more, got ${value}`);
  return value;
}
