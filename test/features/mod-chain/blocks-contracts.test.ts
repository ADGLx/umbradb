import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ContractStateReader } from "../../../src/backbone/core-contract-states/read.js";
import { CORE_CONTRACT_TX_STATES } from "../../../src/backbone/core-contract-tx-states/core-contract-tx-states.js";
import type { ReadHandle } from "../../../src/db/api.js";
import { writtenLength } from "../../../src/features/mod-chain/blocks.js";
import type { ChainRouteOptions } from "../../../src/features/mod-chain/handlers.js";
import { routesOf } from "../../../src/features/mod-chain/routes.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { DEFAULT_RANGE_BOUNDS, type RangeBounds } from "../../../src/modules/route.js";
import { cellValue } from "../../ledger/adapter-fixtures.js";
import { type ContractScenario, contractScenario, contractsFor, FULL_CORE, runRange, setState, stateProblems, txStateProblems } from "../../backbone/contract-data-checks.js";
import { PATIENCE_MS } from "../../backbone/ingest-harness.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../../runner/process-backends.js";
import { outputOf } from "../../modules/route-output.js";

/**
 * `mod-chain`'s `getBlocks` part `contracts` on data the real process wrote, on PostgreSQL 18 and PGlite: the backbone
 * with `core-ledger-state`, `core-contract-states` and, where a test says, `core-contract-tx-states` runs a synthetic
 * ledger tape of real transactions (`../../backbone/contract-data-checks.ts`) whose chain events name each applied
 * deploy and call, and a reading module asks the route's handler at the head's `on-after-db-write`, through its read
 * handle. Each answer is held to the scenario's reference replay: the contract state after each block and, where the
 * per-transaction module ran, after each transaction.
 */

const hexOf = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const written = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** A request to the route: its input, the bounds, and how states load (`maxBytes` for a reader of that bound). */
interface Ask {
  readonly input: Record<string, unknown>;
  readonly range?: RangeBounds;
  readonly maxBytes?: number;
}

/** What the reading module got for each request: the answer as the output schema writes it, or the error thrown. */
type Got = { answer?: any; error?: unknown }[];

/** A module that, at `head`'s `on-after-db-write`, answers each of `asks` with `getBlocks`' handler through its read handle. */
function reading(head: bigint, asks: readonly Ask[], mayUse: readonly string[], into: { got?: Got }): ModuleDeclaration {
  return {
    id: "blocks-contracts-read",
    version: "1.0.0",
    requires: ["blocks", "chain-identity", "block-parsed", "chain-events"],
    mayUse: [...mayUse],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-after-db-write"(p, b, read: ReadHandle) {
        if (b.height !== head) return;
        const got: Got = [];
        for (const ask of asks) {
          const reader = new ContractStateReader(ask.maxBytes === undefined ? {} : { maxBytes: ask.maxBytes });
          const options: ChainRouteOptions = { segments: false, firstHeight: 0n, provided: (item) => p.provided(item), addressPrefix: null, rebuildState: (ref, signal) => reader.rebuild({ read: (body) => body(read) }, ref, signal) };
          const { getBlocks } = routesOf(options);
          try {
            const answer = await outputOf(await getBlocks.handle(getBlocks.input.parse(ask.input), { read, height: head, hash: hexOf(b.hash), range: ask.range ?? DEFAULT_RANGE_BOUNDS, queueWrite: () => { throw new Error("the route wrote"); } }));
            const encoded = z.encode(getBlocks.output, answer);
            // The length the byte bound counts is the written one, for every answer of these tests.
            expect(writtenLength(answer)).toBe(written(encoded));
            got.push({ answer: encoded });
          } catch (error) {
            got.push({ error });
          } finally {
            await reader.close();
          }
        }
        into.got = got;
      },
    },
  };
}

/**
 * g called by transactions 0 and 2 of block 2 and t by 1; block 3 holds no transaction; g again at 4; t at 5 with a
 * call that leaves its state as it was.
 */
async function scenario(): Promise<ContractScenario> {
  const [g, t] = await contractsFor("v9", 2);
  return contractScenario({
    ledger: "v9",
    perTransaction: true,
    actions: true,
    blocks: [
      [{ kind: "deploy", contract: g! }, { kind: "deploy", contract: t! }],
      [{ kind: "call", contract: g!, tail: setState(1) }, { kind: "call", contract: t!, tail: setState(7) }, { kind: "call", contract: g!, tail: setState(2) }],
      [],
      [{ kind: "call", contract: g!, tail: setState(3) }],
      [{ kind: "call", contract: t!, logs: [cellValue(Uint8Array.of(1))] }],
    ],
  });
}

describe.each(PROCESS_BACKENDS)("mod-chain's getBlocks part contracts through the process on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  /**
   * Runs `expected` with `core-contract-tx-states` from `module.start` (none for null), and answers `asks` at its head.
   * The stored rows are first held to the reference, so an answer is compared with data known to be right.
   */
  async function answers(expected: ContractScenario, module: { start: number } | null, asks: readonly Ask[]): Promise<Got> {
    const into: { got?: Got } = {};
    const head = expected.scenario.head;
    const db = await backend.database();
    const mayUse = ["contract-states", "ledger-state", ...(module === null ? [] : ["contract-tx-states"])];
    const ran = await runRange(db, expected.scenario.records, head, {
      core: module === null ? FULL_CORE : [...FULL_CORE, CORE_CONTRACT_TX_STATES],
      user: [reading(head, asks, mayUse, into)],
      startOf: (id) => (id === CORE_CONTRACT_TX_STATES.id ? (module?.start ?? 0) : 0),
    });
    expect(ran.status.cursor, ran.halt).toBe(head);
    expect(await stateProblems(db, ran.status, expected)).toEqual([]);
    if (module?.start === 0) expect(await txStateProblems(db, ran.status, expected)).toEqual([]);
    if (into.got === undefined) throw new Error(`${backend.name}: the reads at ${head} did not run`);
    return into.got;
  }

  /** The reference's state of `address` after block `height`. */
  const endOfBlock = (expected: ContractScenario, height: number, address: string): string => {
    const state = expected.scenario.heights[height]?.contracts.get(address)?.state;
    if (state === undefined) throw new Error(`the reference holds no state of ${address} after ${height}`);
    return hexOf(state);
  };
  /** The expected `states` of a block whose per-transaction states were recorded: the reference's, by address then transaction. */
  const perTransaction = (expected: ContractScenario, height: number, only?: string) =>
    (expected.txStates.get(BigInt(height)) ?? [])
      .filter((row) => only === undefined || row.address === only)
      .map((row) => ({ address: row.address, txIndex: row.txIndex, ledger: "v9", state: hexOf(row.state) }));
  /** The expected `states` of a block given its end-of-block states: one per contract the block touched, by address. */
  const endStates = (expected: ContractScenario, height: number, only?: string) =>
    (expected.states.get(BigInt(height)) ?? [])
      .filter((address) => only === undefined || address === only)
      .map((address) => ({ address, txIndex: null, ledger: "v9", state: endOfBlock(expected, height, address) }));
  const addresses = (expected: ContractScenario) => expected.contracts.map((contract) => hexOf(contract.address)) as [string, string];

  it("FR-030, FR-031, FR-032: with the per-transaction module on, a block whose transactions 0 and 2 touch one contract gives two states in transaction order, the last the end-of-block state, and the actions by transaction", async () => {
    const expected = await scenario();
    const [g, t] = addresses(expected);
    const [whole, two] = await answers(expected, { start: 0 }, [{ input: { from: "1", to: "5", include: "contracts" } }, { input: { from: "2", to: "2", include: "contracts" } }]);
    expect(whole?.error).toBeUndefined();
    const blocks = whole!.answer.blocks;
    expect(blocks.map((block: any) => block.height)).toEqual(["1", "2", "3", "4", "5"]);
    expect(blocks.map((block: any) => block.contracts.perTransaction)).toEqual([true, true, true, true, true]);
    for (const [i, block] of blocks.entries()) expect(block.contracts.states, `block ${i + 1}`).toEqual(perTransaction(expected, i + 1));

    const atTwo = blocks[1].contracts;
    const ofG = atTwo.states.filter((state: any) => state.address === g);
    expect(ofG.map((state: any) => state.txIndex)).toEqual([0, 2]);
    // The two states differ, and the last is the state after the block.
    expect(ofG[0].state).not.toBe(ofG[1].state);
    expect(ofG[1].state).toBe(endOfBlock(expected, 2, g));
    expect(atTwo.states.filter((state: any) => state.address === t).map((state: any) => [state.txIndex, state.state])).toEqual([[1, endOfBlock(expected, 2, t)]]);
    // Actions by transaction then event, each naming its transaction.
    expect(atTwo.actions.map((action: any) => [action.txIndex, action.kind, action.address])).toEqual([[0, "call", g], [1, "call", t], [2, "call", g]]);
    const events = atTwo.actions.map((action: any) => action.eventIndex);
    expect(events).toEqual([...events].sort((a: number, b: number) => a - b));
    expect(blocks[0].contracts.actions.map((action: any) => [action.txIndex, action.kind, action.address])).toEqual([[0, "deploy", g], [1, "deploy", t]]);
    // A block that touched no contract: empty lists. A call that left the state as it was still has its state after it.
    expect(blocks[2].contracts).toEqual({ perTransaction: true, actions: [], states: [] });
    expect(blocks[4].contracts.states).toEqual([{ address: t, txIndex: 0, ledger: "v9", state: endOfBlock(expected, 5, t) }]);
    // The block alone is the same block.
    expect(two?.answer.blocks).toEqual([blocks[1]]);
  }, PATIENCE_MS * 2);

  it("FR-030, FR-031: with the per-transaction module off, the same block gives one state per contract, the state after the block with txIndex null, and perTransaction false", async () => {
    const expected = await scenario();
    const [g, t] = addresses(expected);
    const [whole] = await answers(expected, null, [{ input: { from: "1", to: "5", include: "contracts" } }]);
    expect(whole?.error).toBeUndefined();
    const blocks = whole!.answer.blocks;
    expect(blocks.map((block: any) => block.contracts.perTransaction)).toEqual([false, false, false, false, false]);
    expect(blocks[1].contracts.states).toEqual([g, t].sort().map((address) => ({ address, txIndex: null, ledger: "v9", state: endOfBlock(expected, 2, address) })));
    for (const [i, block] of blocks.entries()) expect(block.contracts.states, `block ${i + 1}`).toEqual(endStates(expected, i + 1));
    // The actions do not depend on the module.
    expect(blocks[1].contracts.actions.map((action: any) => [action.txIndex, action.kind, action.address])).toEqual([[0, "call", g], [1, "call", t], [2, "call", g]]);
  }, PATIENCE_MS * 2);

  it("FR-025a, FR-031: a module that starts mid-range does not cut the span: end-of-block states below its start, per-transaction states from it", async () => {
    const expected = await scenario();
    const [whole] = await answers(expected, { start: 4 }, [{ input: { from: "1", to: "5", include: "contracts" } }]);
    expect(whole?.error).toBeUndefined();
    const answer = whole!.answer;
    expect([answer.to, answer.next]).toEqual(["5", null]);
    expect(answer.blocks.map((block: any) => block.contracts.perTransaction)).toEqual([false, false, false, true, true]);
    expect(answer.blocks[1].contracts.states).toEqual(endStates(expected, 2));
    expect(answer.blocks[3].contracts.states).toEqual(perTransaction(expected, 4));
  }, PATIENCE_MS * 2);

  it("FR-033, FR-021, FR-032, SC-003: a contract filter keeps only its actions and states; states past the byte bound are answer-full, past the reader's bound too-large; the counted size is the written answer's", async () => {
    const expected = await scenario();
    const [g, t] = addresses(expected);
    const asks: Ask[] = [
      { input: { from: "1", to: "5", include: "contracts", contract: g } },
      { input: { from: "1", to: "5", include: "contracts", contract: `${t},${g}` } },
      { input: { from: "2", to: "2", include: "contracts" } },
      { input: { from: "2", to: "2", include: "contracts" }, maxBytes: 1 },
      { input: { from: "1", to: "5", include: "contracts", contract: g, skip: "empty" } },
      { input: { from: "1", to: "5", include: "contracts" } },
    ];
    const [onlyG, both, two, small, skipped, whole] = await answers(expected, { start: 0 }, asks);
    for (const got of [onlyG, both, two, small, skipped, whole]) expect(got?.error).toBeUndefined();
    for (const [i, block] of onlyG!.answer.blocks.entries()) {
      expect(block.contracts.states, `block ${i + 1}`).toEqual(perTransaction(expected, i + 1, g));
      expect(block.contracts.actions.every((action: any) => action.address === g)).toBe(true);
    }
    expect(onlyG!.answer.blocks[1].contracts.actions.map((action: any) => action.txIndex)).toEqual([0, 2]);
    expect(onlyG!.answer.blocks[4].contracts).toEqual({ perTransaction: true, actions: [], states: [] });
    expect(both!.answer).toEqual(whole!.answer);
    // skip=empty: block 3 has no transaction, block 5 nothing of g but is the answer's last.
    expect(skipped!.answer.blocks.map((block: any) => block.height)).toEqual(["1", "2", "4", "5"]);

    // The reader's bound: every state refused too-large, the rest of the answer unchanged.
    const full = two!.answer;
    const states = full.blocks[0].contracts.states as any[];
    expect(states).toHaveLength(3);
    const refused = (reason: string) => states.map((state) => ({ ...state, state: null, refused: reason }));
    expect(small!.answer).toEqual({ ...full, blocks: [{ ...full.blocks[0], contracts: { ...full.blocks[0].contracts, states: refused("too-large") } }] });
  }, PATIENCE_MS * 2);

  it("FR-021, FR-032, SC-003: within the answer's first block, each state reached once the answer's written bytes reach the bound is answer-full; a later block the bound would cut is left for the next answer; the counted size is the written answer's length", async () => {
    const expected = await scenario();
    // First the answer that ends at block 2 of the request below (to 2, next 3), to measure it.
    const ask = { from: "2", to: "4", include: "contracts" };
    // And the answers to measure a later block with: blocks 1 and 2 of a request from 1, block 1 alone, and blocks 2
    // and 4 of the request that skips the empty block 3.
    const fromOne = { from: "1", to: "4", include: "contracts" };
    const [first, firstTwo, firstOne, firstSkipped] = await answers(expected, { start: 0 }, [
      { input: ask, range: { heights: 1, bytes: DEFAULT_RANGE_BOUNDS.bytes } },
      { input: fromOne, range: { heights: 2, bytes: DEFAULT_RANGE_BOUNDS.bytes } },
      { input: fromOne, range: { heights: 1, bytes: DEFAULT_RANGE_BOUNDS.bytes } },
      { input: { ...ask, skip: "empty" } },
    ]);
    const full = first!.answer;
    const states = full.blocks[0].contracts.states as any[];
    const withStates = (list: unknown[]) => ({ ...full, blocks: [{ ...full.blocks[0], contracts: { ...full.blocks[0].contracts, states: list } }] });
    // The answer with no state yet, and with the first state.
    const none = written(withStates([]));
    const one = written(withStates(states.slice(0, 1)));
    expect(one).toBe(none + written(states[0]));
    expect(written(full)).toBe(none + states.reduce((sum, state) => sum + written(state), 0) + states.length - 1);
    const answerFull = (from: number) => states.map((state, i) => (i < from ? state : { ...state, state: null, refused: "answer-full" }));
    const bounds = [1, none, none + 1, one + 1, written(full), written(full) + 1];
    // A later block: block 2 as the second of the answer from 1, its length with no state and up to its last state.
    const [two, oneBlock, skipped] = [firstTwo!.answer, firstOne!.answer, firstSkipped!.answer];
    expect(two.blocks.map((block: any) => block.height)).toEqual(["1", "2"]);
    expect(two.blocks[1]).toEqual(full.blocks[0]);
    expect([oneBlock.to, oneBlock.next]).toEqual(["1", "2"]);
    expect(skipped.blocks.map((block: any) => block.height)).toEqual(["2", "4"]);
    const withoutLastStates = (answer: any) => ({ ...answer, blocks: answer.blocks.map((block: any, i: number) => (i < answer.blocks.length - 1 ? block : { ...block, contracts: { ...block.contracts, states: [] } })) });
    const noneTwo = written(withoutLastStates(two));
    const upToLast = noneTwo + states.slice(0, -1).reduce((sum, state) => sum + written(state), 0) + states.length - 2;
    const noneFour = written(withoutLastStates(skipped));
    expect(skipped.blocks[1].contracts.states).toHaveLength(1);
    const later: Ask[] = [
      { input: fromOne, range: { heights: 1_000, bytes: noneTwo } },
      { input: fromOne, range: { heights: 1_000, bytes: upToLast } },
      { input: fromOne, range: { heights: 1_000, bytes: upToLast + 1 } },
      { input: ask, range: { heights: 1_000, bytes: upToLast } },
      { input: { ...ask, skip: "empty" }, range: { heights: 1_000, bytes: noneFour } },
      { input: { ...ask, skip: "empty" }, range: { heights: 1_000, bytes: noneFour + 1 } },
    ];
    const got = await answers(expected, { start: 0 }, [...bounds.map((bytes): Ask => ({ input: ask, range: { heights: 1_000, bytes } })), ...later]);
    for (const entry of got) expect(entry.error).toBeUndefined();
    const [b1, bNone, bNonePlus, bOnePlus, bFull, bAbove, cutAtNone, cutAtLast, notCut, fromNext, cutSkipped, notCutSkipped] = got.map((entry) => entry.answer);
    // Reached before any state: every state answer-full; the answer stops after block 2.
    expect([full.to, full.next]).toEqual(["2", "3"]);
    for (const answer of [b1, bNone]) expect(answer).toEqual(withStates(answerFull(0)));
    // Under the bound before the first state only: the first is given, the next ones not.
    expect(bNonePlus).toEqual(withStates(answerFull(1)));
    expect(bOnePlus).toEqual(withStates(answerFull(2)));
    // A bound equal to the whole answer at block 2: every state given, and the answer, ending there, is that length.
    expect(bFull).toEqual(full);
    expect(written(bFull)).toBe(written(full));
    // One byte more: block 3 is given too.
    expect(bAbove.blocks.map((block: any) => block.height)).toEqual(["2", "3"]);

    // Block 2 as the answer's second block: the bound reached before any of its states, or before its last one, leaves
    // the whole block out, and the answer is the one that ends at block 1, whose next is 2.
    for (const answer of [cutAtNone, cutAtLast]) expect(answer).toEqual(oneBlock);
    // Under the bound before its last state: the block is given with every state.
    expect(notCut).toEqual(two);
    // The request from that next, under the same bound, starts with block 2 whole.
    expect(fromNext.blocks[0]).toEqual(full.blocks[0]);
    // With skip=empty the answer ends at the last block given, 2, though block 3 was passed over; one byte more gives 4.
    expect(cutSkipped).toEqual(full);
    expect(notCutSkipped).toEqual(skipped);
  }, PATIENCE_MS * 3);

  it("FR-031: with the module active, a contract the block's state row names but no transaction touched gets its state after the block, txIndex null, and perTransaction stays true", async () => {
    const [g, t] = await contractsFor("v9", 2);
    // At 2, t's call has no guaranteed transcript and its fallible one fails: the block records t's state, and no
    // transaction touched it. g, called by transaction 1, has its state after that transaction.
    const expected = await contractScenario({
      ledger: "v9",
      perTransaction: true,
      actions: true,
      blocks: [
        [{ kind: "deploy", contract: g! }, { kind: "deploy", contract: t! }],
        [{ kind: "call", contract: t!, fallibleFails: true }, { kind: "call", contract: g!, tail: setState(4) }],
      ],
    });
    const [ag, at] = [hexOf(g!.address), hexOf(t!.address)];
    expect(expected.states.get(2n)).toContain(at);
    expect((expected.txStates.get(2n) ?? []).map((row) => row.address)).toEqual([ag]);
    const [block] = await answers(expected, { start: 0 }, [{ input: { from: "2", to: "2", include: "contracts" } }]);
    expect(block?.error).toBeUndefined();
    const part = block!.answer.blocks[0].contracts;
    expect(part.perTransaction).toBe(true);
    expect(part.states).toEqual(
      [
        { address: ag, txIndex: 1, ledger: "v9", state: endOfBlock(expected, 2, ag) },
        { address: at, txIndex: null, ledger: "v9", state: endOfBlock(expected, 2, at) },
      ].sort((a, b) => (a.address < b.address ? -1 : 1)),
    );
    // The node names no call that did not apply.
    expect(part.actions.map((action: any) => [action.txIndex, action.address])).toEqual([[1, ag]]);
  }, PATIENCE_MS * 2);

  it("FR-032, US 3.4: at the v8 → v9 upgrade a ledger 8 state is refused ledger-v8, and at F every contract has its state after the block, with no action and txIndex null", async () => {
    const [one, two] = await contractsFor("v8", 2);
    const expected = await contractScenario({
      ledger: "v8",
      upgradeAt: 4,
      rootsOnly: true,
      actions: true,
      blocks: [
        [{ kind: "deploy", contract: one! }],
        [{ kind: "call", contract: one!, logs: [cellValue(Uint8Array.of(7))] }],
        [{ kind: "deploy", contract: two! }],
        [],
        [{ kind: "call", contract: two!, logs: [cellValue(Uint8Array.of(8))] }],
      ],
    });
    const [a, b] = addresses(expected);
    const [whole, skipped] = await answers(expected, null, [
      { input: { from: "1", to: "5", include: "contracts" } },
      { input: { from: "3", to: "5", include: "contracts", skip: "empty" } },
    ]);
    expect(whole?.error).toBeUndefined();
    const blocks = whole!.answer.blocks;
    expect(blocks[1].contracts).toEqual({ perTransaction: false, actions: [{ txIndex: 0, eventIndex: expect.any(Number), kind: "call", address: a }], states: [{ address: a, txIndex: null, ledger: "v8", state: null, refused: "ledger-v8" }] });
    // F: no transaction, no action, a state for each contract.
    expect(blocks[3].transactions).toEqual([]);
    expect(blocks[3].contracts).toEqual({ perTransaction: false, actions: [], states: [a, b].sort().map((address) => ({ address, txIndex: null, ledger: "v9", state: endOfBlock(expected, 4, address) })) });
    expect(blocks[4].contracts.states).toEqual([{ address: b, txIndex: null, ledger: "v9", state: endOfBlock(expected, 5, b) }]);
    // skip=empty keeps F: it has no transaction, and its states.
    expect(skipped!.answer.blocks.map((block: any) => block.height)).toEqual(["3", "4", "5"]);
  }, PATIENCE_MS * 2);
});
