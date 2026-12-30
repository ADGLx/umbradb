import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { ContractStateRef } from "../../../src/backbone/core-contract-states/read.js";
import { MIN_GZIP_BYTES, SentStates } from "../../../src/features/mod-contracts/sent-states.js";

/** The states `mod-contracts` keeps to be sent (`src/features/mod-contracts/sent-states.ts`), over a stand-in for the reader's `rebuild`. */

const SIGNAL = new AbortController().signal;
const refOf = (key: number): ContractStateRef => ({ height: 7n, key: new Uint8Array(32).fill(key), ledger: "v9" });
/** A state of `size` bytes that gzip makes smaller. */
const stateOf = (key: number, size: number): Uint8Array => Uint8Array.from({ length: size }, (_, index) => (index * key) % 50);

/** States of `size` bytes under `most` bytes of memory, and the keys rebuilt. */
function states(most: number, size = 10_000) {
  const rebuilt: number[] = [];
  const sent = new SentStates(most, async (ref) => {
    const key = ref.key[0]!;
    rebuilt.push(key);
    return stateOf(key, size);
  });
  return { sent, rebuilt };
}

describe("SentStates", () => {
  it("gives a state plain or compressed as asked, rebuilt once", async () => {
    const { sent, rebuilt } = states(1_000_000);
    const zipped = await sent.bytes(refOf(1), true, SIGNAL);
    expect(zipped.gzip).toBe(true);
    expect(zipped.bytes.length).toBeLessThan(10_000);
    expect(new Uint8Array(gunzipSync(zipped.bytes))).toEqual(stateOf(1, 10_000));
    // In memory of its own size, so what is kept is what is counted.
    expect(zipped.bytes.buffer.byteLength).toBe(zipped.bytes.length);
    // Compressed once: the same bytes again. Plain, from the compressed ones, and kept too.
    expect((await sent.bytes(refOf(1), true, SIGNAL)).bytes).toBe(zipped.bytes);
    const plain = await sent.bytes(refOf(1), false, SIGNAL);
    expect(plain).toEqual({ bytes: stateOf(1, 10_000), gzip: false });
    expect((await sent.bytes(refOf(1), false, SIGNAL)).bytes).toBe(plain.bytes);
    expect(rebuilt).toEqual([1]);
  });

  it("compresses a state it keeps plain without rebuilding it", async () => {
    const { sent, rebuilt } = states(1_000_000);
    await sent.bytes(refOf(1), false, SIGNAL);
    expect((await sent.bytes(refOf(1), true, SIGNAL)).gzip).toBe(true);
    expect(rebuilt).toEqual([1]);
  });

  it("sends a state under MIN_GZIP_BYTES plain, and keeps it", async () => {
    const { sent, rebuilt } = states(1_000_000, MIN_GZIP_BYTES - 1);
    for (let turn = 0; turn < 2; turn++) expect(await sent.bytes(refOf(1), true, SIGNAL)).toEqual({ bytes: stateOf(1, MIN_GZIP_BYTES - 1), gzip: false });
    expect(rebuilt).toEqual([1]);
    expect((await states(1_000_000, MIN_GZIP_BYTES).sent.bytes(refOf(1), true, SIGNAL)).gzip).toBe(true);
  });

  it("counts both forms towards one bound, the least recently used leaving first; 0 keeps none", async () => {
    const { sent, rebuilt } = states(20_000);
    await sent.bytes(refOf(1), false, SIGNAL);
    await sent.bytes(refOf(2), false, SIGNAL);
    // The compressed form of 2 takes room of 1's plain one.
    await sent.bytes(refOf(2), true, SIGNAL);
    await sent.bytes(refOf(2), false, SIGNAL);
    expect(rebuilt).toEqual([1, 2]);
    await sent.bytes(refOf(1), false, SIGNAL);
    expect(rebuilt).toEqual([1, 2, 1]);
    const none = states(0);
    for (const gzip of [true, true, false]) await none.sent.bytes(refOf(1), gzip, SIGNAL);
    expect(none.rebuilt).toEqual([1, 1, 1]);
  });

  it("compresses a state once for the callers who ask at once", async () => {
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const bytes = stateOf(1, 200_000);
    // As the reader does, one rebuild answers every caller that waits for it.
    const sent = new SentStates(1_000_000, async () => {
      await held;
      return bytes;
    });
    const asked = Array.from({ length: 5 }, () => sent.bytes(refOf(1), true, SIGNAL));
    letGo();
    const [first, ...others] = await Promise.all(asked);
    for (const other of others) expect(other.bytes).toBe(first!.bytes);
  });

  it("passes a rebuild's failure and the caller's signal on, and tries again for the next caller", async () => {
    let turn = 0;
    const signals: AbortSignal[] = [];
    const sent = new SentStates(1_000_000, async (_ref, signal) => {
      signals.push(signal);
      if (turn++ === 0) throw new RangeError("too large");
      return stateOf(1, 10_000);
    });
    await expect(sent.bytes(refOf(1), true, SIGNAL)).rejects.toThrow(RangeError);
    expect((await sent.bytes(refOf(1), true, SIGNAL)).gzip).toBe(true);
    expect(signals).toEqual([SIGNAL, SIGNAL]);
  });
});
