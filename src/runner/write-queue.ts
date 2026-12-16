/** The writes one module API request queues, until its handler settles. */

import type { QueuedWrite, RequestWrites } from "../db/api.js";

export class WriteQueue implements RequestWrites {
  readonly #writes: QueuedWrite[] = [];
  #open = true;

  // A property, so that a handler may take it out of its context.
  readonly queueWrite = (sql: string, params: readonly unknown[] = []): void => {
    if (!this.#open) throw new Error("queueWrite was called after its handler ended: the write would be lost");
    this.#writes.push({ sql, params });
  };

  /** Ends the queue and gives what it holds, in order. */
  close(): readonly QueuedWrite[] {
    this.#open = false;
    return this.#writes;
  }
}
