import { z } from "zod";
import { LEDGER_STATE_ITEM, type LedgerStateItem } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import type { LedgerEvent, LedgerName, LedgerPackage, StateHandle } from "../../src/ledger/types.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { block, type Ledger, NETWORK_ID, systemTransaction, T0 } from "../ledger/adapter-fixtures.js";
import { initialParameters, overwriteParameters, read, withChange } from "../ledger/parameter-checks.js";

/**
 * A chain whose blocks carry real ledger parameters, for `core-ledger-parameters` through the process: each block is
 * applied by the ledger adapter of its ledger on the state the block before left, so its `ledger-state` item holds the
 * parameters and values the adapter gives. Ledger 8 from 0 to {@link FORK} − 1, ledger 9 from a blank state at
 * {@link FORK}, as a fork wipes and converts; the governance changes are `OverwriteParameters` system transactions
 * made with the package, and blocks with a `DistributeReserve` system transaction move the fee prices:
 * - 0: ledger 8's initial parameters (`global_ttl` 3,600);
 * - {@link LEDGER_8_CHANGE}: ledger 8's `global_ttl` parameter set to 1,209,600, as Preprod's block 0 set it; the
 *   module answers it as `globalTtl`, and 3,600, a ledger 8 height's shielded root window, as `shieldedRootTtl`;
 * - {@link FORK}: ledger 9, `global_ttl` 1,209,600;
 * - {@link CHANGE}: `global_ttl` 7,200 and a Dust grace period of 3,600 s;
 * - {@link SECOND_CHANGE}: back to `global_ttl` 1,209,600 and a grace period of 10,800 s.
 */

export const FORK = 5;
export const LEDGER_8_CHANGE = 2;
export const CHANGE = 9;
export const SECOND_CHANGE = 14;
/** The last height a first run reaches. */
export const LAST = 12;
/** Heights with a `DistributeReserve`, whose cost moves the fee prices after it. */
const COSTLY = new Set([1, 3, 6, 7, 10, 13, 15]);

/** A block of the chain: its height, ledger, the adapter's output parameters and its events. */
export interface ChainBlock {
  readonly height: number;
  readonly ledger: Ledger;
  readonly item: LedgerStateItem;
  readonly events: readonly LedgerEvent[];
}

const time = (height: number): bigint => BigInt(T0 + height * 6_000);

/** The chain's blocks 0 to `last` (see the module comment). */
export async function parameterChain(last: number): Promise<ChainBlock[]> {
  const adapters: Partial<Record<LedgerName, LedgerPackage>> = {};
  const adapter = async (ledger: LedgerName) => (adapters[ledger] ??= await loadLedgerPackage(ledger, { networkId: NETWORK_ID }));
  const blocks: ChainBlock[] = [];
  let state: StateHandle | null = null;
  let parameters: Uint8Array = initialParameters("v8");
  for (let height = 0; height <= last; height++) {
    const ledger: Ledger = height < FORK ? "v8" : "v9";
    const package_ = await adapter(ledger);
    if (state === null || height === FORK) {
      if (state !== null) (await adapter("v8")).dispose(state);
      state = package_.emptyState();
      parameters = initialParameters(ledger);
    }
    const transactions: Uint8Array[] = [];
    if (height === LEDGER_8_CHANGE || height === FORK) {
      transactions.push(overwriteParameters(ledger, withChange(ledger, parameters, { globalTtl: 1_209_600n })));
    }
    if (height === CHANGE) {
      transactions.push(overwriteParameters(ledger, withChange(ledger, parameters, { globalTtl: 7200n, dustGracePeriodSeconds: 3600n })));
    }
    if (height === SECOND_CHANGE) {
      transactions.push(overwriteParameters(ledger, withChange(ledger, parameters, { globalTtl: 1_209_600n, dustGracePeriodSeconds: 10_800n })));
    }
    if (COSTLY.has(height)) transactions.push(systemTransaction(ledger));
    const applied = package_.apply(state, block(transactions, { height: BigInt(height), timestampMs: time(height), parentTimestampMs: time(height - 1) }));
    read(applied.output.parameterValues);
    package_.dispose(state);
    state = applied.state;
    parameters = applied.output.parameters;
    const item = Object.freeze({
      ledger,
      height: BigInt(height),
      hash: new Uint8Array(32),
      stateKey: new Uint8Array(32),
      stateRoot: new Uint8Array(32),
      parameters: applied.output.parameters,
      parameterValues: applied.output.parameterValues,
      contracts: Object.freeze([]),
      transactionKeys: Object.freeze([]),
      zswapFirstFree: 0n,
      zswapRoot: new Uint8Array(32),
      dustCommitmentFirstFree: 0n,
      dustCommitmentRoot: new Uint8Array(32),
      dustGenerationFirstFree: 0n,
      dustGenerationRoot: new Uint8Array(32),
    }) satisfies LedgerStateItem;
    blocks.push({ height, ledger, item, events: applied.output.events });
  }
  if (state !== null) (await adapter(last < FORK ? "v8" : "v9")).dispose(state);
  return blocks;
}

/** A stand-in for `core-ledger-state`: its `ledger-state` item is `itemAt(height)` at `on-compute`. */
export function ledgerStateStandIn(itemAt: (height: bigint) => LedgerStateItem): ModuleDeclaration {
  return {
    id: "ledger-state-stand-in",
    version: "1.0.0",
    requires: ["block-header"],
    provides: [{ name: LEDGER_STATE_ITEM, lifetimes: ["block"] }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(_p, b, _read, out) {
        out.put(LEDGER_STATE_ITEM, itemAt(b.height));
      },
    },
  };
}
