/**
 * The ledger eras of a chain, in memory: each ledger version's run of heights, read from `core_block_commit.runtimes`
 * (its `ledger_version`, which `core-block-commit` writes from the `ledger-version` item at the first stored height
 * and wherever the versions change) and kept current block by block. It answers the ledger version at a height, a
 * version's first height, and the era a height is in. A module that holds one requires `blocks`.
 *
 * **An era** is the heights since the Dust state last started from empty: from the first block held, or from the first
 * block after a fork that empties it. The forks that do are named in {@link DUST_WIPING_FORKS}: today the node's fork
 * from ledger 8 to 9 (`midnight-node` `ledger/helpers/unsafe/src/fork/fork_8_to_9.rs`), so Dust commitment positions
 * and generation indexes start again from 0 at the first ledger-9 block. Any other change of version, an upgrade
 * within v9 or a later major the table does not name, carries the state over and starts no era. A chain that starts
 * in ledger 9 has one era, from its first block.
 *
 * **Rebuilt from the database** ({@link LedgerEras.read}) in two reads: the lowest and the highest stored height of
 * `core_block_commit.blocks`, then the runtimes rows up to the highest, a row per change of the spec or the ledger
 * version, so a handful of rows on any chain. A run starts at each row whose ledger version differs from the row
 * before's (a change of the spec version alone starts none) and ends where the next starts, the last at the highest
 * stored height. A version only moves forward along the chain (`v8` < `v9-rc3` < `v9-rc5` < `v9` < `v10`; the ledger
 * worker refuses any other change, and the version table gives later runtimes later versions), so it refuses a row
 * whose version is older than the one before. It refuses too a table whose first row is above the first stored height: the
 * versions of the blocks below it are not known.
 *
 * **Kept current** ({@link LedgerEras.observe}): each block's version, in height order. A height told again is a block
 * made again, so what was held above it may be made again too: with the version it has, the helper drops what it held
 * above that height; with another, what it held from that height on. A height after a gap, or a version older than the
 * one before, throws: the helper is read again then.
 *
 * The way a module holds it, at `on-compute` (which reads at h − 1):
 *
 * ```ts
 * if (!b.continues || eras === undefined) eras = await LedgerEras.read(read);
 * eras.observe(b.height, ledgerOf(b));
 * ```
 *
 * `continues` is false at the first height of a start or a retry, so what was kept from a block that did not commit is
 * read again from the database.
 *
 * **A database that starts mid-chain** stores blocks from its first height S only: the first run then starts at S,
 * which is not the version's first height on the chain. {@link LedgerEras.firstHeight} says where the stored blocks
 * start.
 */

import type { ReadHandle } from "../../db/api.js";
import type { LedgerName } from "../../ledger/types.js";
import { BLOCKS_TABLE, RUNTIMES_TABLE } from "./sql.js";

/** A ledger version's run of consecutive heights, both included. */
export interface LedgerRun {
  readonly ledger: LedgerName;
  readonly first: bigint;
  readonly last: bigint;
}

/** The ledger versions in chain order: a chain's version never moves back along it. */
export const LEDGER_ORDER: readonly LedgerName[] = Object.freeze(["v8", "v9-rc3", "v9-rc5", "v9", "v10"]);

/**
 * The forks that empty the Dust state, as the ledger majors before and after them: a block whose version has major `to`
 * right after one of major `from` starts an era. Only the fork from ledger 8 to 9 does today; a later fork that empties
 * it is added here, by its majors, when its ledger is.
 */
export const DUST_WIPING_FORKS: readonly { readonly from: number; readonly to: number }[] = Object.freeze([Object.freeze({ from: 8, to: 9 })]);

/** Whether a block of `after` right after one of `before` starts an era ({@link DUST_WIPING_FORKS}). */
function wipesDust(before: LedgerName, after: LedgerName): boolean {
  const [from, to] = [ledgerMajor(before), ledgerMajor(after)];
  return DUST_WIPING_FORKS.some((fork) => fork.from === from && fork.to === to);
}

/** The major version of `ledger`: 8 for `v8`, 9 for every build of v9. */
export function ledgerMajor(ledger: LedgerName): number {
  const major = /^v([0-9]+)(?:-|$)/.exec(ledger)?.[1];
  if (major === undefined) throw new RangeError(`not a ledger version: ${JSON.stringify(ledger)}`);
  return Number(major);
}

/** The place of `ledger` in {@link LEDGER_ORDER}; throws for a version the build does not know. */
function rankOf(ledger: string): number {
  const rank = LEDGER_ORDER.indexOf(ledger as LedgerName);
  if (rank < 0) throw new RangeError(`a ledger version this build does not know: ${JSON.stringify(ledger)}`);
  return rank;
}

const BOUNDS_SQL = `SELECT min(height) AS low, max(height) AS high FROM ${BLOCKS_TABLE} WHERE height <= $1::bigint`;
const ALL_BOUNDS_SQL = `SELECT min(height) AS low, max(height) AS high FROM ${BLOCKS_TABLE}`;
const RUNTIMES_SQL = `SELECT height, ledger_version FROM ${RUNTIMES_TABLE} WHERE height <= $1::bigint ORDER BY height`;

const heightOf = (value: unknown): bigint | null => (value === null || value === undefined ? null : BigInt(value as bigint | number | string));

/** A chain's ledger eras (see the module comment). */
export class LedgerEras {
  /** The runs, in height order, each starting at the height after the one before ends. */
  readonly #runs: { ledger: LedgerName; first: bigint; last: bigint }[] = [];

  /**
   * The eras of the blocks `read` sees in `core_block_commit.blocks`, up to `upTo` when given (see the module
   * comment): a read of the bounds, then one of the runtimes rows up to the highest. Throws when the stored versions
   * move back, or when no runtimes row is at or below the first stored height.
   */
  static async read(read: Pick<ReadHandle, "query">, upTo?: bigint): Promise<LedgerEras> {
    const eras = new LedgerEras();
    const [bounds] = upTo === undefined ? await read.query(ALL_BOUNDS_SQL) : await read.query(BOUNDS_SQL, [upTo]);
    const low = heightOf(bounds?.low);
    const high = heightOf(bounds?.high);
    if (low === null || high === null) return eras;
    const rows = (await read.query(RUNTIMES_SQL, [high])).map((row) => {
      const ledger = row.ledger_version as string;
      rankOf(ledger);
      return { height: heightOf(row.height) as bigint, ledger: ledger as LedgerName };
    });
    // The versions at the first stored height: the last row at or below it.
    const at = rows.findLastIndex((row) => row.height <= low);
    if (at < 0) {
      throw new Error(
        `${RUNTIMES_TABLE} holds no row at or below ${low}, the first height of ${BLOCKS_TABLE}: the ledger version of ` +
          "its blocks is not known",
      );
    }
    let first = low;
    let ledger = (rows[at] as { ledger: LedgerName }).ledger;
    for (const row of rows.slice(at + 1)) {
      if (row.ledger === ledger) continue;
      if (rankOf(row.ledger) < rankOf(ledger)) {
        throw new Error(`${RUNTIMES_TABLE} holds ${ledger} from ${first} and ${row.ledger} at ${row.height}: a version moved back`);
      }
      eras.#runs.push({ ledger, first, last: row.height - 1n });
      first = row.height;
      ledger = row.ledger;
    }
    eras.#runs.push({ ledger, first, last: high });
    return eras;
  }

  /**
   * Block `height` is of ledger `ledger` (see the module comment). The next height extends the last run or starts
   * another. A height already held drops what is held above it, and also the height itself when its version differs.
   * Throws for a height after a gap and for a version older than the one before it.
   */
  observe(height: bigint, ledger: LedgerName): void {
    const rank = rankOf(ledger);
    const lastRun = this.#runs.at(-1);
    if (lastRun === undefined) {
      this.#runs.push({ ledger, first: height, last: height });
      return;
    }
    if (height < this.#runs[0]!.first) throw new RangeError(`block ${height} is below the first height held, ${this.#runs[0]!.first}`);
    if (height <= lastRun.last) {
      if (this.ledgerAt(height) === ledger) {
        this.#dropFrom(height + 1n);
        return;
      }
      this.#dropFrom(height);
    } else if (height !== lastRun.last + 1n) {
      throw new RangeError(`block ${height} follows ${lastRun.last} with a gap: read the eras again`);
    }
    const before = this.#runs.at(-1);
    if (before !== undefined && before.last === height - 1n && before.ledger === ledger) {
      before.last = height;
      return;
    }
    if (before !== undefined && rankOf(before.ledger) > rank) {
      throw new RangeError(`block ${height} is of ${ledger}, after ${before.ledger} at ${before.last}: a version moved back`);
    }
    this.#runs.push({ ledger, first: height, last: height });
  }

  /** Drops every height from `height` on (a height held). */
  #dropFrom(height: bigint): void {
    while (this.#runs.length > 0 && this.#runs.at(-1)!.first >= height) this.#runs.pop();
    const run = this.#runs.at(-1);
    if (run !== undefined && run.last >= height) run.last = height - 1n;
  }

  /** The runs, in height order (copies). */
  get runs(): readonly LedgerRun[] {
    return Object.freeze(this.#runs.map((run) => Object.freeze({ ...run })));
  }

  /** The lowest height held: the first stored block; null when none is. */
  get firstHeight(): bigint | null {
    return this.#runs[0]?.first ?? null;
  }

  /** The highest height held; null when none is. */
  get lastHeight(): bigint | null {
    return this.#runs.at(-1)?.last ?? null;
  }

  /** The run that holds `height`, or undefined. */
  #runAt(height: bigint): { ledger: LedgerName; first: bigint; last: bigint } | undefined {
    return this.#runs.find((run) => run.first <= height && height <= run.last);
  }

  /** The ledger version of block `height`; undefined for a height not held. */
  ledgerAt(height: bigint): LedgerName | undefined {
    return this.#runAt(height)?.ledger;
  }

  /** The first height held of `ledger`; undefined when no block held is of it. */
  firstHeightOf(ledger: LedgerName): bigint | undefined {
    return this.#runs.find((run) => run.ledger === ledger)?.first;
  }

  /**
   * The first height of the era `height` is in: the first height of the run after the last fork that empties the Dust
   * state at or below it ({@link DUST_WIPING_FORKS}), or the first height held; undefined for a height not held.
   */
  eraStart(height: bigint): bigint | undefined {
    const at = this.#runs.findIndex((run) => run.first <= height && height <= run.last);
    if (at < 0) return undefined;
    let first = at;
    while (first > 0 && !wipesDust(this.#runs[first - 1]!.ledger, this.#runs[first]!.ledger)) first -= 1;
    return this.#runs[first]!.first;
  }

  /** The first height of the era of the last height held: the current era's; undefined when nothing is held. */
  currentEraStart(): bigint | undefined {
    const last = this.lastHeight;
    return last === null ? undefined : this.eraStart(last);
  }

  /** Whether block `height` is held and in the current era. */
  inCurrentEra(height: bigint): boolean {
    const start = this.currentEraStart();
    const last = this.lastHeight;
    return start !== undefined && last !== null && start <= height && height <= last;
  }
}
