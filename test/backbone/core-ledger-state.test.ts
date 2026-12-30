import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { bindLedgerParser, boundLedgerParser, CORE_BLOCK_PARSED } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { workerParser } from "../../src/backbone/core-block-parsed/parser.js";
import {
  applyBlock,
  bindCoreLedgerState,
  boundLedger,
  computeBlock,
  CORE_LEDGER_STATE,
  coreLedgerState,
  itemsOf,
  parentTimeOf,
  retainedStates,
  retainedStatesOf,
  revisionsOf,
  settleRun,
  transactionContractsOf,
  writeBlockRows,
} from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CORE_LEDGER_STATE_MIGRATIONS, type LedgerTree, type TreeValue, type TreeValues } from "../../src/backbone/core-ledger-state/sql.js";
import type { BlockWriteHandle } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import { type Statement, statementText } from "../../src/db/repeated-statements.js";
import { type AppliedState, EvictionRefused } from "../../src/ledger/worker/engine.js";
import type { LedgerHost } from "../../src/ledger/worker/host.js";
import type { BlockContext, ProcessContext } from "../../src/modules/declaration.js";
import { NO_TOPICS } from "../helpers/topic-sink.js";

// `core-ledger-state`'s parts on their own, over a fake ledger worker and block source: the binding, the checks before
// a block's apply, the root check's error, the writes of a block's own rows, and the reclamation at `on-settle`. The
// process tests (`ledger-state.test.ts`, `ledger-refcount-settle.test.ts`) run the real ones.

const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
/** A `config` item whose `core` revisions have the `retainStates` of each `[start, retainStates]`. */
const config = (...revisions: readonly (readonly [number, number])[]) => ({
  entries: revisions.map(([start, retainStates]) => ({ id: "core", start, settings: { retainStates } })),
});
const context = (core = config([0, 0])): ProcessContext => ({ items: new Map([["config", core]]), revisions: [], publish() {}, provided: () => false });

function block(height: bigint, items: Record<string, unknown> = {}): BlockContext {
  return {
    height,
    hash: hash(Number(height) + 1),
    parentHash: hash(Number(height)),
    items: new Map(Object.entries({
      "block-header": { specVersion: 2_000_000, timestampMs: 1_750_000_006_000n },
      "ledger-version": "v9",
      "block-parsed": { ledger: "v9", transactions: [] },
      "tx-results": Object.freeze([]),
      "chain-events": Object.freeze([]),
      ...items,
    })),
    settings: {},
    active: () => true,
    refetch: true,
  };
}

function applied(height: bigint, rest: Partial<AppliedState> = {}): AppliedState {
  return {
    ledger: "v9",
    height,
    hash: hash(Number(height) + 1),
    stateKey: hash(0x40),
    stateRoot: Uint8Array.of(0, ...hash(0x40)),
    summary: {
      zswapFirstFree: 3n,
      zswapRoot: Uint8Array.of(0x73, 1),
      dustCommitmentFirstFree: 4n,
      dustCommitmentRoot: Uint8Array.of(0x73, 2),
      dustGenerationFirstFree: 5n,
      dustGenerationRoot: Uint8Array.of(0x73, 3),
    },
    output: { results: [], events: [], logs: [], parameters: Uint8Array.of(1), parameterValues: { unread: "a test output" } },
    contracts: [],
    transactionKeys: [],
    batch: { inserts: [], rootCounts: [] },
    ...rest,
  };
}

/** The three trees `a`'s summary gives, as `writeBlockRows` takes them. */
function treesOf(a: AppliedState): TreeValues {
  const { summary } = a;
  return {
    zswap: { firstFree: summary.zswapFirstFree, root: summary.zswapRoot },
    "dust-commitment": { firstFree: summary.dustCommitmentFirstFree, root: summary.dustCommitmentRoot },
    "dust-generation": { firstFree: summary.dustGenerationFirstFree, root: summary.dustGenerationRoot },
  };
}

/** The root the fake worker gives for the stored state at h − 1 ({@link reading}'s). */
const STORED_ROOT = Uint8Array.of(0, ...hash(0x30));

/** No block is applied again in a test whose worker holds the state. */
const noBlockAgain = async (): Promise<BlockContext> => {
  throw new Error("no block is applied again here");
};

/** A fake ledger worker recording what it is asked, holding every state asked for, and a source answering `root`. */
function bound(root: Uint8Array, result: AppliedState = applied(1n), p: ProcessContext = context()) {
  const asked: unknown[] = [];
  const host = {
    lend: () => async () => undefined,
    async hold(input: unknown, read: unknown) {
      asked.push({ hold: input, read: read !== undefined });
      return { stateRoot: STORED_ROOT, loaded: false };
    },
    async load(input: unknown, read: unknown) {
      asked.push({ load: input, read: read !== undefined });
      return { stateRoot: STORED_ROOT, loaded: false };
    },
    async retained(input: unknown) {
      asked.push({ retained: input });
      return { stateRoot: STORED_ROOT };
    },
    async apply(input: unknown, read: unknown) {
      asked.push({ apply: input, read: read !== undefined });
      return result;
    },
    async genesis(input: unknown) {
      asked.push({ genesis: input });
      return result;
    },
    async genesisRoot() {
      return Uint8Array.of(9);
    },
    async commit(b: unknown) {
      asked.push({ commit: b });
      return true;
    },
    async release(drop: unknown) {
      asked.push({ release: drop });
      return 0;
    },
    async parse(...args: unknown[]) {
      asked.push({ parse: args });
      return [];
    },
  } as unknown as LedgerHost;
  const source = { ledgerStateRoot: async () => root, genesisState: async () => Uint8Array.of(7) };
  bindCoreLedgerState(p, { ledger: host, source, blockAgain: noBlockAgain });
  return { p, asked, host };
}

/**
 * A read answering each of `core-ledger-state`'s statements: the parent's time `rows`; the state stored after a block
 * (key `0x30…`, {@link STORED_ROOT}, ledger v9) unless `state` says otherwise; and the keys of the states from `$1` to
 * `$2` − 1, `0x30 + height` each, unless `keys` gives them. `queries` records each statement's parameters.
 */
function reading(
  rows: Record<string, unknown>[],
  rest: {
    state?: Record<string, unknown> | null;
    keys?: (from: bigint, to: bigint) => Record<string, unknown>[];
    height?: bigint | null;
    deployed?: readonly Uint8Array[];
  } = {},
) {
  const queries: unknown[][] = [];
  return {
    height: rest.height ?? null,
    queries,
    async query(statement: Statement, params: unknown[] = []) {
      const sql = statementText(statement);
      queries.push(params);
      if (sql.includes("extract(epoch")) return rows;
      if (sql.includes("JOIN core_block_commit.blocks")) {
        if (rest.state === null) return [];
        return [{ state_key: hash(0x30), state_root: STORED_ROOT, hash: hash(Number(params[0]) + 1), ledger_version: "v9", ...rest.state }];
      }
      // Reclamation's tables: no row, no count, the queue empty.
      if (/FROM core_ledger_state\.(nodes|ref_counts|root_counts|unreferenced)/.test(sql)) return [];
      // The contracts deployed below a block, which are read at F (the first v9 block after v8 blocks).
      if (sql.includes("FROM core_ledger_state.contract_deploys")) return (rest.deployed ?? []).map((address) => ({ contract_address: address }));
      // The three trees at or below a block: no row.
      if (sql.includes("AS first_free_0")) return [Object.fromEntries([0, 1, 2].flatMap((i) => [[`first_free_${i}`, null], [`root_${i}`, null]]))];
      if (sql.includes("height >= $1")) {
        const [from, to] = params as [bigint, bigint];
        if (rest.keys !== undefined) return rest.keys(from, to);
        return Array.from({ length: Number(to - from) }, (_, i) => ({ height: from + BigInt(i), state_key: hash(0x30 + Number(from) + i) }));
      }
      throw new Error(`the fake read has no answer for ${sql}`);
    },
  };
}

describe("core-ledger-state's parts", () => {
  it("is bound once per process context, and refuses to run unbound", async () => {
    const { p } = bound(applied(1n).stateRoot);
    expect(() => bindCoreLedgerState(p, boundLedger(p))).toThrow(/bound once/);
    expect(() => boundLedger(context())).toThrow(/did not bind/);
    await expect(applyBlock(context(), block(1n), reading([]))).rejects.toThrow(/did not bind/);
  });

  it("applies a block with the rule for its runtime and its parent's time read at h − 1", async () => {
    const { p, asked } = bound(applied(1n).stateRoot);
    await applyBlock(p, block(1n), reading([{ ms: 1_750_000_000_000n }]));
    expect(asked[1]).toMatchObject({
      apply: { height: 1n, timestampMs: 1_750_000_006_000n, parentTimestampMs: 1_750_000_000_000n, firstRegularAtParentTime: true, transactions: 0, outcomes: [] },
      read: true,
    });
    await expect(applyBlock(p, block(1n), reading([]))).rejects.toThrow(/holds no block 0 to take the parent time from/);
    await expect(parentTimeOf(reading([{ ms: "0" }]), block(4n), 5n)).resolves.toBe(5n);
    await expect(parentTimeOf(reading([]), block(0n), 5n)).resolves.toBe(5n);
  });

  it("refuses outcomes of another number than the block's transactions", async () => {
    const { p } = bound(applied(1n).stateRoot);
    const parsed = { ledger: "v9", transactions: [{ index: 0, segments: [] }] };
    await expect(applyBlock(p, block(1n, { "block-parsed": parsed, "tx-results": [] }), reading([{ ms: 1n }]))).rejects.toThrow(
      /0 chain outcomes for 1 transactions/,
    );
    // A rule replacing the outcomes (a negative control's) is given none.
    const { p: q, asked } = bound(applied(1n).stateRoot);
    await applyBlock(q, block(1n, { "block-parsed": parsed, "tx-results": ["success"] }), reading([{ ms: 1n }]), { outcomes: () => undefined });
    expect(asked[1]).not.toHaveProperty("apply.outcomes");
  });

  it("halts with root-mismatch, naming both roots, when the state's root is not the node's", async () => {
    const { p } = bound(Uint8Array.of(0, 1, 2));
    const error = await applyBlock(p, block(1n), reading([{ ms: 1n }])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UmbraError);
    expect(error).toMatchObject({
      code: "root-mismatch",
      details: { height: 1n, hash: `0x${"02".repeat(32)}`, node: "0x000102", computed: `0x00${"40".repeat(32)}` },
    });
    expect((error as Error).message).toMatch(/after block 1 .* is 0x0040.*and the node's is 0x000102/);
    // The first check in this process: no height matched before it.
    expect(error).toMatchObject({ details: { lastMatchedHeight: null } });
    expect((error as Error).message).toMatch(/no root matched the node's in this process before it/);
  });

  it("asks the node's root only at the heights it checks, and names the last matched one in a root-mismatch", async () => {
    // The process's operational settings are its latest core revision of the build's version (`latestBuildCoreEntry`).
    const core = { entries: [{ id: "core", start: 0, buildVersion: true, settings: { retainStates: 0, ledgerRootInterval: 10 } }] };
    const p = context(core as unknown as ReturnType<typeof config>);
    const asked: bigint[] = [];
    const told: bigint[] = [];
    let wrongAt = -1n;
    const { host } = bound(applied(1n).stateRoot);
    let checked: ((height: bigint) => boolean) | undefined;
    bindCoreLedgerState(p, {
      ledger: host,
      source: {
        ledgerStateRoot: async (b) => {
          asked.push(b.height);
          return b.height === wrongAt ? Uint8Array.of(9) : applied(1n).stateRoot;
        },
        genesisState: async () => Uint8Array.of(7),
        rootsChecked: (predicate) => void (checked = predicate),
        rootMatched: (height) => void told.push(height),
      },
      blockAgain: noBlockAgain,
    });
    const continuing = (height: bigint, items: Record<string, unknown> = {}) => ({ ...block(height, items), refetch: height === 8n });
    for (const h of [8n, 9n, 10n, 11n]) await applyBlock(p, continuing(h), reading([{ ms: 1n }]));
    // 8 is the run's first height, 10 a multiple of the interval; 9 and 11 are neither.
    expect(asked).toEqual([8n, 10n]);
    expect(told).toEqual([8n, 10n]);
    expect([0n, 5n, 10n, 20n].map((h) => checked?.(h))).toEqual([true, false, true, true]);
    // A runtime change at 12 is checked; so is a ledger change at 13.
    await applyBlock(p, continuing(12n, { "block-header": { specVersion: 2_001_000, timestampMs: 1_750_000_006_000n } }), reading([{ ms: 1n }]));
    await applyBlock(p, continuing(13n, { "block-header": { specVersion: 2_001_000, timestampMs: 1_750_000_006_000n }, "ledger-version": "v9-rc5" }), reading([{ ms: 1n }]));
    expect(asked).toEqual([8n, 10n, 12n, 13n]);
    wrongAt = 20n;
    const at = (h: bigint) => continuing(h, { "block-header": { specVersion: 2_001_000, timestampMs: 1_750_000_006_000n }, "ledger-version": "v9-rc5" });
    for (let h = 14n; h < 20n; h++) await applyBlock(p, at(h), reading([{ ms: 1n }]));
    const error = await applyBlock(p, at(20n), reading([{ ms: 1n }])).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "root-mismatch", details: { height: 20n, lastMatchedHeight: 13n } });
    expect((error as Error).message).toMatch(/the last height whose root matched the node's is 13, so restore a backup at or below it/);
    expect(asked).toEqual([8n, 10n, 12n, 13n, 20n]);
  });

  it("fails with the node's error when the node's root cannot be read", async () => {
    const p = context();
    const { host } = bound(Uint8Array.of(1));
    bindCoreLedgerState(p, { ledger: host, source: { ledgerStateRoot: async () => Promise.reject(new Error("node down")), genesisState: async () => Uint8Array.of(7) }, blockAgain: noBlockAgain });
    void STORED_ROOT;
    await expect(applyBlock(p, block(1n), reading([{ ms: 1n }]))).rejects.toThrow("node down");
    // At block 0 the outcomes a rule gives (none) are passed as they are.
    const { p: q, asked } = bound(applied(0n).stateRoot, applied(0n));
    await applyBlock(q, block(0n), reading([]), { outcomes: () => undefined });
    expect(asked[0]).not.toHaveProperty("genesis.outcomes");
  });

  it("takes block 0's genesis state from the source and decides the case by the roots", async () => {
    const { p, asked } = bound(applied(0n).stateRoot, applied(0n));
    await applyBlock(p, block(0n), reading([]));
    expect(asked[0]).toMatchObject({ genesis: { height: 0n, genesisState: Uint8Array.of(7), includesBlockZero: false, timestampMs: 1_750_000_006_000n } });
    const { p: q, asked: told } = bound(applied(0n).stateRoot, applied(0n));
    await applyBlock(q, block(0n), reading([]), { includesBlockZero: () => true });
    expect(told[0]).toMatchObject({ genesis: { includesBlockZero: true } });
  });

  it("writes a block's own rows, its root counts first as signed changes, and no node; nothing for what it has not", async () => {
    const CIPHERTEXT = new Uint8Array(224).fill(5);
    const statements: { sql: string; params: unknown[] }[] = [];
    const w = { execute: async (sql: string, params: unknown[] = []) => (statements.push({ sql, params }), 1) };
    const inserts = Array.from({ length: 3 }, (_, i) => ({ key: hash(i), data: Uint8Array.of(i), children: Uint8Array.of(0) }));
    const five = applied(5n, {
      batch: { inserts, rootCounts: [{ key: hash(1), delta: 1 }, { key: hash(2), delta: 0 }, { key: hash(3), delta: -1 }] },
      output: {
        results: [{ outcome: "partial", segments: [{ segment: 0, success: true }, { segment: 1, success: false }] }],
        events: [
          { transaction: 0, kind: "zswap-output", logicalSegment: 0, physicalSegment: 0, bytes: Uint8Array.of(1), nullifier: null, commitment: hash(9), treeIndex: 4n, contractAddress: null, evidence: "ciphertext", ciphertext: CIPHERTEXT, dust: null },
          { transaction: 0, kind: "param-change", logicalSegment: 1, physicalSegment: 1, bytes: Uint8Array.of(2), nullifier: null, commitment: null, treeIndex: null, contractAddress: null, evidence: null, ciphertext: null, dust: null },
          { transaction: 2, kind: "contract-deploy", logicalSegment: 1, physicalSegment: 1, bytes: Uint8Array.of(3), nullifier: null, commitment: null, treeIndex: null, contractAddress: hash(8), evidence: null, ciphertext: null, dust: null },
        ],
        logs: [],
        parameters: Uint8Array.of(1),
        parameterValues: { unread: "a test output" },
      },
    });
    // No trees stored before the block: every tree gets its row.
    await writeBlockRows(w, five, treesOf(five), null);
    expect(statements.map((s) => s.sql.split(" ").slice(0, 3).join(" "))).toEqual([
      "WITH d AS",
      "INSERT INTO core_ledger_state.states",
      "INSERT INTO core_ledger_state.zswap_tree",
      "INSERT INTO core_ledger_state.dust_commitment_tree",
      "INSERT INTO core_ledger_state.dust_generation_tree",
      "INSERT INTO core_ledger_state.segment_results",
      "INSERT INTO core_ledger_state.zswap_outputs",
      "INSERT INTO core_ledger_state.contract_deploys",
      "INSERT INTO core_ledger_state.other_events",
    ]);
    expect(statements[0]?.params).toEqual([[hash(1), hash(3)], [1, -1]]);
    expect(statements[1]?.params).toEqual([5n, hash(0x40), applied(5n).stateRoot]);
    expect(statements.slice(2, 5).map((s) => s.params)).toEqual([
      [5n, 3n, Uint8Array.of(0x73, 1)],
      [5n, 4n, Uint8Array.of(0x73, 2)],
      [5n, 5n, Uint8Array.of(0x73, 3)],
    ]);
    expect(statements[5]?.params).toEqual([5n, [0, 0], [0, 1], [true, false]]);
    // Each transaction's events numbered from 0 in emission order across the kinds, with their segments.
    expect(statements[6]?.params).toEqual([5n, [0], [0], [0], [0], [hash(9)], [4n], [null], ["ciphertext"], [CIPHERTEXT]]);
    expect(statements[7]?.params).toEqual([5n, [2], [0], [1], [1], [hash(8)]]);
    expect(statements[8]?.params).toEqual([5n, [0], [1], [1], [1], ["param-change"]]);

    // The same trees as the block before: the states row only.
    statements.length = 0;
    await writeBlockRows(w, applied(6n), treesOf(applied(6n)), treesOf(five));
    expect(statements.map((s) => s.sql.split(" ").slice(0, 3).join(" "))).toEqual(["INSERT INTO core_ledger_state.states"]);

    // One tree that changed, by its size or by its root alone: that tree's row only.
    const changed = (tree: LedgerTree, value: Partial<TreeValue>): TreeValues => ({ ...treesOf(five), [tree]: { ...treesOf(five)[tree], ...value } });
    for (const [tree, value, table] of [
      ["zswap", { firstFree: 4n }, "zswap_tree"],
      ["dust-commitment", { root: Uint8Array.of(0x73, 9) }, "dust_commitment_tree"],
      ["dust-generation", { firstFree: 6n }, "dust_generation_tree"],
    ] as const) {
      statements.length = 0;
      await writeBlockRows(w, applied(7n), changed(tree, value), treesOf(five));
      expect(statements.map((s) => s.sql.split(" ").slice(0, 3).join(" ")), tree).toEqual([
        "INSERT INTO core_ledger_state.states",
        `INSERT INTO core_ledger_state.${table}`,
      ]);
    }
  });

  it("gives its items as frozen plain data, and its on-db-write the block its on-compute applied, only that one", async () => {
    const items = itemsOf(applied(1n));
    expect(items.state).toMatchObject({ ledger: "v9", height: 1n, stateKey: hash(0x40), zswapFirstFree: 3n, parameters: Uint8Array.of(1) });
    expect(Object.isFrozen(items.state) && Object.isFrozen(items.events) && Object.isFrozen(items.segments) && Object.isFrozen(items.logs)).toBe(true);
    const { p, asked } = bound(applied(1n).stateRoot);
    const put = new Map<string, unknown>();
    const points = CORE_LEDGER_STATE.points;
    // No tree stored below the block: its trees are all written.
    const w = { execute: async () => 1, query: async () => [] } as never;
    await expect(points["on-db-write"]?.(p, block(1n), w, NO_TOPICS)).rejects.toThrow(/applied no such block/);
    await points["on-compute"]?.(p, block(1n), reading([{ ms: 1n }]) as never, { put: (k, v) => put.set(k, v) });
    expect([...put.keys()]).toEqual(["ledger-state", "ledger-events", "segment-results", "vm-logs"]);
    await expect(points["on-db-write"]?.(p, block(2n), w, NO_TOPICS)).rejects.toThrow(/applied no such block/);
    await points["on-compute"]?.(p, block(1n), reading([{ ms: 1n }]) as never, { put: () => undefined });
    await points["on-db-write"]?.(p, block(1n), w, NO_TOPICS);
    await expect(points["on-db-write"]?.(p, block(1n), w, NO_TOPICS)).rejects.toThrow(/applied no such block/);
    // Nothing after the commit: the engine tells the worker's host, which commits the block in the worker.
    expect(Object.keys(points)).not.toContain("on-after-db-write");
    expect(asked.some((request) => typeof request === "object" && request !== null && "commit" in request)).toBe(false);
  });

  it("has the worker hold the state stored at h − 1 before the apply, and fails when its root is not the stored one", async () => {
    const { p, asked } = bound(applied(3n).stateRoot, applied(3n));
    const read = reading([{ ms: 1n }]);
    await applyBlock(p, block(3n), read);
    expect(asked[0]).toEqual({ hold: { ledger: "v9", height: 2n, hash: hash(3), stateKey: hash(0x30) }, read: true });
    expect(read.queries[0]).toEqual([2n]);
    // A stored state whose root is not what the worker loads, and a height with no stored state, fail the block.
    const { p: q } = bound(applied(3n).stateRoot, applied(3n));
    await expect(applyBlock(q, block(3n), reading([{ ms: 1n }], { state: { state_root: Uint8Array.of(9) } }))).rejects.toThrow(
      /loaded for block 2 has the root 0x0030.*stores 0x09 for it$/,
    );
    await expect(applyBlock(q, block(3n), reading([{ ms: 1n }], { state: null }))).rejects.toThrow(/holds no state after block 2$/);
    await expect(applyBlock(q, block(3n), reading([{ ms: 1n }], { state: { state_key: "no" } }))).rejects.toThrow(TypeError);
    // A negative control's rule: nothing asked of the worker's state.
    const { p: r, asked: none } = bound(applied(3n).stateRoot, applied(3n));
    await applyBlock(r, block(3n), reading([{ ms: 1n }]), { loadParent: false });
    expect(none.some((call) => "hold" in (call as object) || "load" in (call as object))).toBe(false);
  });

  it("gives the apply the block's ledger and the keys of the states leaving the window, refusing a missing one", async () => {
    // retainStates 2 until 9, then 0 from 10: block 10 releases the states of 7 to 9 (L(9) = 7, L(10) = 10).
    const p = context(config([0, 2], [10, 0]));
    const { asked } = bound(applied(10n).stateRoot, applied(10n), p);
    const read = reading([{ ms: 1n }]);
    await applyBlock(p, block(10n, { "ledger-version": "v9" }), read, { ledgerOf: (b, parent) => (b.height === 10n ? parent : "v8") });
    // Read with the others the block before kept stored whole: those since the last reset height, 0.
    expect(read.queries.find((q) => q.length === 2)).toEqual([0n, 10n]);
    expect(asked[1]).toMatchObject({ apply: { ledger: "v9", release: [hash(0x37), hash(0x38), hash(0x39)], contracts: [] } });
    // With a constant window of 2, block 11 of the same history releases nothing new below 10 … and block 5 releases 2.
    const { p: q, asked: told } = bound(applied(5n).stateRoot, applied(5n), context(config([0, 2])));
    await applyBlock(q, block(5n), reading([{ ms: 1n }]));
    expect(told[1]).toMatchObject({ apply: { release: [hash(0x32)] } });
    // A window the table cannot fill (a states row missing) fails the block.
    const { p: s } = bound(applied(10n).stateRoot, applied(10n), context(config([0, 2], [10, 0])));
    await expect(applyBlock(s, block(10n), reading([{ ms: 1n }], { keys: () => [{ height: 7n, state_key: hash(1) }] }))).rejects.toThrow(
      /releases the states of 7 to 9, and core_ledger_state.states holds 1 of them/,
    );
    // The parent's ledger reaches the rule: v8 at h − 1.
    const { p: t, asked: v8 } = bound(applied(4n).stateRoot, applied(4n));
    await applyBlock(t, block(4n), reading([{ ms: 1n }], { state: { ledger_version: "v8" } }), { ledgerOf: (_b, parent) => parent });
    expect(v8[1]).toMatchObject({ apply: { ledger: "v8" } });
  });

  it("persists the keys of the contracts the block calls or deploys, each once in byte order, while core-contract-states is active", async () => {
    const parsed = {
      ledger: "v9",
      transactions: [
        { index: 0, segments: [{ segment: 0, calls: [{ address: hash(9), entryPoint: Uint8Array.of(1) }], deploys: [{ address: hash(2) }], maintains: [] }] },
        { index: 1, segments: [{ segment: 1, calls: [{ address: hash(2), entryPoint: Uint8Array.of(1) }, { address: hash(5), entryPoint: Uint8Array.of(2) }], deploys: [], maintains: [] }] },
      ],
    };
    const items = { "block-parsed": parsed, "tx-results": ["success", "success"] };
    const { p, asked } = bound(applied(3n).stateRoot, applied(3n));
    await applyBlock(p, { ...block(3n, items), active: (id) => id === "core-contract-states" }, reading([{ ms: 1n }]));
    expect(asked[1]).toMatchObject({ apply: { contracts: [hash(2), hash(5), hash(9)] } });
    const { p: q, asked: inactive } = bound(applied(3n).stateRoot, applied(3n));
    await applyBlock(q, { ...block(3n, items), active: () => false }, reading([{ ms: 1n }]));
    expect(inactive[1]).toMatchObject({ apply: { contracts: [] } });
    // The item carries the keys the worker persisted.
    const keys = [{ address: hash(2), stateKey: hash(3), zswapStateKey: hash(4) }];
    expect(itemsOf(applied(3n, { contracts: keys })).state.contracts).toEqual(keys);
  });

  it("FR-002: gives the worker, per transaction, the contracts it calls, deploys or maintains, each once in byte order, only while core-contract-tx-states is active", async () => {
    const parsed = {
      ledger: "v9",
      transactions: [
        {
          index: 0,
          segments: [
            { segment: 1, calls: [{ address: hash(9), entryPoint: Uint8Array.of(1) }], deploys: [{ address: hash(2) }], maintains: [] },
            { segment: 2, calls: [{ address: hash(9), entryPoint: Uint8Array.of(2) }], deploys: [], maintains: [{ address: hash(4) }] },
          ],
        },
        { index: 1, segments: [] },
        { index: 2, segments: [{ segment: 1, calls: [], deploys: [], maintains: [{ address: hash(2) }] }] },
      ],
    };
    const items = { "block-parsed": parsed, "tx-results": ["success", "success", "success"] };
    const lists = [[hash(2), hash(4), hash(9)], [], [hash(2)]];
    const { p, asked } = bound(applied(3n).stateRoot, applied(3n));
    await applyBlock(p, { ...block(3n, items), active: (id) => id === "core-contract-tx-states" }, reading([{ ms: 1n }]));
    expect(asked[1]).toMatchObject({ apply: { contracts: [], transactionContracts: lists } });
    // Inactive: no list at all, so the worker takes no key beyond the end-of-block ones.
    const { p: q, asked: inactive } = bound(applied(3n).stateRoot, applied(3n));
    await applyBlock(q, { ...block(3n, items), active: (id) => id === "core-contract-states" }, reading([{ ms: 1n }]));
    expect((inactive[1] as { apply: Record<string, unknown> }).apply).not.toHaveProperty("transactionContracts");
    expect(transactionContractsOf(parsed.transactions)).toEqual(lists);
    // The item carries the keys the worker took, as it gave them.
    const keys = [{ address: hash(2), txIndex: 0, stateKey: hash(3) }, { address: hash(2), txIndex: 2, stateKey: hash(5) }];
    const item = itemsOf(applied(3n, { transactionKeys: keys })).state;
    expect(item.transactionKeys).toEqual(keys);
    expect(Object.isFrozen(item.transactionKeys)).toBe(true);
  });

  it("persists the keys of the contracts the block's chain events name maintained, and at F of every contract deployed below it", async () => {
    const tagged = (address: Uint8Array) => Uint8Array.from([...Buffer.from("midnight:contract-address[v2]:", "latin1"), ...address]);
    const maintain = (address: Uint8Array) => ({ pallet: "Midnight", name: "ContractMaintain", fields: { tx_hash: hash(0x77), contract_address: tagged(address) } });
    const parsed = { ledger: "v9", transactions: [{ index: 0, segments: [{ segment: 1, calls: [{ address: hash(9), entryPoint: Uint8Array.of(1) }], deploys: [], maintains: [] }] }] };
    const events = [maintain(hash(4)), { pallet: "Midnight", name: "ContractCall", fields: { tx_hash: hash(0x77), contract_address: tagged(hash(6)) } }, maintain(hash(9))];
    const items = { "block-parsed": parsed, "tx-results": ["success"], "chain-events": events };
    const { p, asked } = bound(applied(3n).stateRoot, applied(3n));
    const read = reading([{ ms: 1n }], { deployed: [hash(1)] });
    await applyBlock(p, { ...block(3n, items), active: (id) => id === "core-contract-states" }, read);
    // Maintained 4 and 9 (9 called too, once); the call event's 6 is block-parsed's to name; no F, so no deploy read.
    expect(asked[1]).toMatchObject({ apply: { contracts: [hash(4), hash(9)] } });
    expect(read.queries).not.toContainEqual([3n]);
    // At F (a v9 block on the v8 state at h − 1) every contract deployed below it, read at h − 1.
    const { p: q, asked: atF } = bound(applied(4n).stateRoot, applied(4n));
    const fRead = reading([{ ms: 1n }], { state: { ledger_version: "v8" }, deployed: [hash(1), hash(9), hash(0)] });
    await applyBlock(q, { ...block(4n, items), active: (id) => id === "core-contract-states" }, fRead);
    expect(atF[1]).toMatchObject({ apply: { ledger: "v9", contracts: [hash(0), hash(1), hash(4), hash(9)] } });
    expect(fRead.queries).toContainEqual([4n]);
    // Not at a block of the same ledger (v8 on v8), nor while core-contract-states is inactive.
    const { p: r, asked: v8 } = bound(applied(4n).stateRoot, applied(4n));
    await applyBlock(r, { ...block(4n, { ...items, "ledger-version": "v8" }), active: (id) => id === "core-contract-states" }, reading([{ ms: 1n }], { state: { ledger_version: "v8" }, deployed: [hash(1)] }));
    expect(v8[1]).toMatchObject({ apply: { contracts: [hash(4), hash(9)] } });
    const { p: t, asked: off } = bound(applied(4n).stateRoot, applied(4n));
    await applyBlock(t, { ...block(4n, items), active: () => false }, reading([{ ms: 1n }], { state: { ledger_version: "v8" }, deployed: [hash(1)] }));
    expect(off[1]).toMatchObject({ apply: { contracts: [] } });
  });

  it("halts with chain-event-shape on a ContractMaintain whose fields are not exactly the protocol's, a [v3] address among them", async () => {
    const tag = (text: string, bytes: Uint8Array) => Uint8Array.from([...Buffer.from(text, "latin1"), ...bytes]);
    const tagged = (address: Uint8Array) => tag("midnight:contract-address[v2]:", address);
    const parsed = { ledger: "v9", transactions: [{ index: 0, segments: [{ segment: 1, calls: [{ address: hash(9), entryPoint: Uint8Array.of(1) }], deploys: [], maintains: [] }] }] };
    const items = { "block-parsed": parsed, "tx-results": ["success"] };
    // An untagged address, another tag, a short address, a missing field, an extra one.
    const odd = [
      { tx_hash: hash(1), contract_address: hash(4) },
      { tx_hash: hash(1), contract_address: tag("midnight:contract-address[v3]:", hash(4)) },
      { tx_hash: hash(1), contract_address: tag("midnight:coin-public-key[v1]:", hash(4)) },
      { tx_hash: hash(1), contract_address: tagged(Uint8Array.of(1, 2)) },
      { tx_hash: hash(1) },
      { tx_hash: hash(1), contract_address: tagged(hash(4)), fee: 1n },
    ];
    for (const fields of odd) {
      const changed = { ...items, "chain-events": [{ pallet: "Midnight", name: "ContractMaintain", index: 2, fields }] };
      const { p: u } = bound(applied(3n).stateRoot, applied(3n));
      const failed = applyBlock(u, { ...block(3n, changed), active: () => true }, reading([{ ms: 1n }]));
      await expect(failed).rejects.toBeInstanceOf(UmbraError);
      await expect(failed).rejects.toMatchObject({
        code: "chain-event-shape",
        message: expect.stringMatching(/^block 3: event 2, Midnight::ContractMaintain, does not have the shape the protocol defines .*the contract it maintains is not known$/),
        details: { height: 3n, eventIndex: 2, event: "Midnight::ContractMaintain" },
      });
    }
    // The same block with a [v2] address of 32 bytes is applied.
    const exact = { ...items, "chain-events": [{ pallet: "Midnight", name: "ContractMaintain", index: 2, fields: { tx_hash: hash(1), contract_address: tagged(hash(4)) } }] };
    const { p: v, asked } = bound(applied(3n).stateRoot, applied(3n));
    await applyBlock(v, { ...block(3n, exact), active: () => true }, reading([{ ms: 1n }]));
    expect(asked[1]).toMatchObject({ apply: { contracts: [hash(4), hash(9)] } });
  });

  it("publishes its retained states at on-start-db: the window at a cursor, a load inside it, state-not-retained outside", async () => {
    const p = context(config([0, 3]));
    const { asked } = bound(applied(1n).stateRoot, applied(1n), p);
    let published: [string, unknown] | undefined;
    await CORE_LEDGER_STATE.points["on-start-db"]?.({ ...p, publish: (item, value) => (published = [item, value]) }, {} as never);
    expect(published?.[0]).toBe("ledger-state");
    const states = retainedStates(p);
    expect(states.window(null)).toBeNull();
    expect(states.window(10n)).toEqual({ from: 7n, to: 10n });
    const at10 = reading([], { height: 10n });
    await expect(states.load(7n, at10)).resolves.toEqual({ ledger: "v9", height: 7n, hash: hash(8), stateKey: hash(0x30), stateRoot: STORED_ROOT });
    expect(asked.at(-1)).toEqual({ retained: { ledger: "v9", height: 7n, hash: hash(8), stateKey: hash(0x30) } });
    for (const [height, read] of [
      [6n, at10],
      [11n, at10],
      [0n, reading([], { height: null })],
    ] as const) {
      const error = await states.load(height, read).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UmbraError);
      expect(error).toMatchObject({ code: "state-not-retained", details: { height } });
    }
    await expect(states.load(6n, at10)).rejects.toThrow(/after block 6 is not retained at the cursor 10: the window holds the states of 7 to 10/);
    await expect(states.load(0n, reading([], { height: null }))).rejects.toThrow(/no block is committed/);
    // A stored state whose root the worker does not give back fails.
    await expect(states.load(8n, reading([], { height: 10n, state: { state_root: Uint8Array.of(1) } }))).rejects.toThrow(/another root/);
    // A module requiring ledger-state finds it as its process item.
    const module: ProcessContext = { items: new Map([["ledger-state", states]]), revisions: [], publish() {}, provided: () => false };
    expect(retainedStatesOf(module)).toBe(states);
    expect(() => retainedStatesOf(context())).toThrow(/does not require ledger-state/);
    expect(() => revisionsOf({ items: new Map(), revisions: [], publish() {}, provided: () => false })).toThrow(/without the config item/);
  });

  it("declares its tables, cannot start mid-chain, and creates no table it does not declare", () => {
    expect(CORE_LEDGER_STATE.startsMidChain).toBe(false);
    const declared = CORE_LEDGER_STATE.provides.flatMap((item) => (item.table?.tables ?? []).map((t) => `${item.table?.schema}.${t}`)).sort();
    const created = [...CORE_LEDGER_STATE_MIGRATIONS.map((m) => m.sql).join("\n").matchAll(/CREATE TABLE (\S+) \(/g)].map((m) => m[1]).sort();
    expect(created).toEqual(declared);
  });

  it("writes each tree to its own table on a database, whose columns refuse a null", async () => {
    const statements: { sql: string; params: unknown[] }[] = [];
    await writeBlockRows({ execute: async (sql: string, params: unknown[] = []) => (statements.push({ sql, params }), 1) }, applied(5n), treesOf(applied(5n)), null);
    const db = await PGlite.create();
    try {
      await db.exec(`CREATE SCHEMA core_ledger_state;\n${CORE_LEDGER_STATE_MIGRATIONS[0]!.sql}`);
      for (const { sql, params } of statements) await db.query(sql, params);
      const { rows } = await db.query(`SELECT 'zswap' AS tree, height::text, first_free::text, encode(root, 'hex') AS root FROM core_ledger_state.zswap_tree
        UNION ALL SELECT 'dust-commitment', height::text, first_free::text, encode(root, 'hex') FROM core_ledger_state.dust_commitment_tree
        UNION ALL SELECT 'dust-generation', height::text, first_free::text, encode(root, 'hex') FROM core_ledger_state.dust_generation_tree
        ORDER BY tree`);
      // `applied`'s summary: first free indexes 3, 4, 5 and roots 0x7301, 0x7302, 0x7303, each another.
      expect(rows).toEqual([
        { tree: "dust-commitment", height: "5", first_free: "4", root: "7302" },
        { tree: "dust-generation", height: "5", first_free: "5", root: "7303" },
        { tree: "zswap", height: "5", first_free: "3", root: "7301" },
      ]);
      for (const { sql, params } of statements.filter((s) => /_tree /.test(s.sql))) {
        for (const at of [1, 2]) {
          const nulled = params.map((value, i) => (i === at ? null : i === 0 ? 6n : value));
          await expect(db.query(sql, nulled), `${sql.split(" ")[2]} parameter $${at + 1}`).rejects.toThrow(/not-null constraint/);
        }
      }
    } finally {
      await db.close();
    }
  });
});

describe("core-block-parsed in the ledger worker", () => {
  it("parses through the worker bound to its process context, and releases a dropped best block's parse", async () => {
    const { host, asked } = bound(Uint8Array.of(1));
    const p = context();
    bindLedgerParser(p, host);
    expect(() => bindLedgerParser(p, host)).toThrow(/bound once/);
    expect(boundLedgerParser(p)).toBe(host);
    expect(() => boundLedgerParser(context())).toThrow(/did not bind/);
    const points = CORE_BLOCK_PARSED.points;
    // A committed block's parses are released by the worker's host when the engine tells it the COMMIT answered.
    expect(Object.keys(points)).not.toContain("on-after-db-write");
    await points["on-rollback"]?.(p, [{ height: 5n, hash: hash(5), parentHash: hash(4) }]);
    await points["on-rollback"]?.(context(), []);
    expect(asked).toEqual([{ release: { hashes: [hash(5)] } }]);
    const parser = workerParser(host);
    await expect(parser.parse("v9", [Uint8Array.of(1)])).rejects.toThrow(TypeError);
    expect(await parser.parse("v9", [], { height: 1n, hash: hash(2) })).toEqual([]);
    expect(await parser.parse("v9", [Uint8Array.of(1)], { height: 1n, hash: hash(2) })).toEqual([]);
    expect(asked.at(-1)).toEqual({ parse: ["v9", { height: 1n, hash: hash(2) }, [Uint8Array.of(1)]] });
  });
});

describe("the reclamation at on-settle", () => {
  /**
   * A block write handle over tables whose queue holds one stored node, 0x77…, with no reference, no root count and an
   * empty child list, which the run deletes. `statements` records each write; a write answers the keys it was given.
   */
  const sweeping = () => {
    const base = reading([{ ms: 1n }]);
    const statements: string[] = [];
    return {
      ...base,
      statements,
      async query(statement: Statement, params: unknown[] = []) {
        const sql = statementText(statement);
        if (sql.startsWith("SELECT node_key FROM core_ledger_state.unreferenced")) return [{ node_key: hash(0x77) }];
        if (sql.includes("AS stored")) {
          return (params[0] as Uint8Array[]).filter((key) => key[0] === 0x77).map(() => ({ node_key: hash(0x77), stored: true, refs: 0, roots: 0 }));
        }
        if (sql.startsWith("SELECT node_key, children FROM core_ledger_state.nodes")) return [{ node_key: hash(0x77), children: Uint8Array.of(0) }];
        return base.query(statement, params);
      },
      async execute(sql: string, params: unknown[] = []) {
        statements.push(sql.split(" ").slice(0, 3).join(" "));
        return (params[0] as unknown[]).length;
      },
    };
  };
  /** The fake worker of {@link bound}, its evictions answered by `answers` in turn, its restarts counted. */
  function refusing(...answers: readonly (Error | null)[]) {
    const first = applied(3n);
    const { p, asked, host } = bound(first.stateRoot, first);
    let restarts = 0;
    const evictions: Uint8Array[][] = [];
    Object.assign(host, {
      async evict(keys: readonly Uint8Array[]) {
        asked.push({ evict: keys.length });
        evictions.push([...keys]);
        const answer = answers[evictions.length - 1] ?? null;
        if (answer !== null) throw answer;
        return 1;
      },
      async restart() {
        asked.push({ restart: true });
        restarts += 1;
      },
    });
    return { p, asked, first, evictions, restarts: () => restarts };
  }
  const refusal = () => new EvictionRefused("still held by a live object");
  const run3 = { first: 3n, last: 3n } as const;
  /** Block 3's `on-compute` and `on-db-write`, before its settle. */
  async function computed(p: ProcessContext): Promise<void> {
    const { points } = coreLedgerState({ nodeForms: false });
    await points["on-compute"]?.(p, block(3n), reading([{ ms: 1n }]) as never, { put: () => undefined });
    await points["on-db-write"]?.(p, block(3n), sweeping() as never, NO_TOPICS);
  }

  it("computes the run the blocks handed over, evicts what it deletes, then writes the net change; the record is dropped", async () => {
    const { p, asked, evictions, restarts } = refusing(null);
    await computed(p);
    const w = sweeping();
    const outcome = await settleRun(p, run3, w);
    expect(outcome.evict).toEqual([hash(0x77)]);
    expect(evictions).toEqual([[hash(0x77)]]);
    expect(restarts()).toBe(0);
    // The queue's delete, then the row's: the net write after the eviction.
    expect(w.statements).toEqual(["DELETE FROM core_ledger_state.unreferenced", "DELETE FROM core_ledger_state.nodes"]);
    expect(asked.map((call) => Object.keys(call as object)[0])).toEqual(["hold", "apply", "evict"]);
    // The record went with the settle: a second one finds no block handed over.
    await expect(settleRun(p, run3, sweeping())).rejects.toThrow(/the run 3 to 3: core-ledger-state's on-compute handed over no block/);
  });

  it("ends the worker thread and goes on when the package refuses after the worker freed what it can: the eviction sent once, the block not applied again, the net write made", async () => {
    const { p, asked, evictions, restarts } = refusing(refusal(), refusal());
    await computed(p);
    const w = sweeping();
    await settleRun(p, run3, w);
    expect(restarts()).toBe(1);
    expect(evictions).toEqual([[hash(0x77)]]);
    expect(asked.map((call) => Object.keys(call as object)[0])).toEqual(["hold", "apply", "evict", "restart"]);
    expect(w.statements).toEqual(["DELETE FROM core_ledger_state.unreferenced", "DELETE FROM core_ledger_state.nodes"]);
  });

  it("throws the refusal with the restart turned off, any other error at once, writing nothing; a run that deletes nothing evicts nothing", async () => {
    const off = refusing(refusal());
    await computed(off.p);
    const offWrites = sweeping();
    await expect(settleRun(off.p, run3, offWrites, { restartOnRefusedEviction: false })).rejects.toThrow(/still held/);
    expect(off.restarts()).toBe(0);
    expect(offWrites.statements).toEqual([]);
    const other = refusing(new Error("the database went away"));
    await computed(other.p);
    await expect(settleRun(other.p, run3, sweeping())).rejects.toThrow(/the database went away/);
    expect(other.restarts()).toBe(0);
    // No eviction, no restart: a run whose tables hold nothing to delete.
    const none = refusing(refusal());
    await computed(none.p);
    const noneWrites = { ...reading([{ ms: 1n }]), statements: [] as string[], async execute() { return 0; } };
    const outcome = await settleRun(none.p, run3, noneWrites);
    expect(outcome.evict).toEqual([]);
    expect(none.evictions).toEqual([]);
    expect(none.restarts()).toBe(0);
  });

  it("refuses a run its record does not cover, and drops the record; a block made again is handed over to a new record", async () => {
    const { p } = refusing(null);
    await computed(p);
    await expect(settleRun(p, { first: 3n, last: 4n }, sweeping())).rejects.toThrow(/the run 3 to 4: core-ledger-state's on-compute handed over the blocks 3 to 3/);
    await expect(settleRun(p, run3, sweeping())).rejects.toThrow(/handed over no block/);
    // Handed over twice (its on-compute ran again after a failure): the record holds it once.
    await computed(p);
    await computed(p);
    await expect(settleRun(p, run3, sweeping())).resolves.toMatchObject({ evict: [hash(0x77)] });
  });

  it("sends the net write's node statement through nodeWriter, or the block's handle, and never through refcountWriter, which takes the count, queue and delete statements", async () => {
    // Block 3 writes a new root N, persisted; the tables queue 0x77, which the run deletes. So the net write has a node
    // statement, the queue's delete and the row's delete.
    const N = hash(0x4e);
    const first = applied(3n, { batch: { inserts: [{ key: N, data: Uint8Array.of(1), children: Uint8Array.of(0) }], rootCounts: [{ key: N, delta: 1 }] } });
    const statement = (sql: string): string => sql.split(" ").slice(0, 3).join(" ");
    /** A block write handle over those tables, recording every statement it runs. */
    const handle = () => {
      const base = sweeping();
      const ran: string[] = [];
      return {
        ...base,
        ran,
        async query(sql: Statement, params: unknown[] = []) {
          if (statementText(sql).includes("AS stored")) {
            return (params[0] as Uint8Array[]).map((key) =>
              key[0] === 0x4e ? { node_key: key, stored: false, refs: 0, roots: 1 } : { node_key: key, stored: true, refs: 0, roots: 0 },
            );
          }
          return base.query(sql, params);
        },
        async execute(sql: string, params: unknown[] = []) {
          ran.push(statement(sql));
          return (params[0] as unknown[]).length;
        },
      };
    };
    /** A seam recording what passes through it, then running it on the block's handle. */
    const seam = (through: string[]) => (w: Pick<BlockWriteHandle, "execute">) => ({
      async execute(sql: string, params?: unknown[]) {
        through.push(statement(sql));
        return w.execute(sql, params);
      },
    });
    const counts = ["DELETE FROM core_ledger_state.unreferenced", "DELETE FROM core_ledger_state.nodes"];

    /** A bound fake worker giving `first` and taking evictions. */
    const evicting = () => {
      const made = bound(first.stateRoot, first);
      Object.assign(made.host, { evict: async () => 1 });
      return made;
    };
    // refcountWriter alone: the node statement runs on the block's handle.
    const { p } = evicting();
    await computed(p);
    const w = handle();
    const counted: string[] = [];
    await settleRun(p, run3, w, { refcountWriter: seam(counted) });
    expect(w.ran).toEqual(["INSERT INTO core_ledger_state.nodes", ...counts]);
    expect(counted).toEqual(counts);

    // Both: the node statement through nodeWriter, the others through refcountWriter.
    const { p: q } = evicting();
    await computed(q);
    const nodes: string[] = [];
    const others: string[] = [];
    await settleRun(q, run3, handle(), { refcountWriter: seam(others), nodeWriter: seam(nodes) });
    expect(nodes).toEqual(["INSERT INTO core_ledger_state.nodes"]);
    expect(others).toEqual(counts);
  });

  it("drops the record when a block's hand-over fails", async () => {
    const twice = applied(3n, { batch: { inserts: [{ key: hash(0x51), data: Uint8Array.of(1), children: Uint8Array.of(0) }, { key: hash(0x51), data: Uint8Array.of(1), children: Uint8Array.of(0) }], rootCounts: [] } });
    const { p } = bound(twice.stateRoot, twice);
    await expect(computeBlock(p, block(3n), reading([{ ms: 1n }]), { nodeForms: false })).rejects.toThrow(/block 3: the block writes 0x51.* twice/);
    await expect(settleRun(p, run3, sweeping())).rejects.toThrow(/handed over no block/);
  });
});
