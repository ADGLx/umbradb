import { createHash } from "node:crypto";

import type {
  EngineAnswers,
  EngineBuildInput,
  EngineBuilt,
  EngineMasks,
  EnginePastBlock,
  EnginePastCall,
  EnginePool,
  EnginePrepared,
  EngineRun,
  EngineServed,
  EngineTable,
  EngineTableInfo,
  TableEngine,
} from "../../../../src/private-sync/tables/follow/index.js";
import { answerBytes, blockMasksBytes, type Profile, requestBytes } from "../../../../src/private-sync/tables/index.js";
import { filler, isStandInRequest, requestRow } from "../stand-in.js";

/**
 * A stand-in for the server's IPIR+SP add-on behind the follower's `TableEngine`, for the table layer's tests only.
 * It HIDES NOTHING: it keeps each block's cells in JavaScript, "compiles" a block by hashing its cells into masks of
 * the profile's length, and answers a stand-in request (`../stand-in.ts`, its row in the clear) with bytes drawn from
 * the cells of that row across the served blocks. So two tables with the same served cells give the same masks and
 * answers, and a test can compare every cell.
 *
 * It keeps the add-on's rules the follower relies on: arrays copied at the call, a preparation's cells taken at the
 * call, nothing put in place until `serve`, a serve all or none (a prepared block of another table, two of one block,
 * a block whose cells changed since, a block past the served ones that does not continue them), stale prepared blocks
 * dropped, an answer made with the blocks served when it is called and reporting its generation. Hooks let a test
 * slow a compile, a build or an answer down, or fail them.
 *
 * For the window it keeps the add-on's rules too: a preparation gives the cells each run replaced, a serve hands back
 * the blocks it replaced (their cells, standing for their compiled state), and `answerPast` answers as a table built
 * whole at the earlier height would: the current cells of the blocks served then, the cells named taken back, each block
 * given a state "packed" with it. A block whose state's cells are not its cells then gives other bytes, as the scheme's
 * packing would; a block that changed but is given no state is refused, as the add-on refuses it. Its states are taken
 * when it is called. A state let go is made again from the cells taken back, once for the calls that need it meanwhile,
 * and stays; it fails if its masks are not the block's; a call that must start one while `pastPlaces` calls make
 * states is refused as `past-busy`.
 *
 * With `cellsInAnswers`, an answer carries the cells of the row it answers in the clear instead (`answerCells` reads
 * them back), so a test can cut records from the answer of each height as a wallet does from a decoded one.
 */

/** An error of a kind, as the add-on's layer gives them. */
export class StandInError extends Error {
  override readonly name = "StandInError";
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(`[${kind}] ${message}`);
  }
}

export interface StandInOptions {
  readonly profile: Profile;
  /** The backend every table reports: `cpu` by default. */
  readonly backend?: string;
  /** Awaited inside every compile (a preparation or a build's block); a throw or a rejection fails it. */
  readonly compileHook?: (at: { readonly table: number; readonly block: number }) => Promise<void> | void;
  /** Awaited before a build resolves; a throw or a rejection fails it. */
  readonly buildHook?: (at: { readonly table: number; readonly pool: EnginePool }) => Promise<void> | void;
  /** Awaited inside every answer, after the served blocks are taken. */
  readonly answerHook?: () => Promise<void> | void;
  /** Awaited inside every making again of a replaced block's state; a throw or a rejection fails it. */
  readonly makeHook?: (block: StandInPastBlock) => Promise<void> | void;
  /** The most calls that make such states at a time: any number by default. */
  readonly pastPlaces?: number;
  /**
   * An answer is the row's cells answered, 2 bytes a cell little-endian, then zeros to the answer's length (a
   * mispacked one stays drawn bytes); by default it is bytes drawn from those cells.
   */
  readonly cellsInAnswers?: boolean;
}

const sha = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

const bytesOf = (cells: Uint16Array): Uint8Array => new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength);

/** An answer of `size` bytes to `request` for the row's `cells` (see {@link StandInOptions.cellsInAnswers}). */
function answerOf(options: StandInOptions, kind: "answer" | "mispacked", cells: Uint16Array, request: Uint8Array, size: number): Uint8Array {
  if (options.cellsInAnswers !== true || kind === "mispacked") return filler(`${kind}/${sha(bytesOf(cells))}/${sha(request)}`, size);
  if (2 * cells.length > size) throw new StandInError("invalid", `${cells.length} cells do not fit an answer of ${size} bytes`);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  cells.forEach((cell, i) => view.setUint16(2 * i, cell, true));
  return out;
}

/** The `cols` cells an answer of an engine with `cellsInAnswers` carries. */
export function answerCells(answer: Uint8Array, cols: number): Uint16Array {
  const view = new DataView(answer.buffer, answer.byteOffset, answer.byteLength);
  return Uint16Array.from({ length: cols }, (_, i) => view.getUint16(2 * i, true));
}

export class StandInEngine implements TableEngine {
  readonly profile: Profile;
  readonly options: StandInOptions;
  /** Every block compiled, in order: by a preparation or a build. */
  readonly compiles: { readonly table: number; readonly block: number; readonly by: "prepare" | "build" }[] = [];
  /** Every build, in order. */
  readonly builds: { readonly table: number; readonly pool: EnginePool; blocks: number }[] = [];
  readonly live = new Set<StandInTable>();
  /** Replaced blocks handed back and not released. */
  readonly past = new Set<StandInPastBlock>();
  /** Answers with the blocks served when they were called, in order. */
  readonly answers: { readonly table: number; readonly generation: number }[] = [];
  /** Answers at earlier heights, in order: the blocks answered and the states and cells given. */
  readonly pastAnswers: { readonly table: number; readonly blocks: number; readonly states: number; readonly cells: number }[] = [];
  /** Replaced blocks' states made again, and the calls that make some now. */
  pastMade = 0;
  pastMaking = 0;
  #tables = 0;
  #prepared = 0;

  constructor(options: StandInOptions) {
    this.profile = options.profile;
    this.options = options;
  }

  /** Tables built and not released. */
  tableCount(): number {
    return this.live.size;
  }

  nextPrepared(): number {
    return ++this.#prepared;
  }

  masksOf(cells: Uint16Array | undefined): Uint8Array {
    return filler(`masks/${cells === undefined ? "zeros" : sha(bytesOf(cells))}`, blockMasksBytes(this.profile));
  }

  async build(input: EngineBuildInput): Promise<EngineBuilt> {
    const number = ++this.#tables;
    const blockCells = input.rows * this.profile.ring;
    const blocks: Uint16Array[] = [];
    const pool = input.pool ?? "build";
    const build = { table: number, pool, blocks: 0 };
    this.builds.push(build);
    for await (const part of input.blocks) {
      if (part.length === 0 || part.length % blockCells !== 0) throw new StandInError("invalid", `a part of ${part.length} cells is not whole blocks`);
      for (let at = 0; at < part.length; at += blockCells) blocks.push(part.slice(at, at + blockCells));
      build.blocks = blocks.length;
    }
    if (blocks.length > input.capacity) throw new StandInError("invalid", `${blocks.length} blocks for a capacity of ${input.capacity}`);
    for (let b = 0; b < blocks.length; b++) {
      await this.options.compileHook?.({ table: number, block: b });
      this.compiles.push({ table: number, block: b, by: "build" });
    }
    await this.options.buildHook?.({ table: number, pool });
    const table = new StandInTable(this, number, input.rows, input.capacity, blocks);
    this.live.add(table);
    return { table, blockMasks: blocks.map((c) => this.masksOf(c)), generation: 1, buildMs: 0 };
  }
}

interface Prepared {
  readonly block: number;
  readonly cells: Uint16Array;
  readonly base: number;
  readonly masks: Uint8Array;
}

export class StandInTable implements EngineTable {
  readonly rows: number;
  readonly capacity: number;
  readonly number: number;
  readonly #engine: StandInEngine;
  /** The served blocks' cells, and every block's version. */
  readonly #cells: (Uint16Array | undefined)[];
  readonly #masks: Uint8Array[];
  readonly #versions: number[];
  #served: number;
  #generation = 1;
  #released = false;
  readonly #prepared = new Map<number, Prepared>();
  #preparing = 0;

  constructor(engine: StandInEngine, number: number, rows: number, capacity: number, blocks: Uint16Array[]) {
    this.#engine = engine;
    this.number = number;
    this.rows = rows;
    this.capacity = capacity;
    this.#cells = Array.from({ length: capacity }, (_, b) => blocks[b]);
    this.#masks = blocks.map((c) => engine.masksOf(c));
    this.#versions = new Array<number>(capacity).fill(0);
    this.#served = blocks.length;
  }

  #live(): void {
    if (this.#released) throw new StandInError("released", "this stand-in table was released");
  }

  /** A served block's cells (zeros for one never written), for the tests' comparisons. */
  cellsOf(block: number): Uint16Array {
    return this.#cells[block] ?? new Uint16Array(this.rows * this.#engine.profile.ring);
  }

  get served(): number {
    return this.#served;
  }

  /** Prepared blocks not served or discarded yet. */
  get prepared(): number {
    return this.#prepared.size;
  }

  async prepareBlock(block: number, edits: { readonly runs?: readonly EngineRun[] } = {}): Promise<EnginePrepared> {
    this.#live();
    const ring = this.#engine.profile.ring;
    if (!Number.isSafeInteger(block) || block < 0 || block >= this.capacity) throw new StandInError("invalid", `no block ${block} of ${this.capacity}`);
    if (this.#prepared.size + this.#preparing >= this.capacity) throw new StandInError("invalid", "serve or discard one first");
    const runs = (edits.runs ?? []).map((r) => {
      if (r.row >= this.rows || r.col < block * ring || r.col + r.cells.length > (block + 1) * ring || r.cells.length === 0) {
        throw new StandInError("invalid", `a run at row ${r.row} from column ${r.col} is not inside block ${block}`);
      }
      return { row: r.row, col: r.col - block * ring, cells: r.cells.slice() };
    });
    const base = this.#versions[block]!;
    const from = this.#cells[block];
    // What each run replaces, read at the call before any run is written.
    const replaced = runs.map((r) => Uint16Array.from(r.cells, (_, i) => (from === undefined ? 0 : from[(r.col + i) * this.rows + r.row]!)));
    this.#preparing++;
    try {
      await this.#engine.options.compileHook?.({ table: this.number, block });
      const cells = from === undefined ? new Uint16Array(this.rows * ring) : from.slice();
      for (const r of runs) for (let i = 0; i < r.cells.length; i++) cells[(r.col + i) * this.rows + r.row] = r.cells[i]!;
      this.#engine.compiles.push({ table: this.number, block, by: "prepare" });
      const id = this.#engine.nextPrepared();
      const masks = this.#engine.masksOf(cells);
      this.#prepared.set(id, { block, cells, base, masks });
      return { id, table: this.number, block, masks, hintsMs: 0, packingMs: 0, compileMs: 0, replaced };
    } finally {
      this.#preparing--;
    }
  }

  serve(prepared: readonly EnginePrepared[]): EngineServed {
    this.#live();
    if (prepared.length === 0) throw new StandInError("invalid", "serve takes at least one prepared block");
    const chosen: [number, Prepared][] = [];
    for (const p of prepared) {
      const kept = this.#prepared.get(p.id);
      if (kept === undefined || p.table !== this.number) throw new StandInError("invalid", `this table has no prepared block ${p.id}`);
      if (chosen.some(([, c]) => c.block === kept.block)) throw new StandInError("invalid", `two prepared blocks of block ${kept.block}`);
      if (this.#versions[kept.block] !== kept.base) throw new StandInError("invalid", `block ${kept.block} changed since it was prepared`);
      chosen.push([p.id, kept]);
    }
    let served = this.#served;
    for (const [, c] of [...chosen].sort(([, a], [, b]) => a.block - b.block)) {
      if (c.block === served) served++;
      else if (c.block > served) throw new StandInError("invalid", `block ${c.block} cannot be served before block ${served}`);
    }
    const previous: StandInPastBlock[] = [];
    for (const [id, c] of chosen) {
      this.#prepared.delete(id);
      if (c.block < this.#served) previous.push(new StandInPastBlock(this.#engine, this, c.block, this.cellsOf(c.block), this.#masks[c.block]!));
      this.#cells[c.block] = c.cells;
      this.#masks[c.block] = c.masks;
      this.#versions[c.block]!++;
    }
    for (const [id, c] of [...this.#prepared]) if (chosen.some(([, k]) => k.block === c.block)) this.#prepared.delete(id);
    this.#served = served;
    this.#generation++;
    return { blocks: served, generation: this.#generation, previous };
  }

  discard(prepared: EnginePrepared): boolean {
    this.#live();
    return this.#prepared.delete(prepared.id);
  }

  async answer(call: Uint8Array): Promise<EngineAnswers> {
    this.#live();
    const profile = this.#engine.profile;
    const each = requestBytes(profile, this.rows);
    if (call.length === 0 || call.length % each !== 0 || call.length / each > profile.callRequests) {
      throw new StandInError("refused", `a call of ${call.length} bytes is not whole requests of ${each}`);
    }
    const requests = Array.from({ length: call.length / each }, (_, i) => call.slice(i * each, (i + 1) * each));
    if (!requests.every(isStandInRequest)) throw new StandInError("refused", "a request of another setup");
    const blocks = this.#cells.slice(0, this.#served);
    const generation = this.#generation;
    this.#engine.answers.push({ table: this.number, generation });
    await this.#engine.options.answerHook?.();
    const size = answerBytes(profile, blocks.length * profile.ring);
    const out = new Uint8Array(requests.length * size);
    requests.forEach((request, i) => {
      const row = requestRow(profile, request);
      const cells = new Uint16Array(blocks.length * profile.ring);
      blocks.forEach((block, b) => {
        if (block === undefined) return;
        for (let c = 0; c < profile.ring; c++) cells[b * profile.ring + c] = block[c * this.rows + row]!;
      });
      out.set(answerOf(this.#engine.options, "answer", cells, request, size), i * size);
    });
    return { answers: out, generation };
  }

  async answerPast(call: Uint8Array, past: EnginePastCall): Promise<EngineAnswers> {
    this.#live();
    const profile = this.#engine.profile;
    const ring = profile.ring;
    const each = requestBytes(profile, this.rows);
    if (call.length === 0 || call.length % each !== 0 || call.length / each > profile.callRequests) {
      throw new StandInError("refused", `a call of ${call.length} bytes is not whole requests of ${each}`);
    }
    const requests = Array.from({ length: call.length / each }, (_, i) => call.slice(i * each, (i + 1) * each));
    if (!requests.every(isStandInRequest)) throw new StandInError("refused", "a request of another setup");
    const blocks = past.blocks;
    if (!Number.isSafeInteger(blocks) || blocks < 1 || blocks > this.#served) throw new StandInError("invalid", `${blocks} blocks answered of ${this.#served} served`);
    // Everything is taken now: an answer finishes whatever is let go or released after.
    const given = new Map<number, StandInPastBlock>();
    for (const state of past.states) {
      if (!(state instanceof StandInPastBlock) || state.table !== this) throw new StandInError("invalid", "a state of another table");
      if (state.block >= blocks) throw new StandInError("invalid", `a state for block ${state.block}, not answered`);
      if (given.has(state.block)) throw new StandInError("invalid", `two states for block ${state.block}`);
      given.set(state.block, state);
    }
    const then = Array.from({ length: blocks }, (_, b) => this.cellsOf(b).slice());
    const seen = new Set<number>();
    for (let i = 0; i < past.cols.length; i++) {
      const [row, col, before] = [past.rows[i]!, past.cols[i]!, past.before[i]!];
      if (row >= this.rows || col >= this.capacity * ring) throw new StandInError("invalid", `a cell at row ${row}, column ${col} is outside the table`);
      if (seen.has(col * 65_536 + row)) throw new StandInError("invalid", `the cell at row ${row}, column ${col} is named twice`);
      seen.add(col * 65_536 + row);
      const block = Math.floor(col / ring);
      if (block >= blocks) continue;
      const at = (col - block * ring) * this.rows + row;
      if (!given.has(block) && then[block]![at] !== before) throw new StandInError("invalid", `column block ${block} changed since the height answered for`);
      then[block]![at] = before;
    }
    const generation = this.#generation;
    const taken = StandInPastBlock.take(this.#engine, [...given.values()], then);
    const states = new Map([...given.keys()].map((block, i) => [block, taken instanceof Promise ? undefined : taken[i]!]));
    if (taken instanceof Promise) (await taken).forEach((cells, i) => states.set([...given.keys()][i]!, cells));
    // A block "packed" with a state of other cells gives other bytes.
    const packed = then.every((cells, b) => {
      const state = states.get(b) ?? this.cellsOf(b);
      return Buffer.from(state.buffer, state.byteOffset, state.byteLength).equals(Buffer.from(cells.buffer));
    });
    this.#engine.pastAnswers.push({ table: this.number, blocks, states: states.size, cells: past.cols.length });
    await this.#engine.options.answerHook?.();
    const size = answerBytes(profile, blocks * ring);
    const out = new Uint8Array(requests.length * size);
    requests.forEach((request, i) => {
      const row = requestRow(profile, request);
      const cells = new Uint16Array(blocks * ring);
      then.forEach((block, b) => {
        for (let c = 0; c < ring; c++) cells[b * ring + c] = block[c * this.rows + row]!;
      });
      out.set(answerOf(this.#engine.options, packed ? "answer" : "mispacked", cells, request, size), i * size);
    });
    return { answers: out, generation };
  }

  masks(block: number): EngineMasks {
    this.#live();
    if (block >= this.#served) throw new StandInError("invalid", `block ${block} is not served`);
    return { bytes: this.#masks[block]!, generation: this.#generation };
  }

  info(): EngineTableInfo {
    this.#live();
    const ring = this.#engine.profile.ring;
    return {
      blocks: this.#served,
      generation: this.#generation,
      backend: this.#engine.options.backend ?? "cpu",
      cellsBytes: this.rows * ring * this.capacity * 2,
      packingBytes: this.#served * this.#engine.profile.packingBytes,
    };
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#engine.live.delete(this);
  }
}

/**
 * A block a stand-in serve replaced: its cells stand for its compiled state. `letGo` lets them go; the next answer makes
 * them again from the cells it takes back ({@link StandInPastBlock.take}), and they stay.
 */
export class StandInPastBlock implements EnginePastBlock {
  readonly block: number;
  readonly masks: Uint8Array;
  readonly table: StandInTable;
  readonly #engine: StandInEngine;
  #cells: Uint16Array | undefined;
  #making: Promise<Uint16Array> | undefined;
  #released = false;
  #made = 0;
  #failed = 0;

  constructor(engine: StandInEngine, table: StandInTable, block: number, cells: Uint16Array, masks: Uint8Array) {
    this.#engine = engine;
    this.table = table;
    this.block = block;
    this.#cells = cells;
    this.masks = masks;
    engine.past.add(this);
  }

  get released(): boolean {
    return this.#released;
  }

  #live(): void {
    if (this.#released) throw new StandInError("released", `the past block of block ${this.block} was released`);
  }

  letGo(): boolean {
    this.#live();
    const held = this.#cells !== undefined;
    this.#cells = undefined;
    return held;
  }

  /**
   * The states of `blocks` for one answer, taken now: at once when all are in memory; else a promise of them, those
   * missing made one after the other from `then` (every answered block's cells at the height answered), those another
   * answer makes joined.
   */
  static take(engine: StandInEngine, blocks: readonly StandInPastBlock[], then: readonly Uint16Array[]): Uint16Array[] | Promise<Uint16Array[]> {
    for (const b of blocks) b.#live();
    const held = blocks.map((b) => b.#cells);
    if (held.every((cells) => cells !== undefined)) return held;
    const start = blocks.filter((b) => b.#cells === undefined && b.#making === undefined);
    if (start.length > 0) {
      if (engine.pastMaking >= (engine.options.pastPlaces ?? Infinity)) throw new StandInError("past-busy", `${engine.pastMaking} calls make states of earlier heights again`);
      engine.pastMaking++;
      let before: Promise<unknown> = Promise.resolve();
      for (const b of start) {
        b.#making = before.then(() => b.#make(then[b.block]!.slice()));
        before = b.#making.catch(() => undefined);
      }
      void before.then(() => engine.pastMaking--);
    }
    return Promise.all(blocks.map((b, i) => held[i] ?? b.#making!));
  }

  async #make(cells: Uint16Array): Promise<Uint16Array> {
    try {
      await this.#engine.options.makeHook?.(this);
      if (!Buffer.from(this.#engine.masksOf(cells)).equals(Buffer.from(this.masks))) throw new StandInError("failed", `the state of block ${this.block} made again has other masks`);
    } catch (error) {
      this.#failed++;
      throw error instanceof StandInError ? error : new StandInError("failed", error instanceof Error ? error.message : String(error));
    } finally {
      this.#making = undefined;
    }
    this.#made++;
    this.#engine.pastMade++;
    if (!this.#released) this.#cells = cells;
    return cells;
  }

  info(): { readonly loaded: boolean; readonly bytes: number; readonly made: number; readonly madeMs: number; readonly failed: number } {
    this.#live();
    const loaded = this.#cells !== undefined;
    return { loaded, bytes: loaded ? this.#engine.profile.packingBytes : 0, made: this.#made, madeMs: 2 * this.#made, failed: this.#failed };
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#cells = undefined;
    this.#engine.past.delete(this);
  }
}
