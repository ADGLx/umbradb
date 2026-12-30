/**
 * The bytes of the contract states `getState` sends, plain or gzip-compressed (`../../backbone/core-contract-states/read.ts`
 * rebuilds a state from its nodes).
 *
 * - **Kept in memory**: each form asked for, under the state's key, so a state is rebuilt once and compressed once
 *   while it is kept. Both forms count towards one number of bytes; the least recently used leaves first
 *   (`KeptStates`). A state never changes under its key, so nothing kept goes stale.
 * - **Only what is asked for is kept.** A state asked for compressed alone is not kept plain: a later caller who wants
 *   it plain gets it from the compressed form.
 * - **A small state is sent plain** ({@link MIN_GZIP_BYTES}), whatever the client takes.
 * - **Off the main thread**: zlib works in Node's thread pool. Callers who ask for one form at once wait for the same work.
 */

import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { KeptStates } from "../../backbone/core-contract-states/kept-states.js";
import type { ContractStateRef } from "../../backbone/core-contract-states/read.js";

/** The size below which a state is not compressed: it fits in two network packets, and the smallest ones grow. */
export const MIN_GZIP_BYTES = 2_048;

/** gzip's level: of those measured on real states, 1 takes half the time of 6 and its answers are 2% larger. */
const GZIP_LEVEL = 1;

const compress = promisify<Uint8Array, { level: number }, Buffer>(gzip);
const decompress = promisify<Uint8Array, Buffer>(gunzip);

/** A state's bytes as they are sent: `ContractState.serialize`'s, gzip-compressed when `gzip`. */
export interface SentState {
  readonly bytes: Uint8Array;
  readonly gzip: boolean;
}

/** The states a module sends (see the module comment). */
export class SentStates {
  readonly #rebuild: (ref: ContractStateRef, signal: AbortSignal) => Promise<Uint8Array>;
  readonly #kept: KeptStates;
  /** The forms being made from the other one, by the id they are kept under. */
  readonly #making = new Map<string, Promise<Uint8Array>>();

  /** Keeps `most` bytes at most, 0 keeping none; `rebuild` gives a state's bytes, or rejects once `signal` is aborted. */
  constructor(most: number, rebuild: (ref: ContractStateRef, signal: AbortSignal) => Promise<Uint8Array>) {
    this.#kept = new KeptStates(most);
    this.#rebuild = rebuild;
  }

  /** The state's bytes, compressed when `gzip` and it is worth it. */
  async bytes(ref: ContractStateRef, gzip: boolean, signal: AbortSignal): Promise<SentState> {
    const id = `${ref.ledger}:${Buffer.from(ref.key).toString("hex")}`;
    const gzipId = `${id}.gz`;
    const packed = this.#kept.get(gzipId) ?? (await this.#making.get(gzipId));
    if (gzip && packed !== undefined) return { bytes: packed, gzip };
    const kept = this.#kept.get(id);
    const plain = kept ?? (packed === undefined ? await this.#rebuild(ref, signal) : await this.#make(id, () => decompress(packed)));
    if (gzip && plain.length >= MIN_GZIP_BYTES) return { bytes: await this.#make(gzipId, () => compress(plain, { level: GZIP_LEVEL })), gzip };
    if (kept === undefined) this.#kept.keep(id, plain);
    return { bytes: plain, gzip: false };
  }

  /** The form `make` gives, kept under `id`; the one being made when there is one. */
  #make(id: string, make: () => Promise<Buffer>): Promise<Uint8Array> {
    const making = this.#making.get(id);
    if (making !== undefined) return making;
    const made = make()
      .then((buffer) => {
        // In memory of its own size: zlib's may be part of a larger block, which KeptStates would not count.
        const bytes = new Uint8Array(buffer);
        this.#kept.keep(id, bytes);
        return bytes;
      })
      .finally(() => this.#making.delete(id));
    this.#making.set(id, made);
    return made;
  }
}
