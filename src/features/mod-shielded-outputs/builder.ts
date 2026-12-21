/**
 * The builder `mod-shielded-outputs` registers with `mod-shielded`: the table part of the name `commitments`, one
 * 98-byte read record per shielded output by tree position (`readRecord`, `docs/private-sync/shielded/read-record.md`).
 * It writes no file and keeps no table: the follower of `mod-shielded` builds, follows and serves the table from what
 * this builder gives.
 *
 * - **A start** gives the table's source (`./source.ts`), which the follower reads at the start's height, and at the
 *   height a capacity step or a split starts, through reads of its own. Nothing is written to the folder.
 * - **Block h** gives the records of the block's outputs, appended in position order, the first at the tree's size
 *   before h: each output must be the position that comes next, and the tree's size after h the position after the
 *   last. A block without outputs gives no change, so the table does no work at it and keeps its masks. A gap, an
 *   output out of order or a size that is not the tree's throws: the sync module drops the submodule, and the names that
 *   depend on it leave the manifest. A block given again (after a publication failed) gives the same records, read
 *   from the stored rows; the follower refuses a height it has served.
 * - **Reads**: inside `start` and `block`, none but the read given; the source opens its own. No read is kept.
 */

import type {
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  SubmoduleBuilder,
} from "../../private-sync/tables/module/index.js";
import { outputsBefore, outputsBetween, treeSizeAfter } from "./sql.js";
import { outputSource, type OutputSourceOptions, recordsOf } from "./source.js";

/** The name whose table this builder gives. */
export const OUTPUTS_NAME = "commitments";

/** `mod-shielded-outputs`' builder (see the module comment). */
export class OutputsBuilder implements SubmoduleBuilder {
  readonly #options: OutputSourceOptions;
  #started = false;

  constructor(options: OutputSourceOptions = {}) {
    this.#options = options;
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    if (this.#started) throw new Error("mod-shielded-outputs is started already");
    // The tree's size at the start's height is stored: a source over a database without it fails here, not in a build.
    await treeSizeAfter(start.read, start.height);
    this.#started = true;
    return { files: {}, sources: { [OUTPUTS_NAME]: outputSource(start.reads, this.#options) } };
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    if (!this.#started) throw new Error("mod-shielded-outputs is not started");
    const { height, read } = block;
    const before = await outputsBefore(read, height);
    const records = recordsOf(await outputsBetween(read, height, height), before);
    const after = await treeSizeAfter(read, height);
    if (before + records.length !== after) {
      throw new Error(`mod-shielded-outputs: block ${height} gives ${records.length} outputs from position ${before}, and the chain's tree holds ${after} after it`);
    }
    return records.length === 0 ? {} : { changes: { [OUTPUTS_NAME]: { appended: records } } };
  }

  async close(): Promise<void> {
    this.#started = false;
  }
}
