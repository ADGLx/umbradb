/**
 * A column block a serve replaced (`IpirSpServed.previous`), kept for the answers at the heights it served
 * (`IpirSpTable.answerPast`): its masks and its compiled state, not its cells. {@link IpirSpPastBlock.letGo} lets the
 * state go from memory; the next answer that needs it makes it again, once for the answers that need it meanwhile, and
 * leaves it in memory. {@link IpirSpPastBlock.release} frees the block. The add-on knows nothing of heights: the caller
 * says which states stay.
 */

import { IpirSpError } from "./errors.js";
import { plain } from "./table.js";

/** What a past block holds now. */
export interface IpirSpPastInfo {
  readonly block: number;
  readonly rows: number;
  /** Its compiled state is in memory. */
  readonly loaded: boolean;
  /** Its compiled state is being made again. */
  readonly making: boolean;
  /**
   * Bytes of its compiled state while it is in memory: at most 33,587,200 a block under `ipir-sp-1`. A processor with
   * AVX-512 VBMI keeps it smaller, about 28.3 MB.
   */
  readonly bytes: number;
  /** Times its state was made again: the answers that need it at once share one making. */
  readonly made: number;
  /** How long that took, all of them together. */
  readonly madeMs: number;
  /** Times making it failed: nothing was kept, and the answers that waited failed. */
  readonly failed: number;
}

/** The add-on's functions of past blocks (`native/ipir-sp/node/src/lib.rs`). Internal. */
export interface PastModule {
  letGoPast(handle: number): boolean;
  releasePast(handle: number): boolean;
  pastInfo(handle: number): IpirSpPastInfo | null;
  pastCount(): number;
}

/** Releases past blocks that were garbage-collected without `release()`. */
const unreleased = new FinalizationRegistry<{ module: PastModule; handle: number }>(({ module, handle }) => {
  try {
    module.releasePast(handle);
  } catch {
    // The block stays in the add-on until the process ends.
  }
});

/** A column block a serve replaced. */
export class IpirSpPastBlock {
  /** The block's index in its table. */
  readonly block: number;
  /** Its masks as they were served (no header). */
  readonly masks: Uint8Array;
  readonly #module: PastModule;
  #handle: number | undefined;

  /** Made by `IpirSpTable.serve`. */
  constructor(module: PastModule, handle: number, block: number, masks: Uint8Array) {
    this.#module = module;
    this.#handle = handle;
    this.block = block;
    this.masks = plain(masks);
    unreleased.register(this, { module, handle }, this);
  }

  /** Whether `release()` was called. */
  get released(): boolean {
    return this.#handle === undefined;
  }

  /** The add-on's handle; for `IpirSpTable.answerPast` only. */
  handle(): number {
    if (this.#handle === undefined) throw new IpirSpError("released", `the past block of block ${this.block} was released`);
    return this.#handle;
  }

  /**
   * Lets the block's compiled state go from memory, at once or when the last answer that took it ends; the next answer
   * makes it again. Returns whether it was there. A state being made now stays once it is done.
   */
  letGo(): boolean {
    return this.#module.letGoPast(this.handle());
  }

  info(): IpirSpPastInfo {
    const info = this.#module.pastInfo(this.handle());
    if (info === null) throw new IpirSpError("released", "the add-on holds this past block no more");
    return info;
  }

  /** Frees the block; an answer that took its state, or waits for it, is finished with it. Idempotent. */
  release(): void {
    if (this.#handle === undefined) return;
    unreleased.unregister(this);
    this.#module.releasePast(this.#handle);
    this.#handle = undefined;
  }
}

/** For `IpirSpServed.previous`: the add-on's past blocks as objects. */
export function pastBlocks(module: PastModule, previous: readonly { handle: number; block: number; masks: Uint8Array }[]): IpirSpPastBlock[] {
  return previous.map((p) => new IpirSpPastBlock(module, p.handle, p.block, p.masks));
}

/** What `IpirSpTable.answerPast` answers with, beside the call. */
export interface IpirSpPastCall {
  /** The column blocks answered: those the table served at the height answered for. */
  readonly blocks: number;
  /** For each answered block that changed since, the past block it was served as then. */
  readonly states: readonly IpirSpPastBlock[];
  /** The cells written since, each once: their rows, their columns (the table's) and their values then. */
  readonly rows: Uint32Array;
  readonly cols: Uint32Array;
  readonly before: Uint16Array;
}
