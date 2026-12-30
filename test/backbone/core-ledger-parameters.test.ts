import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  answerOf,
  CORE_LEDGER_PARAMETERS,
  changeOfRow,
  HeightMap,
  LEDGER_8_ROOT_WINDOW_SECONDS,
  LEDGER_PARAMETERS_ITEM,
  type LedgerParametersAt,
  ledgerParameterReaderOf,
  ledgerParametersItemOf,
  ParameterHistory,
  parametersJson,
  parametersOf,
  parametersRoute,
  ParametersResponse,
  rowOfChange,
} from "../../src/backbone/core-ledger-parameters/index.js";
import { LEDGER_STATE_ITEM, type LedgerStateItem } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import type { BlockWriteHandle, ReadHandle, SchemaWriteHandle } from "../../src/db/api.js";
import { FEE_PRICES_BYTES } from "../../src/ledger/types.js";
import type { BlockContext, PointCallbacks, ProcessContext } from "../../src/modules/declaration.js";
import type { TopicSink } from "../../src/modules/topic.js";
import { DEFAULT_RANGE_BOUNDS, RouteError } from "../../src/modules/route.js";
import { expectPackageValues, packageReading, read, renderedGlobalTtl } from "../ledger/parameter-checks.js";
import { RAW } from "../ledger/adapter-fixtures.js";
import { CHANGE, type ChainBlock, FORK, LAST, LEDGER_8_CHANGE, parameterChain } from "./ledger-parameters-chain.js";
import { outputOf } from "../modules/route-output.js";

// `core-ledger-parameters` without a database (`src/backbone/core-ledger-parameters/`), on a chain whose blocks carry
// the parameters the ledger adapters gave (`./ledger-parameters-chain.ts`: ledger 8 to 4, ledger 9 from 5, governance
// changes at 2, 5 and 9, fee prices moved by system transactions):
// - the block's parameters from its `ledger-state` item: the package's values, `globalTtl` the parameter at every
//   height, `shieldedRootTtl` 3,600 at a ledger 8 height whatever its parameter, each refusal named;
// - the maps: an entry where a value changes and nowhere else; the same rebuilt from the backup rows; the parameters at
//   every height are the change in force with the height's fee prices, byte for byte;
// - the route's answer and refusals.

let chain: ChainBlock[];
beforeAll(async () => {
  chain = await parameterChain(LAST);
}, 120_000);

/** A block context holding `items`. */
const contextOf = (height: number, items: Readonly<Record<string, unknown>>): BlockContext =>
  ({ height: BigInt(height), hash: new Uint8Array(32), parentHash: new Uint8Array(32), items: new Map(Object.entries(items)), settings: {}, active: () => true, refetch: false }) as BlockContext;
const blockOf = (block: ChainBlock): BlockContext => contextOf(block.height, { [LEDGER_STATE_ITEM]: block.item });

/** The module's maps over the chain, as `on-compute` and `on-after-db-write` build them, and the heights of the changes. */
function replay(blocks: readonly ChainBlock[]): { history: ParameterHistory; changes: number[]; answers: LedgerParametersAt[]; fees: Uint8Array[] } {
  const history = new ParameterHistory(null);
  const changes: number[] = [];
  const answers: LedgerParametersAt[] = [];
  const fees: Uint8Array[] = [];
  for (const block of blocks) {
    const { answer, governance, feePrices } = parametersOf(blockOf(block));
    if (history.differs(BigInt(block.height), governance)) {
      changes.push(block.height);
      history.add({ height: BigInt(block.height), ...governance });
    } else {
      history.cover(BigInt(block.height));
    }
    answers.push(answer);
    fees.push(feePrices);
  }
  return { history, changes, answers, fees };
}

describe("a block's parameters (parametersOf)", () => {
  it("are the package's values and bytes; globalTtl is the parameter at every height; shieldedRootTtl the parameter under ledger 9, 3,600 under ledger 8", () => {
    for (const block of chain) {
      const { answer } = parametersOf(blockOf(block));
      const reading = packageReading(block.ledger, block.item.parameters);
      expect(answer.parameters).toEqual(block.item.parameters);
      expect(answer.height).toBe(BigInt(block.height));
      expectPackageValues(read(block.item.parameterValues), reading, `height ${block.height}`);
      expect(answer.dust).toEqual(reading.dust);
      expect(answer.feePrices).toEqual(read(block.item.parameterValues).feePrices);
      expect(answer.globalTtl).toBe(reading.globalTtl);
      expect(answer.shieldedRootTtl).toBe(block.ledger === "v8" ? LEDGER_8_ROOT_WINDOW_SECONDS : reading.globalTtl);
    }
    // Ledger 8's parameter is 1,209,600 from 2, as on Preprod: globalTtl answers it; the shielded roots stay 3,600.
    const changed = parametersOf(blockOf(chain[LEDGER_8_CHANGE]!)).answer;
    expect(renderedGlobalTtl(RAW.v8.LedgerParameters.deserialize(chain[LEDGER_8_CHANGE]!.item.parameters))).toBe(1_209_600n);
    expect([changed.globalTtl, changed.shieldedRootTtl]).toEqual([1_209_600n, 3600n]);
  });

  it("refuses parameters the adapter did not read, naming why, and a block without its ledger-state item", () => {
    const block = chain[1]!;
    const unread = { ...block.item, parameterValues: { unread: "parameters of a layout this adapter does not read: ledger-parameters[v99]" } };
    expect(() => parametersOf(contextOf(1, { [LEDGER_STATE_ITEM]: unread }))).toThrow(
      "core-ledger-parameters: block 1: the ledger parameters after it were not read: parameters of a layout this adapter does not read: ledger-parameters[v99]",
    );
    expect(() => parametersOf(contextOf(1, {}))).toThrow("core-ledger-parameters: block 1 has no ledger-state item of its height");
    expect(() => parametersOf(contextOf(2, { [LEDGER_STATE_ITEM]: block.item }))).toThrow("block 2 has no ledger-state item of its height");
  });

  it("refuses fee prices whose bytes are not the values, and an offset outside the parameters", () => {
    const block = chain[FORK + 1]!;
    const values = read(block.item.parameterValues);
    const bytes = Uint8Array.from(block.item.parameters);
    bytes[values.feePricesOffset] = (bytes[values.feePricesOffset] as number) ^ 0x01;
    const changed: LedgerStateItem = { ...block.item, parameters: bytes };
    expect(() => parametersOf(contextOf(block.height, { [LEDGER_STATE_ITEM]: changed }))).toThrow(/the fee price overallPrice is \d+, its bytes hold \d+/);
    const outside: LedgerStateItem = { ...block.item, parameterValues: { ...values, feePricesOffset: bytes.length - 10 } };
    expect(() => parametersOf(contextOf(block.height, { [LEDGER_STATE_ITEM]: outside }))).toThrow(/the fee prices' offset \d+ is outside the parameters/);
  });

  it("ledgerParametersItemOf names the module when a block has no item", () => {
    expect(() => ledgerParametersItemOf(contextOf(3, {}))).toThrow(
      "the block at height 3 has no ledger-parameters item: core-ledger-parameters puts it at on-compute",
    );
    const { answer } = parametersOf(blockOf(chain[3]!));
    expect(ledgerParametersItemOf(contextOf(3, { [LEDGER_PARAMETERS_ITEM]: answer }))).toBe(answer);
  });
});

describe("the maps", () => {
  it("hold an entry where a value changes and nowhere else", () => {
    const { history, changes } = replay(chain);
    expect(changes).toEqual([0, LEDGER_8_CHANGE, FORK, CHANGE]);
    expect(history.globalTtl.entries()).toEqual([
      [0n, 3600n],
      [BigInt(LEDGER_8_CHANGE), 1_209_600n],
      [BigInt(CHANGE), 7200n],
    ]);
    expect(history.shieldedRootTtl.entries()).toEqual([
      [0n, 3600n],
      [BigInt(FORK), 1_209_600n],
      [BigInt(CHANGE), 7200n],
    ]);
    const dust = (grace: bigint) => ({ nightDustRatio: 5_000_000_000n, generationDecayRate: 8267n, dustGracePeriodSeconds: grace });
    expect(history.dust.entries()).toEqual([
      [0n, dust(10_800n)],
      [BigInt(CHANGE), dust(3600n)],
    ]);
    expect(history.governance.entries().map(([height]) => height)).toEqual([0n, BigInt(LEDGER_8_CHANGE), BigInt(FORK), BigInt(CHANGE)]);
    expect(history.through).toBe(BigInt(LAST));
  });

  it("answer each height with the change in force and the height's fee prices: the block's bytes and values", () => {
    const { history, answers, fees } = replay(chain);
    for (const [i, block] of chain.entries()) {
      const answer = answerOf(BigInt(block.height), history.at(BigInt(block.height))!, fees[i]!);
      expect(answer).toEqual(answers[i]);
      expect(answer.parameters).toEqual(block.item.parameters);
    }
    // Below the first change there is nothing.
    expect(history.at(-1n)).toBeNull();
  });

  it("are the same rebuilt from the backup rows", () => {
    const { history } = replay(chain);
    const rows = history.governance.entries().map(([height]) => rowOfChange(height, history.at(height)!));
    const rebuilt = ParameterHistory.of(rows, BigInt(LAST));
    for (const map of ["globalTtl", "shieldedRootTtl", "dust", "governance"] as const) expect(rebuilt[map].entries()).toEqual(history[map].entries());
    expect(rows.map((row) => changeOfRow(row))).toEqual(rows.map((row) => ({ height: row.height, ...history.at(row.height)! })));
    expect(rebuilt.through).toBe(BigInt(LAST));
  });

  it("the fee prices move where a block had a cost, and stay across blocks without one", () => {
    const { fees } = replay(chain);
    const moved = fees.slice(1).map((fee, i) => !Buffer.from(fee).equals(Buffer.from(fees[i]!)));
    expect(moved.some(Boolean)).toBe(true);
    expect(moved.some((value) => !value)).toBe(true);
    expect(fees.every((fee) => fee.length === FEE_PRICES_BYTES)).toBe(true);
  });

  it("HeightMap: a value only where it changes, the greatest entry at or below a height, and only extended", () => {
    const map = new HeightMap<number>((a, b) => a === b);
    expect([map.set(0n, 1), map.set(5n, 1), map.set(7n, 2), map.set(9n, 2), map.set(20n, 1)]).toEqual([true, false, true, false, true]);
    expect([map.at(-1n), map.at(0n), map.at(6n), map.at(7n), map.at(19n), map.at(20n), map.at(10n ** 9n)]).toEqual([undefined, 1, 1, 2, 2, 1, 1]);
    expect(map.entries()).toEqual([
      [0n, 1],
      [7n, 2],
      [20n, 1],
    ]);
    expect(map.size).toBe(3);
    expect(() => map.set(20n, 3)).toThrow("a height map is extended only above its last entry (20), not at 20");
  });
});

describe("the process item's governanceAt: only heights the maps cover", () => {
  it("answers null for a change's height after its commit and before its on-after-db-write, and far above; the height once covered", async () => {
    const points = CORE_LEDGER_PARAMETERS.points as PointCallbacks;
    const items = new Map<string, unknown>();
    const p: ProcessContext = { items, revisions: [], publish: (item, value) => void items.set(item, value), provided: () => false };
    const handle = (height: bigint | null) => ({ height, query: async () => [], execute: async () => 0 });
    await points["on-start-db"](p, handle(null) as SchemaWriteHandle);
    const reader = ledgerParameterReaderOf(p);
    const run = async (block: ChainBlock, after: boolean) => {
      const b = blockOf(block);
      const height = BigInt(block.height);
      await points["on-compute"](p, b, handle(height - 1n) as ReadHandle, { put: () => {} });
      // The block being computed: not in the maps yet; its value is the block item's.
      expect(reader.governanceAt(height), `${height} at on-compute`).toBeNull();
      await points["on-db-write"](p, b, handle(height - 1n) as BlockWriteHandle, {} as TopicSink);
      if (after) await points["on-after-db-write"](p, b, handle(height) as ReadHandle);
    };
    for (const block of chain.slice(0, CHANGE)) await run(block, true);
    const before = parametersOf(blockOf(chain[CHANGE - 1]!)).answer;
    // Block CHANGE committed (its rows written), its on-after-db-write still to come: the maps cover CHANGE - 1 only.
    await run(chain[CHANGE]!, false);
    expect(reader.governanceAt(BigInt(CHANGE))).toBeNull();
    expect(reader.governanceAt(1_000_000n)).toBeNull();
    expect(reader.governanceAt(BigInt(CHANGE - 1))).toEqual({ globalTtl: before.globalTtl, shieldedRootTtl: before.shieldedRootTtl, dust: before.dust });
    // The change itself: global_ttl 7,200 from CHANGE on, 1,209,600 before it.
    const changed = parametersOf(blockOf(chain[CHANGE]!)).answer;
    expect([before.globalTtl, changed.globalTtl]).toEqual([1_209_600n, 7200n]);
    // Once its on-after-db-write ran, CHANGE is covered and answered; a height above it is not.
    await points["on-after-db-write"](p, blockOf(chain[CHANGE]!), handle(BigInt(CHANGE)) as ReadHandle);
    expect(reader.governanceAt(BigInt(CHANGE))).toEqual({ globalTtl: changed.globalTtl, shieldedRootTtl: changed.shieldedRootTtl, dust: changed.dust });
    expect(reader.governanceAt(BigInt(CHANGE + 1))).toBeNull();
  });
});

describe("the route's handler (getParameters)", () => {
  const readHandle = {} as ReadHandle;
  const route = () => {
    const { history, fees } = replay(chain);
    const asked: bigint[] = [];
    return {
      asked,
      route: parametersRoute(async (height) => {
        asked.push(height);
        const governance = history.at(height);
        return governance === null || height > BigInt(LAST) ? null : answerOf(height, governance, fees[Number(height)]!);
      }),
    };
  };
  const context = (height: number) => ({ read: readHandle, height: BigInt(height), hash: `0x${"00".repeat(32)}`, range: DEFAULT_RANGE_BOUNDS, queueWrite: () => {} });

  it("answers the latest committed height by default, and any height at or below it", async () => {
    const { route: getParameters, asked } = route();
    const latest = await outputOf(await getParameters.handle({}, context(LAST)));
    const at = await outputOf(await getParameters.handle({ height: BigInt(CHANGE) }, context(LAST)));
    expect(asked).toEqual([BigInt(LAST), BigInt(CHANGE)]);
    const wire = z.encode(ParametersResponse, at);
    const reading = packageReading("v9", chain[CHANGE]!.item.parameters);
    expect(wire).toEqual({
      height: String(CHANGE),
      globalTtl: "7200",
      shieldedRootTtl: "7200",
      dust: { nightDustRatio: "5000000000", generationDecayRate: "8267", dustGracePeriodSeconds: "3600" },
      feePrices: reading.feePrices,
      parameters: `0x${Buffer.from(chain[CHANGE]!.item.parameters).toString("hex")}`,
    });
    expect(latest.height).toBe(BigInt(LAST));
    expect(parametersJson(parametersOf(blockOf(chain[LAST]!)).answer)).toEqual(latest);
  });

  it("refuses a height above the committed one (out-of-range) and one not stored (not-found)", async () => {
    const { route: getParameters, asked } = route();
    const ahead = await getParameters.handle({ height: BigInt(LAST + 1) }, context(LAST)).catch((error: unknown) => error);
    expect(ahead).toBeInstanceOf(RouteError);
    expect(ahead).toMatchObject({ kind: "out-of-range", code: "height-ahead" });
    expect(asked).toEqual([]);
    const missing = await getParameters.handle({ height: BigInt(LAST + 1) }, context(LAST + 5)).catch((error: unknown) => error);
    expect(missing).toMatchObject({ kind: "not-found", code: "height-not-stored" });
  });

  it("its input refuses a height that is not an integer from 0", () => {
    for (const height of ["-1", "1.5", "abc", "", -1, 2 ** 63]) {
      expect(getParametersInput().safeParse({ height }).success, String(height)).toBe(false);
    }
    expect(getParametersInput().parse({ height: "12" })).toEqual({ height: 12n });
    expect(getParametersInput().parse({})).toEqual({});
  });
});

function getParametersInput() {
  return parametersRoute(async () => null).input;
}
