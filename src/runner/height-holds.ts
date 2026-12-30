/**
 * The requests held until a height is served (`untilHeight` of a middleware's context, `../modules/middleware.ts`): one
 * {@link HeightHolds} for each module API, which holds them in memory. A held request has opened no read.
 *
 * - **What is held**: a request for exactly the height after the latest one. Any other goes on at once.
 * - **How a hold ends**: the latest height reached the one asked; there is no latest height any more; the limit passed;
 *   the client disconnected; or the module API closes. The request then goes on, whichever it was.
 * - **One timer** for every hold reads their latest heights again each {@link CHECK_EVERY_MS}. It runs only while a
 *   request is held, so a limit ends a hold at the first check after it.
 * - **Two bounds**: {@link MAX_HELD} requests, and {@link MAX_HELD_BYTES} of request bodies between them. A request beyond
 *   either is not held. A hold that ends gives back its place and its bytes, however it ended.
 */

/** How often the latest height is read again while a request is held, in milliseconds. */
export const CHECK_EVERY_MS = 100;
/** The most requests held at once. */
export const MAX_HELD = 256;
/** The most bytes the bodies of the held requests take together: 64 MiB. */
export const MAX_HELD_BYTES = 67_108_864;

/** One held request. */
interface Hold {
  readonly height: bigint;
  readonly latest: () => bigint | null;
  /** When its limit passes, on the monotonic clock. */
  readonly until: number;
  /** Ends it: its place and its bytes are given back, and its request goes on. */
  readonly end: () => void;
}

/** A timer's handle as Node.js gives it; a browser's is a number, which has no `unref`. */
type TimerHandle = { readonly unref?: () => unknown };

/** The held requests of one module API (see the module comment). */
export class HeightHolds {
  readonly #limitMs: number;
  readonly #held = new Set<Hold>();
  #bytes = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  /** `limitMs`: how long a request is held at most, in milliseconds; 0 or absent holds none. */
  constructor(options: { readonly limitMs?: number | undefined } = {}) {
    this.#limitMs = options.limitMs ?? 0;
  }

  /** How many requests are held. */
  get size(): number {
    return this.#held.size;
  }

  /** How many bytes the bodies of the held requests take. */
  get bytes(): number {
    return this.#bytes;
  }

  /**
   * Holds a request for `height`, its body of `bodyBytes`, until one of the module comment's ends; resolves at once when
   * it is not held. `latest` gives the newest height served from memory, or null, and never throws. Never rejects.
   */
  wait(height: bigint, latest: () => bigint | null, bodyBytes: number, signal: AbortSignal): Promise<void> {
    if (this.#closed || this.#limitMs <= 0 || signal.aborted) return Promise.resolve();
    const now = latest();
    if (now === null || height !== now + 1n) return Promise.resolve();
    if (this.#held.size >= MAX_HELD || this.#bytes + bodyBytes > MAX_HELD_BYTES) return Promise.resolve();
    return new Promise((resolve) => {
      const end = (): void => {
        if (!this.#held.delete(hold)) return;
        this.#bytes -= bodyBytes;
        signal.removeEventListener("abort", end);
        if (this.#held.size === 0) this.#rest();
        resolve();
      };
      const hold: Hold = { height, latest, until: performance.now() + this.#limitMs, end };
      this.#held.add(hold);
      this.#bytes += bodyBytes;
      signal.addEventListener("abort", end, { once: true });
      this.#watch();
    });
  }

  /** Ends every hold; none is made after. */
  close(): void {
    this.#closed = true;
    for (const hold of this.#held) hold.end();
  }

  /** Starts the timer, if it does not run. It keeps no process alive by itself. */
  #watch(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => this.#check(), CHECK_EVERY_MS);
    (this.#timer as unknown as TimerHandle).unref?.();
  }

  /** Stops the timer: nothing is held. */
  #rest(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Ends the holds whose height is served, that have no latest height any more, or whose limit passed. */
  #check(): void {
    const at = performance.now();
    for (const hold of this.#held) {
      const now = hold.latest();
      if (now === null || now >= hold.height || at >= hold.until) hold.end();
    }
  }
}
