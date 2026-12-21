/**
 * The ledger era `mod-dust` serves: the heights since the Dust state last started from empty, today from the first
 * block of ledger 9 (`src/backbone/core-block-commit/ledger-eras.ts`, `DUST_WIPING_FORKS`). The module serves the
 * current era only, and nothing at a height of an earlier ledger: the Dust core modules store no event of ledger 8.
 *
 * - **Held at `on-compute`** ({@link HeldEras}), as the era helper's comment says: read again from the stored blocks
 *   when the block does not continue the one before, then told the block's version (its `ledger-version` item). The
 *   module's work runs behind the commits and asks for the era of a committed height: from the helper when it holds the
 *   height, else from one read up to that height in the work's own read and kept apart (at a restart the loop gives
 *   the cursor's after-commit call again before any `on-compute`).
 * - **Where the files begin** ({@link filesFromEra}): at the first block of the era of the height, when its ledger is 9
 *   or later and the stored blocks hold that first block. Before ledger 9, and on a database whose stored blocks begin
 *   at or after the era's start (the blocks before them unknown, so the era may begin earlier), nothing is served: every
 *   route answers `503 not-ready`, and the reason is logged once.
 * - **A new era** (a later fork added to `DUST_WIPING_FORKS`) moves the first block: the sync module's core stops what
 *   it serves and starts again there, in the new era's folder ({@link eraFolder}).
 * - **The module's folder is its own**: it holds the era folders and nothing else. A start on a folder that holds
 *   anything else (an operator's file, another module's record) is refused and removes nothing; each era's folder is
 *   then checked by the sync module's core as `mod-shielded`'s folder is.
 */

import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { ledgerVersionOf } from "../../backbone/core-block-commit/core-block-commit.js";
import { LedgerEras, ledgerMajor } from "../../backbone/core-block-commit/ledger-eras.js";
import type { ReadHandle } from "../../db/api.js";
import type { LedgerName } from "../../ledger/types.js";
import type { BlockContext } from "../../modules/declaration.js";
import type { FilesFrom, RowRead } from "../../private-sync/tables/module/index.js";

/** The first ledger major whose Dust the module serves. */
export const FIRST_DUST_LEDGER = 9;

/** What the module reads of the eras at a committed height. */
export interface EraAt {
  /** The block's ledger version. */
  readonly ledger: LedgerName;
  /** The first height of the ledger era the height is in, as the stored blocks tell it. */
  readonly eraStart: number;
  /** The first stored block. */
  readonly firstStored: number;
}

/** Where the module learns a height's era: the helper it holds ({@link HeldEras}), or one a test gives. */
export interface EraSource {
  /** At `on-compute`, before the block commits: told the block's version. */
  compute(b: BlockContext, read: ReadHandle): Promise<void>;
  /** The era of the committed height `height`, read with `read` where the source does not hold it. */
  at(height: number, read: RowRead): Promise<EraAt>;
}

const asRead = (read: RowRead): Pick<ReadHandle, "query"> => read as unknown as Pick<ReadHandle, "query">;

/** The era helper held at `on-compute` (see the module comment). */
export class HeldEras implements EraSource {
  #eras: LedgerEras | undefined;

  async compute(b: BlockContext, read: ReadHandle): Promise<void> {
    if (b.refetch || this.#eras === undefined) this.#eras = await LedgerEras.read(read);
    this.#eras.observe(b.height, ledgerVersionOf(b) as LedgerName);
  }

  async at(height: number, read: RowRead): Promise<EraAt> {
    const h = BigInt(height);
    let eras = this.#eras;
    // Not held (a restart's first call, or a height before the helper's first read): read up to it, kept apart.
    if (eras === undefined || eras.ledgerAt(h) === undefined) eras = await LedgerEras.read(asRead(read), h);
    const ledger = eras.ledgerAt(h);
    const eraStart = eras.eraStart(h);
    const firstStored = eras.firstHeight;
    if (ledger === undefined || eraStart === undefined || firstStored === null) throw new Error(`mod-dust: no block of height ${height} is stored`);
    return { ledger, eraStart: Number(eraStart), firstStored: Number(firstStored) };
  }
}

/** Where the files served at a height of era `era` begin, or why nothing is served there (see the module comment). */
export function filesFromEra(era: EraAt): FilesFrom {
  const major = ledgerMajor(era.ledger);
  if (major < FIRST_DUST_LEDGER) return { none: `the chain is in ledger ${major}, before the ledger era whose Dust it serves` };
  if (era.firstStored > 0 && era.eraStart <= era.firstStored) {
    const where =
      era.eraStart < era.firstStored ? `above the ledger era's first block, ${era.eraStart}` : "and the ledger era may begin before them";
    return { none: `the stored blocks begin at ${era.firstStored}, ${where}: sync a database from height 0 to serve Dust` };
  }
  return { first: era.eraStart };
}

/** A folder of an era in the module's folder: `era-<first block>`. */
const ERA_FOLDER = /^era-\d+$/;

/** The most entries a refusal names. */
const NAMED = 5;

/**
 * The folder of the era beginning at block `first`, `era-<first>` in the module's folder `folder`. The folders of
 * other eras are removed: nothing of an earlier era is served, and a new era's files start in a folder of their own.
 * The module owns only the era folders in `folder`: when it holds anything else, this throws before it removes
 * anything, naming the folder and what it holds, and the start is refused.
 */
export async function eraFolder(folder: string, first: number): Promise<string> {
  const name = `era-${first}`;
  await mkdir(folder, { recursive: true });
  const entries = await readdir(folder);
  const others = entries.filter((entry) => !ERA_FOLDER.test(entry)).sort();
  if (others.length > 0) {
    const listed = others.slice(0, NAMED).join(", ") + (others.length > NAMED ? ` and ${others.length - NAMED} more` : "");
    throw new Error(`mod-dust does not start on the folder ${folder}, which is not its own: it holds what mod-dust does not own (a folder per ledger era, era-<first block>): ${listed}`);
  }
  for (const entry of entries) if (entry !== name) await rm(join(folder, entry), { recursive: true, force: true });
  return join(folder, name);
}
