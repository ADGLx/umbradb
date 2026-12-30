/**
 * The contract states a reader keeps in memory (`./read.ts`), up to a number of bytes. A state never changes under its
 * key, so nothing kept goes stale: a state leaves only when others need its room, the least recently used first.
 */
export class KeptStates {
  readonly #most: number;
  /** By id, the least recently used first. */
  readonly #states = new Map<string, Uint8Array>();
  #bytes = 0;

  /** Keeps `most` bytes of states at most; 0 keeps none. */
  constructor(most: number) {
    this.#most = most;
  }

  /** The bytes kept now. */
  get bytes(): number {
    return this.#bytes;
  }

  /** The state kept under `id`, now the most recently used; undefined when none is. */
  get(id: string): Uint8Array | undefined {
    const state = this.#states.get(id);
    if (state === undefined) return undefined;
    this.#states.delete(id);
    this.#states.set(id, state);
    return state;
  }

  /** Keeps `state` under `id`, others leaving until it fits. One larger than the whole limit is not kept, and none leaves. */
  keep(id: string, state: Uint8Array): void {
    if (this.#most === 0 || state.length > this.#most) return;
    this.#drop(id);
    this.#states.set(id, state);
    this.#bytes += state.length;
    for (const oldest of this.#states.keys()) {
      if (this.#bytes <= this.#most) break;
      this.#drop(oldest);
    }
  }

  #drop(id: string): void {
    const state = this.#states.get(id);
    if (state === undefined) return;
    this.#states.delete(id);
    this.#bytes -= state.length;
  }
}
