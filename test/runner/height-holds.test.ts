import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECK_EVERY_MS, HeightHolds, MAX_HELD, MAX_HELD_BYTES } from "../../src/runner/height-holds.js";

/**
 * The requests held until a height is served (`src/runner/height-holds.ts`), on fake timers: which requests are held,
 * every way a hold ends, the two bounds, the one timer, and the place and the bytes given back.
 */

const LIMIT = 10_000;

/** A served height the test moves. */
const servedAt = (height: bigint | null) => {
  const served = { height, reads: 0 };
  return {
    served,
    latest: () => {
      served.reads++;
      return served.height;
    },
  };
};

const NEVER = new AbortController().signal;

/** Whether `wait` has ended, kept as it happens. */
function watched(wait: Promise<void>): { ended: boolean } {
  const state = { ended: false };
  void wait.then(() => {
    state.ended = true;
  });
  return state;
}

/** Lets the promises that are settled run their callbacks. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe("which requests are held", () => {
  it("holds a request for exactly the next height, and no other", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest } = servedAt(8n);
    for (const height of [0n, 7n, 8n, 10n, 11n]) await holds.wait(height, latest, 5, NEVER);
    expect([holds.size, holds.bytes, vi.getTimerCount()]).toEqual([0, 0, 0]);
    const next = watched(holds.wait(9n, latest, 5, NEVER));
    await settle();
    expect([next.ended, holds.size, holds.bytes]).toEqual([false, 1, 5]);
    holds.close();
  });

  it("holds height 0 for no module: before the first height there is no latest, so nothing is next", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest } = servedAt(null);
    await holds.wait(0n, latest, 0, NEVER);
    await holds.wait(1n, latest, 0, NEVER);
    expect(holds.size).toBe(0);
  });

  it.each([{ limitMs: 0 }, {}])("holds nothing with %o", async (options) => {
    const holds = new HeightHolds(options);
    const { latest, served } = servedAt(8n);
    await holds.wait(9n, latest, 0, NEVER);
    expect([holds.size, served.reads]).toEqual([0, 0]);
  });

  it("holds nothing for a client that already left", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    await holds.wait(9n, servedAt(8n).latest, 0, AbortSignal.abort());
    expect(holds.size).toBe(0);
  });
});

describe("how a hold ends, its place and its bytes given back", () => {
  it.each([9n, 12n])("when the latest height becomes %s, at the next check", async (now) => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest, served } = servedAt(8n);
    const held = watched(holds.wait(9n, latest, 7, NEVER));
    await vi.advanceTimersByTimeAsync(3 * CHECK_EVERY_MS);
    expect(held.ended).toBe(false);
    served.height = now;
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS - 1);
    expect(held.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect([held.ended, holds.size, holds.bytes]).toEqual([true, 0, 0]);
  });

  it("when there is no latest height any more", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest, served } = servedAt(8n);
    const held = watched(holds.wait(9n, latest, 7, NEVER));
    served.height = null;
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect([held.ended, holds.size, holds.bytes]).toEqual([true, 0, 0]);
  });

  it("when its limit has passed, each hold by its own", async () => {
    const holds = new HeightHolds({ limitMs: 1_000 });
    const { latest } = servedAt(8n);
    const first = watched(holds.wait(9n, latest, 7, NEVER));
    await vi.advanceTimersByTimeAsync(400);
    const second = watched(holds.wait(9n, latest, 3, NEVER));
    await vi.advanceTimersByTimeAsync(599);
    expect([first.ended, second.ended]).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect([first.ended, second.ended, holds.size, holds.bytes]).toEqual([true, false, 1, 3]);
    await vi.advanceTimersByTimeAsync(400);
    expect([second.ended, holds.size, holds.bytes]).toEqual([true, 0, 0]);
  });

  it("when its client disconnects, at once, and only its own", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest } = servedAt(8n);
    const client = new AbortController();
    const gone = watched(holds.wait(9n, latest, 7, client.signal));
    const stays = watched(holds.wait(9n, latest, 3, NEVER));
    client.abort();
    await settle();
    expect([gone.ended, stays.ended, holds.size, holds.bytes]).toEqual([true, false, 1, 3]);
    holds.close();
  });

  it("when it is closed: every hold, and none is made after", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest } = servedAt(8n);
    const held = [1, 2, 3].map((bytes) => watched(holds.wait(9n, latest, bytes, NEVER)));
    holds.close();
    await settle();
    expect([held.map((one) => one.ended), holds.size, holds.bytes]).toEqual([[true, true, true], 0, 0]);
    await holds.wait(9n, latest, 1, NEVER);
    expect(holds.size).toBe(0);
    holds.close();
  });

  it("stops listening to its client's signal, however it ended", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest, served } = servedAt(8n);
    const client = new AbortController();
    const add = vi.spyOn(client.signal, "addEventListener");
    const remove = vi.spyOn(client.signal, "removeEventListener");
    const held = holds.wait(9n, latest, 7, client.signal);
    served.height = 9n;
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    await held;
    expect([add.mock.calls.length, remove.mock.calls.length]).toEqual([1, 1]);
    expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
    // Its end after its end gives nothing back twice.
    const next = watched(holds.wait(10n, latest, 5, NEVER));
    client.abort();
    await settle();
    expect([next.ended, holds.size, holds.bytes]).toEqual([false, 1, 5]);
    holds.close();
  });
});

describe("the two bounds", () => {
  it(`holds ${MAX_HELD} requests: the next goes on at once, until one ends`, async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest } = servedAt(8n);
    const client = new AbortController();
    void holds.wait(9n, latest, 0, client.signal);
    for (let i = 1; i < MAX_HELD; i++) void holds.wait(9n, latest, 0, NEVER);
    expect([MAX_HELD, holds.size]).toEqual([256, 256]);
    await holds.wait(9n, latest, 0, NEVER);
    expect(holds.size).toBe(256);
    client.abort();
    expect(holds.size).toBe(255);
    const again = watched(holds.wait(9n, latest, 0, NEVER));
    await settle();
    expect([again.ended, holds.size]).toEqual([false, 256]);
    holds.close();
  });

  it("holds 64 MiB of bodies: a body that would pass it goes on at once, a smaller one is held", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest } = servedAt(8n);
    void holds.wait(9n, latest, MAX_HELD_BYTES - 10, NEVER);
    await holds.wait(9n, latest, 11, NEVER);
    expect([MAX_HELD_BYTES, holds.size]).toEqual([64 * 1024 * 1024, 1]);
    const fits = watched(holds.wait(9n, latest, 10, NEVER));
    const empty = watched(holds.wait(9n, latest, 0, NEVER));
    await settle();
    expect([fits.ended, empty.ended, holds.size, holds.bytes]).toEqual([false, false, 3, MAX_HELD_BYTES]);
    holds.close();
    expect(holds.bytes).toBe(0);
  });
});

describe("the timer", () => {
  it("is one for every hold, and none runs while nothing is held", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const { latest, served } = servedAt(8n);
    expect(vi.getTimerCount()).toBe(0);
    for (let i = 0; i < 50; i++) void holds.wait(9n, latest, 1, NEVER);
    expect(vi.getTimerCount()).toBe(1);
    served.reads = 0;
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    // One check reads each hold's latest height once, from memory.
    expect([served.reads, vi.getTimerCount()]).toEqual([50, 1]);
    served.height = 9n;
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect([holds.size, vi.getTimerCount()]).toEqual([0, 0]);
    // It starts again with the next hold.
    void holds.wait(10n, latest, 1, NEVER);
    expect(vi.getTimerCount()).toBe(1);
    holds.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks the holds of two modules, each against its own latest height", async () => {
    const holds = new HeightHolds({ limitMs: LIMIT });
    const a = servedAt(8n);
    const b = servedAt(100n);
    const ofA = watched(holds.wait(9n, a.latest, 1, NEVER));
    const ofB = watched(holds.wait(101n, b.latest, 1, NEVER));
    b.served.height = 101n;
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect([ofA.ended, ofB.ended, holds.size]).toEqual([false, true, 1]);
    holds.close();
  });
});
