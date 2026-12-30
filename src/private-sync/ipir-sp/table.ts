/**
 * A table the add-on holds, as an object: its cells written in place, one block compiled alone, a call of requests
 * answered off the JavaScript thread, its masks, and `release()`.
 *
 * Every change of what the table's answers see raises its generation (1 after the build): a block put in place by
 * {@link IpirSpTable.compileBlock}, a set of prepared blocks served by {@link IpirSpTable.serve}. An answer
 * ({@link IpirSpTable.answer}) and the masks ({@link IpirSpTable.masks}, {@link IpirSpTable.publishedMasks}) say the
 * generation they were made or read at: the masks of a generation decode the answers of that generation.
 *
 * A table answers at earlier heights too: {@link IpirSpTable.prepareBlock} gives the cells each run replaced,
 * {@link IpirSpTable.serve} hands back the blocks it replaced ({@link IpirSpPastBlock}), and
 * {@link IpirSpTable.answerPast} answers a call as the table was before the cells written since. The caller keeps the
 * heights.
 */

import type { IpirSpPoolName } from "./addon.js";
import { addonError, IpirSpError } from "./errors.js";
import { IpirSpPastBlock, type IpirSpPastCall, type PastModule, pastBlocks } from "./past.js";

/** What a table is. */
export interface IpirSpTableInfo {
  /** The table's number in the process. */
  readonly number: number;
  readonly rows: number;
  /** Column blocks allocated. */
  readonly capacity: number;
  /** Column blocks served (the first ones): answers cover `blocks × 2,048` columns. */
  readonly blocks: number;
  /** The table's generation: raised by every change of what answers see. */
  readonly generation: number;
  /** The setup identifier (32 bytes). */
  readonly setupId: Uint8Array;
  /** The backend that answers it now. */
  readonly backend: string;
  /**
   * Why it is not on the first backend of its placement (the process's backend, unless its build named another): the
   * backends that did not take it, or the one that failed, and why. Null when it is.
   */
  readonly backendReason: string | null;
  /** Bytes its backend holds on the device for it: one figure from the build to the release; 0 on the CPU. */
  readonly deviceBytes: number;
  /** Whether it can gain blocks. */
  readonly growable: boolean;
  /** Bytes of the cells allocated for the whole capacity. */
  readonly cellsBytes: number;
  /** Bytes of the served blocks' compiled state. */
  readonly packingBytes: number;
  /** Blocks written since they were last compiled. */
  readonly pending: readonly number[];
  /** The numbers of the blocks prepared and not served yet. */
  readonly prepared: readonly number[];
  /** The pool that built it. */
  readonly pool: IpirSpPoolName;
}

/** A run of cells along one row, from column `col` of the table (cell i at column `col + i`). */
export interface IpirSpRun {
  readonly row: number;
  readonly col: number;
  readonly cells: Uint16Array;
}

/** A block's new cells, for {@link IpirSpTable.prepareBlock}. */
export interface IpirSpBlockEdits {
  /** All of the block's cells, `rows × 2,048`, column-major. Without them, the block's cells as they are. */
  readonly cells?: Uint16Array;
  /** Runs written over those cells, each inside the block. */
  readonly runs?: readonly IpirSpRun[];
}

/** A block compiled aside by {@link IpirSpTable.prepareBlock}, not served yet. */
export interface IpirSpPrepared {
  /** The number {@link IpirSpTable.serve} and {@link IpirSpTable.discard} take, unique in the process. */
  readonly id: number;
  /** The number of the table it was prepared for ({@link IpirSpTableInfo.number}). */
  readonly table: number;
  readonly block: number;
  /** The block's masks once it is served (no header). */
  readonly masks: Uint8Array;
  readonly hintsMs: number;
  readonly packingMs: number;
  readonly compileMs: number;
  /**
   * For each run given, in order, the cells it replaced: those under it in the cells it was written over (the block's
   * as served when it was prepared, or the cells given), before any run of the preparation was written. What an
   * answer at an earlier height takes those cells back to.
   */
  readonly replaced: readonly Uint16Array[];
}

/** What {@link IpirSpTable.serve} did. */
export interface IpirSpServed {
  /** The count of served blocks after it. */
  readonly blocks: number;
  /** The table's generation after it. */
  readonly generation: number;
  /** The blocks served, in increasing order. */
  readonly served: readonly number[];
  /** The numbers of the other prepared blocks of the blocks served, which could no longer be served: dropped. */
  readonly dropped: readonly number[];
  /** What the caller should know (also reported): the backend failed when told of the set; the CPU answers. */
  readonly warnings: readonly string[];
  /**
   * The blocks the serve replaced (none for a block served for the first time), as they were served: kept by the add-on
   * until each is released ({@link IpirSpPastBlock.release}), for the answers at the heights they served.
   */
  readonly previous: readonly IpirSpPastBlock[];
}

/** What {@link IpirSpTable.compileBlock} did. */
export interface IpirSpCompiled {
  readonly block: number;
  /** The block's masks now served (no header). */
  readonly masks: Uint8Array;
  /** The count of served blocks after it. */
  readonly blocks: number;
  /** The table's generation after it. */
  readonly generation: number;
  /**
   * True when later cells of the block were served while it compiled (another compile, or a prepared block): it was
   * dropped, and `masks` are those of the block served now.
   */
  readonly dropped: boolean;
  /** The compile's hints, packing and whole, in milliseconds. */
  readonly hintsMs: number;
  readonly packingMs: number;
  readonly compileMs: number;
  /** What the caller should know (also reported): the backend failed when told of the block; the CPU answers. */
  readonly warnings: readonly string[];
}

/** What {@link IpirSpTable.serve} and {@link IpirSpTable.discard} read of a prepared block: its number and its table's. */
export type PreparedRef = Pick<IpirSpPrepared, "id" | "table">;

/** A call's answers as the add-on gives them. */
export interface IpirSpAnswers {
  /** The answers laid end to end, in the requests' order. */
  readonly answers: Uint8Array;
  readonly count: number;
  /** The table's generation they were made at: the masks of that generation decode them. */
  readonly generation: number;
  /** The backend that answered. */
  readonly backend: string;
  /**
   * What the caller should know of this answer: the CPU answered it after the table's GPU failed (each answer of the
   * table says so while the CPU answers it), its scratch did not fit the GPU's memory budget, …
   */
  readonly warnings: readonly string[];
  /**
   * The device's own time for the call, in milliseconds, when the process times its calls (`load`'s `timing`) and
   * its device has timestamp queries: from the start of the requests' unpacking to the end of the packing (the last
   * step, adding the partial sums, rounding and packing them, is not timed). Null otherwise.
   */
  readonly deviceMs: number | null;
  /**
   * A change of the table's placement this call made or met, said once and also passed to `load`'s `onWarning`: the
   * table moved to the CPU after its GPU failed (until its next step, or for good, or until the process restarts when
   * the device was lost), or was placed on the GPU again. Null when nothing changed.
   */
  readonly placement: string | null;
}

/** Masks with the generation they belong to, read in one step. */
export interface IpirSpMasks {
  /** A block's masks (14,848 bytes, no header), or the masks file a wallet's client loads. */
  readonly bytes: Uint8Array;
  /** The table's generation they were read at: they decode the answers of that generation. */
  readonly generation: number;
}

/** A call's answers as the add-on gives them. Internal. */
interface AddonAnswers {
  readonly answers: Uint8Array;
  readonly count: number;
  readonly generation: number;
  readonly backend: string;
  readonly warnings: readonly string[];
  readonly deviceMs?: number | null;
  readonly placement?: string | null;
}

/** What the add-on says a table is. Internal. */
type AddonTableInfo = Omit<IpirSpTableInfo, "backendReason"> & { readonly backendReason?: string | null };

/** The add-on's table functions (`native/ipir-sp/node/src/lib.rs`). Internal. */
export interface TableModule extends PastModule {
  write(handle: number, row: number, col: number, cells: Uint16Array): number[];
  compileBlock(handle: number, block: number): Promise<IpirSpCompiled>;
  respond(handle: number, call: Uint8Array): Promise<AddonAnswers>;
  masks(handle: number, block: number): IpirSpMasks;
  publishedMasks(handle: number): IpirSpMasks;
  prepareBlock(
    handle: number,
    block: number,
    edits: { cells?: Uint16Array; runs?: IpirSpRun[] },
  ): Promise<{
    prepared: number;
    table: number;
    block: number;
    masks: Uint8Array;
    hintsMs: number;
    packingMs: number;
    compileMs: number;
    replaced: Uint16Array[];
  }>;
  serveBlocks(
    handle: number,
    prepared: number[],
  ): Omit<IpirSpServed, "previous"> & { previous: { handle: number; block: number; masks: Uint8Array }[] };
  respondPast(
    handle: number,
    call: Uint8Array,
    past: { blocks: number; states: number[]; rows: Uint32Array; cols: Uint32Array; before: Uint16Array },
  ): Promise<AddonAnswers>;
  discardPrepared(handle: number, prepared: number): boolean;
  release(handle: number): boolean;
  info(handle: number): AddonTableInfo | null;
}

/** Releases tables that were garbage-collected without `release()`; a finalizer has no caller to throw to. */
const unreleased = new FinalizationRegistry<{ module: TableModule; handle: number }>(({ module, handle }) => {
  try {
    module.release(handle);
  } catch {
    // The table stays in the add-on until the process ends.
  }
});

/** A plain `Uint8Array` over the same bytes, without a copy: the add-on gives Node `Buffer`s. */
export function plain(bytes: Uint8Array): Uint8Array {
  return bytes.constructor === Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** `value` when it is a whole number from 0 to 2^32 − 1, as the add-on takes it; otherwise an `invalid` error. */
export function whole(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new IpirSpError("invalid", `${what} must be a whole number from 0 to 2^32 - 1, got ${value}`);
  }
  return value;
}

/** A table the add-on holds. */
export class IpirSpTable {
  readonly rows: number;
  /** Column blocks allocated. */
  readonly capacity: number;
  readonly #module: TableModule;
  readonly #onWarning: (warning: string) => void;
  #handle: number | undefined;
  /** The table's number in the process, once read. */
  #number: number | undefined;

  /** Use `IpirSpAddon.build`. */
  constructor(module: TableModule, handle: number, rows: number, capacity: number, onWarning: (warning: string) => void) {
    this.#module = module;
    this.#handle = handle;
    this.rows = rows;
    this.capacity = capacity;
    this.#onWarning = onWarning;
    unreleased.register(this, { module, handle }, this);
  }

  /** Whether `release()` was called. */
  get released(): boolean {
    return this.#handle === undefined;
  }

  /** Column blocks served now. */
  get blocks(): number {
    return this.info().blocks;
  }

  #live(): number {
    if (this.#handle === undefined) throw new IpirSpError("released", "this IPIR+SP table was released");
    return this.#handle;
  }

  #call<T>(body: (handle: number) => T): T {
    const handle = this.#live();
    try {
      return body(handle);
    } catch (error) {
      throw addonError(error);
    }
  }

  async #await<T>(body: (handle: number) => Promise<T>): Promise<T> {
    const handle = this.#live();
    try {
      return await body(handle);
    } catch (error) {
      throw addonError(error);
    }
  }

  /**
   * Writes `cells` along row `row` from column `col` (cell i at column `col + i`), in place. Answers see them once
   * each block written is compiled again ({@link IpirSpTable.compileBlock}). Returns the blocks written. Runs on the
   * calling thread; the first write to a served block after its compile copies that block's cells.
   */
  write(row: number, col: number, cells: Uint16Array): number[] {
    whole(row, "row");
    whole(col, "col");
    if (!(cells instanceof Uint16Array)) throw new IpirSpError("invalid", "the cells written are a Uint16Array");
    return this.#call((handle) => this.#module.write(handle, row, col, cells));
  }

  /**
   * Compiles block `block` from its cells as written when this is called, off the JavaScript thread: again, or for
   * the first time when it is the first block past the served ones, which serves it. A write after the call does not
   * reach it. The block is put in place in the step that settles the promise: until then answers, `masks()` and
   * `publishedMasks()` give the block's old state, and the table's generation is raised with it.
   */
  async compileBlock(block: number): Promise<IpirSpCompiled> {
    whole(block, "block");
    return this.#await(async (handle) => {
      const compiled = await this.#module.compileBlock(handle, block);
      for (const warning of compiled.warnings) this.#onWarning(warning);
      return { ...compiled, masks: plain(compiled.masks) };
    });
  }

  /**
   * Answers a call: 1 to 32 requests laid end to end, each of this table's request length. Resolves to the answers
   * laid end to end, in the same order, made with the blocks the table serves when this is called (a block served
   * after does not reach it). Rejects with an {@link IpirSpError}, answering nothing, of kind `refused` when the call
   * is not whole requests, holds more than 32, or the scheme refuses a request of it, and of kind `busy` when the
   * process has as many answers in flight as it takes (`load({ maxAnswersInFlight })`): both are told before
   * anything is copied or queued. Runs on the add-on's pool; no thread of Node's own waits for it.
   * {@link IpirSpTable.answer} says the generation the answers were made at.
   */
  async respond(call: Uint8Array): Promise<Uint8Array> {
    return (await this.answer(call)).answers;
  }

  /**
   * As {@link IpirSpTable.respond}, with the count, the generation the answers were made at, the backend that answered,
   * the warnings, and a change of the table's placement. Only the change of placement is passed to `load`'s
   * `onWarning`, once: an answer's own warnings stay in its result, so a table the CPU answers after its GPU failed
   * does not call the handler at the rate of its answers.
   */
  async answer(call: Uint8Array): Promise<IpirSpAnswers> {
    if (!(call instanceof Uint8Array)) throw new IpirSpError("invalid", "a call is a Uint8Array");
    const answers = await this.#await((handle) => this.#module.respond(handle, call));
    const placement = answers.placement ?? null;
    if (placement !== null) this.#onWarning(placement);
    return { ...answers, answers: plain(answers.answers), deviceMs: answers.deviceMs ?? null, placement };
  }

  /**
   * Compiles block `block` aside, off the JavaScript thread, from its new cells or the runs written into it over its
   * cells as written when this is called, without serving it: answers do not see it, and the table's cells do not
   * change, until {@link IpirSpTable.serve}. The cells and the runs are copied before this returns: the arrays may be
   * changed, reused or detached once it has. A write to the block after the call does not reach it (and makes
   * {@link IpirSpTable.serve} refuse it).
   */
  async prepareBlock(block: number, edits: IpirSpBlockEdits = {}): Promise<IpirSpPrepared> {
    whole(block, "block");
    if (edits.cells !== undefined && !(edits.cells instanceof Uint16Array)) {
      throw new IpirSpError("invalid", "a block's cells are a Uint16Array");
    }
    const runs = (edits.runs ?? []).map((run) => {
      if (!(run.cells instanceof Uint16Array)) throw new IpirSpError("invalid", "a run's cells are a Uint16Array");
      return { row: whole(run.row, "a run's row"), col: whole(run.col, "a run's col"), cells: run.cells };
    });
    const given = { ...(edits.cells === undefined ? {} : { cells: edits.cells }), ...(runs.length > 0 ? { runs } : {}) };
    return this.#await(async (handle) => {
      const p = await this.#module.prepareBlock(handle, block, given);
      return {
        id: p.prepared,
        table: p.table,
        block: p.block,
        masks: plain(p.masks),
        hintsMs: p.hintsMs,
        packingMs: p.packingMs,
        compileMs: p.compileMs,
        replaced: p.replaced,
      };
    });
  }

  /**
   * Serves prepared blocks together, at once and on the calling thread: an answer called before sees none of them,
   * one called after sees all of them, and the table's generation is raised once. All are checked first; a refusal
   * (kind `invalid`) serves none and keeps them prepared: a prepared block of another table among them (its number
   * is unique in the process), two of one block, one whose block changed since it was prepared. The table's other
   * prepared blocks of the blocks served, which could no longer be served, are dropped (`dropped`). The blocks the
   * serve replaced are handed back (`previous`), held by the add-on until each is released.
   */
  serve(prepared: readonly (number | PreparedRef)[]): IpirSpServed {
    const ids = prepared.map((p) => this.#preparedId(p));
    const served = this.#call((handle) => this.#module.serveBlocks(handle, ids));
    for (const warning of served.warnings) this.#onWarning(warning);
    return { ...served, previous: pastBlocks(this.#module, served.previous) };
  }

  /**
   * Answers a call as the table was at an earlier height: the call as {@link IpirSpTable.answer} takes it (refused the
   * same way), `past.blocks` the blocks served then, `past.states` for each of them that changed since the past block
   * it was served as then (from this table's serves), and every cell written since, once, with its value then. The
   * answers are those a table built whole at that height gives, made off the JavaScript thread on the CPU whatever
   * backend answers the table's calls (their `deviceMs` and `placement` are null), with the blocks this table serves
   * when this is called; their generation is this table's then. Refused (kind `invalid`) for
   * a past block of another table or released, a state for a block not answered, a cell named twice or outside the
   * table, and an answered block that changed since but is given no state. A state let go is made again first, and stays
   * in memory; the call is refused (kind `past-busy`), nothing answered, when it must start one and as many calls make
   * states as the process takes (`IpirSpAddon.pools().past`), and fails (kind `failed`) when it cannot be made.
   */
  async answerPast(call: Uint8Array, past: IpirSpPastCall): Promise<IpirSpAnswers> {
    if (!(call instanceof Uint8Array)) throw new IpirSpError("invalid", "a call is a Uint8Array");
    whole(past.blocks, "the blocks answered");
    if (!(past.rows instanceof Uint32Array) || !(past.cols instanceof Uint32Array) || !(past.before instanceof Uint16Array)) {
      throw new IpirSpError("invalid", "the cells to take back are a Uint32Array of rows, one of columns and a Uint16Array of values");
    }
    const states = past.states.map((state) => {
      if (!(state instanceof IpirSpPastBlock)) throw new IpirSpError("invalid", "a state is a past block a serve handed back");
      return state.handle();
    });
    const given = { blocks: past.blocks, states, rows: past.rows, cols: past.cols, before: past.before };
    const answers = await this.#await((handle) => this.#module.respondPast(handle, call, given));
    const placement = answers.placement ?? null;
    if (placement !== null) this.#onWarning(placement);
    return { ...answers, answers: plain(answers.answers), deviceMs: answers.deviceMs ?? null, placement };
  }

  /**
   * Drops a prepared block. False if the table has none of that number; a prepared block of another table is refused
   * (kind `invalid`), its number left alone.
   */
  discard(prepared: number | PreparedRef): boolean {
    const id = this.#preparedId(prepared);
    return this.#call((handle) => this.#module.discardPrepared(handle, id));
  }

  /** A prepared block's number, refusing one this table did not prepare. */
  #preparedId(prepared: number | PreparedRef): number {
    if (typeof prepared === "number") return whole(prepared, "a prepared block's number");
    const id = whole(prepared.id, "a prepared block's number");
    this.#number ??= this.info().number;
    if (prepared.table !== this.#number) {
      throw new IpirSpError(
        "invalid",
        `prepared block ${id} is table ${prepared.table}'s, not this table's (${this.#number}): ` +
          "serve it on its own table",
      );
    }
    return id;
  }

  /** A served block's masks (no header), with the generation they were read at. */
  masks(block: number): IpirSpMasks {
    whole(block, "block");
    const masks = this.#call((handle) => this.#module.masks(handle, block));
    return { bytes: plain(masks.bytes), generation: masks.generation };
  }

  /** The masks file of the served blocks, as a wallet's client loads it, with the generation it was read at. */
  publishedMasks(): IpirSpMasks {
    const masks = this.#call((handle) => this.#module.publishedMasks(handle));
    return { bytes: plain(masks.bytes), generation: masks.generation };
  }

  info(): IpirSpTableInfo {
    const info = this.#call((handle) => this.#module.info(handle));
    if (info === null) throw new IpirSpError("released", "the add-on holds this IPIR+SP table no more");
    return { ...info, setupId: plain(info.setupId), backendReason: info.backendReason ?? null };
  }

  /** Frees the table; an answer in flight keeps it until it ends. Idempotent. */
  release(): void {
    if (this.#handle === undefined) return;
    unreleased.unregister(this);
    this.#module.release(this.#handle);
    this.#handle = undefined;
  }
}
