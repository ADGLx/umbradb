import type { ApiChannel } from "../../src/library/channels.js";

/**
 * What the channel tests share: test-owned channels that follow the `ApiChannel` contract (whole messages in order,
 * kept until a listener registers, delivered on a later turn as a `MessagePort` does), and a wait. Imports nothing of
 * Vitest.
 */

/** How a test-owned end behaves. */
export interface TestEndOptions {
  /** What its `bufferedAmount()` answers; the end has no `bufferedAmount` without it. */
  readonly bufferedAmount?: () => number;
  /** When set, its `onClose` listeners are never called (a carrier that tells no close). */
  readonly silent?: boolean;
  /** When set, the end has a `terminate()`. */
  readonly terminate?: boolean;
}

/** One end of a test-owned channel, with what was done to it. */
export interface TestEnd extends ApiChannel {
  /** How often its `close()` and `terminate()` were called. */
  readonly closes: number;
  readonly terminations: number;
  /** How many listeners of each kind it holds now (UmbraDB disposes of its own at the end). */
  readonly listeners: { readonly message: number; readonly close: number };
  /** Whether the channel ended (either end closed). */
  readonly ended: boolean;
}

/** A test-owned channel: two ends, each delivering to the other (see the module comment). */
export function channelPair(a: TestEndOptions = {}, b: TestEndOptions = {}): [TestEnd, TestEnd] {
  let ended = false;
  const make = (options: TestEndOptions) => {
    const messageListeners = new Set<(message: string) => void>();
    const closeListeners = new Set<() => void>();
    const kept: string[] = [];
    const state = { closes: 0, terminations: 0 };
    const deliver = (message: string): void => {
      if (messageListeners.size === 0) {
        kept.push(message);
        return;
      }
      for (const listener of [...messageListeners]) listener(message);
    };
    const end = (): void => {
      if (ended) return;
      ended = true;
      setImmediate(() => {
        for (const one of ends) one.told();
      });
    };
    const channel = {
      deliver,
      told: () => {
        if (options.silent === true) return;
        for (const listener of [...closeListeners]) listener();
      },
      end: {
        send(message: string) {
          if (ended) return;
          // A message sent before the channel ended is delivered, before the end is told (as a MessagePort does).
          const other = ends.find((one) => one !== self) as (typeof ends)[number];
          setImmediate(() => other.deliver(message));
        },
        onMessage(listener: (message: string) => void) {
          messageListeners.add(listener);
          const now = kept.splice(0);
          if (now.length > 0) {
            setImmediate(() => {
              for (const message of now) listener(message);
            });
          }
          return () => {
            messageListeners.delete(listener);
          };
        },
        onClose(listener: () => void) {
          closeListeners.add(listener);
          return () => {
            closeListeners.delete(listener);
          };
        },
        close() {
          state.closes += 1;
          end();
        },
        ...(options.terminate === true
          ? {
              terminate() {
                state.terminations += 1;
                end();
              },
            }
          : {}),
        ...(options.bufferedAmount === undefined ? {} : { bufferedAmount: options.bufferedAmount }),
        get closes() {
          return state.closes;
        },
        get terminations() {
          return state.terminations;
        },
        get listeners() {
          return { message: messageListeners.size, close: closeListeners.size };
        },
        get ended() {
          return ended;
        },
      } as TestEnd,
    };
    const self = channel;
    return channel;
  };
  const ends = [make(a), make(b)];
  return [(ends[0] as (typeof ends)[number]).end, (ends[1] as (typeof ends)[number]).end];
}

/** Waits until `holds` is true, or rejects after `ms`. */
export async function until(holds: () => boolean, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
