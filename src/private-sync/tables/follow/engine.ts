/**
 * The seam to the tables' engine: what the follower needs of the server's IPIR+SP add-on. `IpirSpAddon` and
 * `IpirSpTable` (`../../ipir-sp/`) fit it as they are (a type-level test checks it); a sync module calls the add-on's
 * `load()` and passes it in. The tests of the default run pass a stand-in kept under `test/`.
 *
 * What the follower relies on (`docs/private-sync/ipir-sp/server-addon.md`): every array a call is given is copied
 * before the call returns; `prepareBlock` puts nothing in place; `serve` puts one table's prepared blocks in place
 * together, synchronously, all or none; an answer takes the table's served blocks when it is called and says the
 * generation it was made at; a table's generation is raised by each serve.
 *
 * For the window of past heights it relies on these too: a preparation gives the cells each run replaced, as the
 * block was served; a serve hands back the blocks it replaced (`previous`), kept until released; `answerPast` answers
 * as the table was at an earlier height from the cells written since (each once, with its value then) and, for each
 * block that changed since, the replaced block valid then; an answer that took a state finishes whatever is let go or
 * released after; an answer that needs a state let go has it made again from those cells, once for the answers that need
 * it meanwhile, and the state stays in memory after (`info().loaded`) until it is let go again. The engine makes few
 * states at a time: an answer that must start one past that is refused (kind `past-busy`), nothing answered.
 */

/** The pools a full build runs on: `main`, where answers and a block's compile run, or `build`, at a lower priority. */
export type EnginePool = "main" | "build";

/** What a table is built from: its served blocks' cells, column-major, in parts of whole blocks given in order. */
export interface EngineBuildInput {
  readonly rows: number;
  /** Column blocks allocated. */
  readonly capacity: number;
  /** Each part is copied when it is given, so the iterable may hand the same array again with the next part. */
  readonly blocks: AsyncIterable<Uint16Array>;
  readonly pool?: EnginePool;
}

/** A built table and each served block's masks. */
export interface EngineBuilt {
  readonly table: EngineTable;
  readonly blockMasks: readonly Uint8Array[];
  /** The table's generation those masks belong to. */
  readonly generation: number;
  /** The build's time on its pool, in milliseconds. */
  readonly buildMs: number;
}

/** A run of cells along one row of a table, inside the block prepared: cell i at column `col + i`. */
export interface EngineRun {
  readonly row: number;
  readonly col: number;
  readonly cells: Uint16Array;
}

/** A block compiled aside and not served yet. */
export interface EnginePrepared {
  readonly id: number;
  /** The number of the table it was prepared for. */
  readonly table: number;
  readonly block: number;
  /** The block's masks once it is served. */
  readonly masks: Uint8Array;
  readonly hintsMs: number;
  readonly packingMs: number;
  readonly compileMs: number;
  /** For each run given, in order, the cells it replaced, as the block was served when it was prepared. */
  readonly replaced: readonly Uint16Array[];
}

/** What a serve did. */
export interface EngineServed {
  /** Column blocks served after it. */
  readonly blocks: number;
  /** The table's generation after it. */
  readonly generation: number;
  /** The blocks it replaced, as they were served, each held until released. */
  readonly previous: readonly EnginePastBlock[];
}

/** A block a serve replaced: its masks, and its compiled state as it was served. */
export interface EnginePastBlock {
  /** The block's index in its table. */
  readonly block: number;
  readonly masks: Uint8Array;
  /** Lets its state go from memory; the next answer that needs it makes it again. Whether it was there. */
  letGo(): boolean;
  /** Whether its state is in memory and its bytes, times it was made again and how long that took, and times that failed. */
  info(): { readonly loaded: boolean; readonly bytes: number; readonly made: number; readonly madeMs: number; readonly failed: number };
  /** Frees it; an answer that took its state, or waits for it, is finished with it. */
  release(): void;
}

/** What an answer at an earlier height answers with, beside the call. */
export interface EnginePastCall {
  /** The column blocks the table served then. */
  readonly blocks: number;
  /** For each of them that changed since, the replaced block valid then. */
  readonly states: readonly EnginePastBlock[];
  /** The cells written since, each once: rows, columns (the table's) and values then. */
  readonly rows: Uint32Array;
  readonly cols: Uint32Array;
  readonly before: Uint16Array;
}

/** A call's answers, laid end to end, with the generation of the table they were made at. */
export interface EngineAnswers {
  readonly answers: Uint8Array;
  readonly generation: number;
}

/** A block's masks with the generation they were read at. */
export interface EngineMasks {
  readonly bytes: Uint8Array;
  readonly generation: number;
}

/** What a table holds. */
export interface EngineTableInfo {
  /** Column blocks served. */
  readonly blocks: number;
  readonly generation: number;
  /** The backend that answers it: `cpu`, or a device's. */
  readonly backend: string;
  /** Bytes of the cells allocated for the whole capacity. */
  readonly cellsBytes: number;
  /** Bytes of the served blocks' compiled state. */
  readonly packingBytes: number;
}

/** One table of the engine. */
export interface EngineTable {
  readonly rows: number;
  /** Column blocks allocated. */
  readonly capacity: number;
  /** Compiles a block aside, off the JavaScript thread, from its cells as served now with `runs` written over them. */
  prepareBlock(block: number, edits?: { readonly runs?: readonly EngineRun[] }): Promise<EnginePrepared>;
  /** Serves prepared blocks of this table together, at once, on the calling thread; a refusal serves none. */
  serve(prepared: readonly EnginePrepared[]): EngineServed;
  /** Drops a prepared block. */
  discard(prepared: EnginePrepared): boolean;
  /**
   * Answers a call with the blocks served when it is called. A request the scheme refuses rejects with an error whose
   * `kind` is `refused`.
   */
  answer(call: Uint8Array): Promise<EngineAnswers>;
  /**
   * Answers a call as the table was at an earlier height ({@link EnginePastCall}), with the blocks served when it is
   * called; the generation is the table's then. Refused as `answer` refuses a call, then with an error whose `kind` is
   * `past-busy` when it must start making a state again and the engine makes as many as it does at a time.
   */
  answerPast(call: Uint8Array, past: EnginePastCall): Promise<EngineAnswers>;
  /** A served block's masks. */
  masks(block: number): EngineMasks;
  info(): EngineTableInfo;
  /** Frees the table; an answer in flight keeps it until it ends. */
  release(): void;
}

/** The engine: tables built on a pool. */
export interface TableEngine {
  build(input: EngineBuildInput): Promise<EngineBuilt>;
}

/** Whether an engine's error is the scheme refusing a request (the wallet's mistake, not the server's). */
export function isRefused(error: unknown): boolean {
  return kindOf(error) === "refused";
}

/** Whether an engine's error is its bound of answers in flight: nothing was answered, and the call may be made again. */
export function isBusy(error: unknown): boolean {
  return kindOf(error) === "busy";
}

/** Whether an engine's error is its bound of states made again at a time: nothing was answered, and the call may be made again. */
export function isPastBusy(error: unknown): boolean {
  return kindOf(error) === "past-busy";
}

function kindOf(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { kind?: unknown }).kind : undefined;
}
