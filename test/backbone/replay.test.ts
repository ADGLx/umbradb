import { describe, expect, it } from "vitest";
import { applyBlock, bindCoreLedgerState } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { applyAgain } from "../../src/backbone/core-ledger-state/replay.js";
import { STATES_TABLE } from "../../src/backbone/core-ledger-state/sql.js";
import { type Statement, statementText } from "../../src/db/repeated-statements.js";
import type { ApplyBlock, LoadState } from "../../src/ledger/worker/engine.js";
import type { LedgerHost } from "../../src/ledger/worker/host.js";
import type { BlockContext, ProcessContext } from "../../src/modules/declaration.js";
import type { BlockRef } from "../../src/runner/block-source.js";

// The blocks since the last reset height applied again (`../../src/backbone/core-ledger-state/replay.ts`), over a fake
// worker that holds one state at a time and applies a block only on the state before it, as the engine does. The real
// worker, killed between two reset heights, is `ledger-resume.test.ts`'s.

const bytes = (value: number): Uint8Array => new Uint8Array(32).fill(value);
const stateKey = (height: number): Uint8Array => bytes(0x40 + height);
const stateRoot = (height: number): Uint8Array => Uint8Array.of(0, ...stateKey(height));
const hashOf = (height: number): Uint8Array => bytes(height + 1);
const heightOf = (value: bigint): number => Number(value);

/** A worker whose state after a block is {@link stateKey}'s, but for the heights of `differs`. */
function fakeWorker(differs: { readonly key?: number; readonly root?: number } = {}) {
  const calls: string[] = [];
  let held: number | null = null;
  let pending: number | null = null;
  const applied: ApplyBlock[] = [];
  const host = {
    lend: () => async () => undefined,
    async hold(input: LoadState) {
      calls.push(`hold ${input.height}`);
      return held === heightOf(input.height) ? { stateRoot: stateRoot(held), loaded: false } : null;
    },
    async load(input: LoadState) {
      calls.push(`load ${input.height}`);
      expect(input).toMatchObject({ hash: hashOf(heightOf(input.height)), stateKey: stateKey(heightOf(input.height)) });
      held = heightOf(input.height);
      return { stateRoot: differs.root === held ? bytes(9) : stateRoot(held), loaded: true };
    },
    async apply(input: ApplyBlock) {
      calls.push(`apply ${input.height}`);
      const height = heightOf(input.height);
      if (held !== height - 1) throw new Error(`the worker holds the state after ${held}, not the one before ${height}`);
      applied.push(input);
      pending = height;
      return {
        ledger: input.ledger,
        height: input.height,
        stateKey: differs.key === height ? bytes(9) : stateKey(height),
        stateRoot: differs.root === height ? bytes(9) : stateRoot(height),
        summary: { zswapFirstFree: 0n, zswapRoot: bytes(1), dustCommitmentFirstFree: 0n, dustCommitmentRoot: bytes(1), dustGenerationFirstFree: 0n, dustGenerationRoot: bytes(1) },
        output: { results: [], events: [], logs: [] },
        contracts: [],
        transactionKeys: [],
        batch: { inserts: [], rootCounts: [] },
      };
    },
    async commit(block: BlockRef) {
      calls.push(`commit ${block.height}`);
      held = pending;
      return true;
    },
    async release(drop: { readonly upTo: bigint }) {
      calls.push(`release ${drop.upTo}`);
      return 0;
    },
  };
  return { host: host as unknown as LedgerHost, calls, applied };
}

/** The tables after block 60, holding the states of `rows` heights; `unstored` ones have no node row. */
function tables(rows: readonly number[], unstored: readonly number[] = [], ledgerOf: (height: number) => string = () => "v9") {
  const state = (height: number) => ({
    height: BigInt(height),
    state_key: stateKey(height),
    state_root: stateRoot(height),
    hash: hashOf(height),
    ms: BigInt(height) * 6_000n,
    ledger_version: ledgerOf(height),
    stored: !unstored.includes(height),
  });
  return {
    height: null,
    async query(statement: Statement, params: unknown[] = []) {
      const sql = statementText(statement);
      const [from, to] = params as [bigint, bigint];
      if (sql.includes(") AS stored")) return rows.filter((height) => height >= heightOf(from) && height <= heightOf(to)).map(state);
      if (sql.includes("JOIN core_block_commit.blocks")) return rows.includes(heightOf(from)) ? [state(heightOf(from))] : [];
      if (sql.includes("extract(epoch")) return [{ ms: from * 6_000n }];
      if (sql.includes("height >= $1")) return rows.filter((height) => height >= heightOf(from) && height < heightOf(to)).map((height) => ({ height: BigInt(height), state_key: stateKey(height) }));
      throw new Error(`the fake read has no answer for ${sql}`);
    },
  };
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const contextOf = (block: BlockRef, refetch = true): BlockContext =>
  ({
    ...block,
    items: new Map<string, unknown>([
      ["block-header", { specVersion: 2_000_000, timestampMs: block.height * 6_000n }],
      ["block-parsed", { ledger: "v9", transactions: [] }],
      ["tx-results", []],
      ["ledger-version", "v9"],
    ]),
    settings: {},
    active: () => false,
    refetch,
  }) as unknown as BlockContext;
const refOf = (height: number): BlockRef => ({ height: BigInt(height), hash: hashOf(height), parentHash: hashOf(height - 1) });

describe("the blocks since the last reset height applied again", () => {
  const inputOf = async (b: BlockContext, parent: { readonly height: bigint }) => ({ height: b.height, ledger: "v9", parent: parent.height, release: [] }) as unknown as ApplyBlock;

  it("loads the state at the reset height, applies each block after it on the one before, and commits it in the worker", async () => {
    const { host, calls, applied } = fakeWorker();
    const asked: BlockRef[] = [];
    const again = applyAgain({ host, read: tables(range(38, 43)), from: 40n, to: 43n, blockAgain: async (block) => (asked.push(block), contextOf(block)), inputOf });
    await expect(again).resolves.toBe(3);
    expect(calls).toEqual(["load 40", ...[41, 42, 43].flatMap((h) => [`apply ${h}`, `commit ${h}`, `release ${h}`])]);
    expect(applied.map((input) => (input as unknown as { parent: bigint }).parent)).toEqual([40n, 41n, 42n]);
    // The blocks the database stores, asked for by their stored hashes.
    expect(asked).toEqual([41, 42, 43].map(refOf));
  });

  it("tells the worker nothing when a state of the range is not stored", async () => {
    for (const read of [tables(range(41, 43)), tables([40, 42, 43]), tables(range(40, 43), [41]), tables(range(40, 43), [40])]) {
      const { host, calls } = fakeWorker();
      await expect(applyAgain({ host, read, from: 40n, to: 43n, blockAgain: async (block) => contextOf(block), inputOf })).resolves.toBeNull();
      expect(calls).toEqual([]);
    }
  });

  it("fails naming the block when a state made again is not the stored one", async () => {
    const run = (differs: Parameters<typeof fakeWorker>[0]) =>
      applyAgain({ host: fakeWorker(differs).host, read: tables(range(40, 43)), from: 40n, to: 43n, blockAgain: async (block) => contextOf(block), inputOf });
    await expect(run({ key: 42 })).rejects.toThrow(new RegExp(`after block 42, made again from the state after block 40, has the key 0x09.*${STATES_TABLE} stores 0x6a`));
    await expect(run({ root: 42 })).rejects.toThrow(/after block 42, .* has the root 0x09/);
    await expect(run({ root: 40 })).rejects.toThrow(/after block 40, .* has the root 0x09/);
  });

  it("fails with a block's own error at its turn, and starts again from the reset height", async () => {
    const { host, calls } = fakeWorker();
    let down = true;
    const blockAgain = async (block: BlockRef): Promise<BlockContext> => {
      if (down && block.height >= 42n) throw new Error(`the node has no block ${block.height}`);
      return contextOf(block);
    };
    const again = () => applyAgain({ host, read: tables(range(40, 43)), from: 40n, to: 43n, blockAgain, inputOf });
    await expect(again()).rejects.toThrow("the node has no block 42");
    down = false;
    calls.length = 0;
    await expect(again()).resolves.toBe(3);
    expect(calls[0]).toBe("load 40");
  });
});

describe("core-ledger-state's first block after a restart", () => {
  function process(worker: ReturnType<typeof fakeWorker>, asked: bigint[] = []): ProcessContext {
    const p: ProcessContext = {
      items: new Map([["config", { entries: [{ id: "core", start: 0, buildVersion: true, settings: { retainStates: 0 } }] }]]),
      revisions: [],
      publish() {},
      provided: () => false,
    } as unknown as ProcessContext;
    bindCoreLedgerState(p, {
      ledger: worker.host,
      source: { ledgerStateRoot: async (block: BlockRef) => stateRoot(heightOf(block.height)), genesisState: async () => bytes(0) } as never,
      blockAgain: async (block) => (asked.push(block.height), contextOf(block)),
    });
    return p;
  }
  const options = { nodeForms: false };

  it("makes the state before it again from the last reset height's, releasing nothing there", async () => {
    const worker = fakeWorker();
    const asked: bigint[] = [];
    await applyBlock(process(worker, asked), contextOf(refOf(48)), tables(range(40, 47)), options);
    expect(asked).toEqual([41n, 42n, 43n, 44n, 45n, 46n, 47n]);
    expect(worker.calls.slice(0, 2)).toEqual(["hold 47", "load 40"]);
    expect(worker.calls.slice(-2)).toEqual(["hold 47", "apply 48"]);
    expect(worker.applied.map(({ height, release }) => [height, (release as readonly unknown[]).length])).toEqual([...range(41, 47).map((h) => [BigInt(h), 0]), [48n, 1]]);
    // Each with its parent's stored time.
    expect(worker.applied.map((input) => input.parentTimestampMs)).toEqual(range(40, 47).map((h) => BigInt(h) * 6_000n));
  });

  it("loads the state itself at a reset height, and when the states since the last one are not stored", async () => {
    const at = fakeWorker();
    await applyBlock(process(at), contextOf(refOf(51)), tables(range(40, 50)), options);
    expect(at.calls).toEqual(["hold 50", "load 50", "apply 51"]);
    // A database of a build that kept one state: its other states have no nodes.
    const before = fakeWorker();
    await applyBlock(process(before), contextOf(refOf(48)), tables(range(40, 47), range(40, 46)), options);
    expect(before.calls).toEqual(["hold 47", "load 47", "apply 48"]);
  });

  it("applies nothing again on a state the worker holds", async () => {
    const worker = fakeWorker();
    const p = process(worker);
    await applyBlock(p, contextOf(refOf(48)), tables(range(40, 47)), options);
    await worker.host.commit(refOf(48));
    worker.calls.length = 0;
    await applyBlock(p, contextOf(refOf(49)), tables(range(40, 48)), options);
    expect(worker.calls).toEqual(["hold 48", "apply 49"]);
  });
});
